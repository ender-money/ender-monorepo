//! Field arithmetic modulo 2^255 - 19 on two values at once, one in each 64-bit half of a NEON register.
//!
//! The cheap ARM servers (Neoverse N1: AWS Graviton2, Ampere Altra) take several cycles for a 64-bit multiply, but do
//! two 32-bit ones each cycle. So a value here is ten limbs, of 26 and 25 bits in turn.
//!
//! fiat-crypto has no such code, so this file is checked by hand and by tests. The bounds: call a value "n-wide" when
//! each limb is at most n * 1.005 * 2^26 (even limbs) or 2^25 (odd ones). `mul`, `sq` and `carry` give 1-wide values.
//! - `mul(f, g)`: f is up to 5-wide and g up to 3-wide. 19 * g then fits 32 bits, and each sum 64 bits:
//!   the largest is 5 * 3 * 2^52 * (1 + 5 * 9.5 + 4 * 19) < 2^63.
//! - `sq(f)`: f is up to 3-wide.
//! - `carry(f)`: any limbs below 2^31.

use fiat_crypto::curve25519_64::fiat_25519_tight_field_element as Fe;

#[cfg(target_arch = "aarch64")]
mod simd {
    use core::arch::aarch64::*;
    pub type Half = uint32x2_t;
    pub type Full = uint64x2_t;
    // SAFETY, for this module: NEON is a part of every aarch64 target, and no function takes a pointer.
    #[inline(always)]
    pub fn half(a: [u32; 2]) -> Half {
        unsafe { vcreate_u32(a[0] as u64 | (a[1] as u64) << 32) }
    }
    #[inline(always)]
    pub fn lanes(a: Half) -> [u32; 2] {
        unsafe { [vget_lane_u32::<0>(a), vget_lane_u32::<1>(a)] }
    }
    #[inline(always)]
    pub fn add(a: Half, b: Half) -> Half {
        unsafe { vadd_u32(a, b) }
    }
    #[inline(always)]
    pub fn sub(a: Half, b: Half) -> Half {
        unsafe { vsub_u32(a, b) }
    }
    #[inline(always)]
    pub fn times(a: Half, n: u32) -> Half {
        unsafe { vmul_n_u32(a, n) }
    }
    /// yes where the mask is all ones, no where it is 0
    #[inline(always)]
    pub fn select(mask: u32, yes: Half, no: Half) -> Half {
        unsafe { vbsl_u32(vdup_n_u32(mask), yes, no) }
    }
    #[inline(always)]
    pub fn widen(a: Half) -> Full {
        unsafe { vmovl_u32(a) }
    }
    #[inline(always)]
    pub fn narrow(a: Full) -> Half {
        unsafe { vmovn_u64(a) }
    }
    #[inline(always)]
    pub fn product(a: Half, b: Half) -> Full {
        unsafe { vmull_u32(a, b) }
    }
    /// sum + a * b
    #[inline(always)]
    pub fn accumulate(sum: Full, a: Half, b: Half) -> Full {
        unsafe { vmlal_u32(sum, a, b) }
    }
    #[inline(always)]
    pub fn add_full(a: Full, b: Full) -> Full {
        unsafe { vaddq_u64(a, b) }
    }
    #[inline(always)]
    pub fn shift_right<const N: i32>(a: Full) -> Full {
        unsafe { vshrq_n_u64::<N>(a) }
    }
    #[inline(always)]
    pub fn shift_left<const N: i32>(a: Full) -> Full {
        unsafe { vshlq_n_u64::<N>(a) }
    }
    #[inline(always)]
    pub fn mask(a: Full, m: u64) -> Full {
        unsafe { vandq_u64(a, vdupq_n_u64(m)) }
    }
}

/// The same with no vector instructions, to develop on other machines.
#[cfg(not(target_arch = "aarch64"))]
mod simd {
    use core::array::from_fn;
    pub type Half = [u32; 2];
    pub type Full = [u64; 2];
    pub fn half(a: [u32; 2]) -> Half {
        a
    }
    pub fn lanes(a: Half) -> [u32; 2] {
        a
    }
    pub fn add(a: Half, b: Half) -> Half {
        from_fn(|i| a[i].wrapping_add(b[i]))
    }
    pub fn sub(a: Half, b: Half) -> Half {
        from_fn(|i| a[i].wrapping_sub(b[i]))
    }
    pub fn times(a: Half, n: u32) -> Half {
        a.map(|a| a.wrapping_mul(n))
    }
    pub fn select(mask: u32, yes: Half, no: Half) -> Half {
        from_fn(|i| no[i] ^ mask & (yes[i] ^ no[i]))
    }
    pub fn widen(a: Half) -> Full {
        a.map(u64::from)
    }
    pub fn narrow(a: Full) -> Half {
        a.map(|a| a as u32)
    }
    pub fn product(a: Half, b: Half) -> Full {
        from_fn(|i| a[i] as u64 * b[i] as u64)
    }
    pub fn accumulate(sum: Full, a: Half, b: Half) -> Full {
        add_full(sum, product(a, b))
    }
    pub fn add_full(a: Full, b: Full) -> Full {
        from_fn(|i| a[i].wrapping_add(b[i]))
    }
    pub fn shift_right<const N: i32>(a: Full) -> Full {
        a.map(|a| a >> N)
    }
    pub fn shift_left<const N: i32>(a: Full) -> Full {
        a.map(|a| a << N)
    }
    pub fn mask(a: Full, m: u64) -> Full {
        a.map(|a| a & m)
    }
}
use simd::*;

const LOW26: u64 = (1 << 26) - 1;
const LOW25: u64 = (1 << 25) - 1;

#[derive(Clone, Copy)]
pub struct Pair([Half; 10]);

/// f - g + 2p. g is 1-wide. The result is 2 wider than f.
#[inline(always)]
pub fn sub(f: &Pair, g: &Pair) -> Pair {
    let two_p = |i| match i {
        0 => (1 << 27) - 38,
        i if i % 2 == 0 => (1 << 27) - 2,
        _ => (1 << 26) - 2,
    };
    Pair(core::array::from_fn(|i| simd::sub(simd::add(f.0[i], half([two_p(i); 2])), g.0[i])))
}
/// The widths add up.
#[inline(always)]
pub fn add(f: &Pair, g: &Pair) -> Pair {
    Pair(core::array::from_fn(|i| simd::add(f.0[i], g.0[i])))
}

#[inline(always)]
fn sum<const N: usize>(terms: [(Half, Half); N]) -> Full {
    let mut sum = product(terms[0].0, terms[0].1);
    for (a, b) in &terms[1..] {
        sum = accumulate(sum, *a, *b);
    }
    sum
}
#[inline(always)]
fn reduce(mut z: [Full; 10]) -> Pair {
    #[inline(always)]
    fn up(z: &mut [Full; 10], i: usize) {
        if i % 2 == 0 {
            z[i + 1] = add_full(z[i + 1], shift_right::<26>(z[i]));
            z[i] = mask(z[i], LOW26);
        } else {
            z[i + 1] = add_full(z[i + 1], shift_right::<25>(z[i]));
            z[i] = mask(z[i], LOW25);
        }
    }
    for i in [0, 4, 1, 5, 2, 6, 3, 7, 4, 8] {
        up(&mut z, i);
    }
    // 2^255 = 19: what leaves the top comes back 19 times.
    let top = shift_right::<25>(z[9]);
    z[9] = mask(z[9], LOW25);
    z[0] = add_full(add_full(z[0], top), add_full(shift_left::<1>(top), shift_left::<4>(top)));
    up(&mut z, 0);
    Pair(z.map(narrow))
}
#[inline(always)]
pub fn carry(f: &Pair) -> Pair {
    reduce(f.0.map(widen))
}

#[rustfmt::skip]
#[inline(always)]
pub fn mul(f: &Pair, g: &Pair) -> Pair {
    let (f, g) = (&f.0, &g.0);
    let f2 = f.map(|f| simd::add(f, f));
    let g19 = g.map(|g| times(g, 19));
    reduce([
        sum([(f[0], g[0]), (f2[1], g19[9]), (f[2], g19[8]), (f2[3], g19[7]), (f[4], g19[6]), (f2[5], g19[5]), (f[6], g19[4]), (f2[7], g19[3]), (f[8], g19[2]), (f2[9], g19[1])]),
        sum([(f[0], g[1]), (f[1], g[0]), (f[2], g19[9]), (f[3], g19[8]), (f[4], g19[7]), (f[5], g19[6]), (f[6], g19[5]), (f[7], g19[4]), (f[8], g19[3]), (f[9], g19[2])]),
        sum([(f[0], g[2]), (f2[1], g[1]), (f[2], g[0]), (f2[3], g19[9]), (f[4], g19[8]), (f2[5], g19[7]), (f[6], g19[6]), (f2[7], g19[5]), (f[8], g19[4]), (f2[9], g19[3])]),
        sum([(f[0], g[3]), (f[1], g[2]), (f[2], g[1]), (f[3], g[0]), (f[4], g19[9]), (f[5], g19[8]), (f[6], g19[7]), (f[7], g19[6]), (f[8], g19[5]), (f[9], g19[4])]),
        sum([(f[0], g[4]), (f2[1], g[3]), (f[2], g[2]), (f2[3], g[1]), (f[4], g[0]), (f2[5], g19[9]), (f[6], g19[8]), (f2[7], g19[7]), (f[8], g19[6]), (f2[9], g19[5])]),
        sum([(f[0], g[5]), (f[1], g[4]), (f[2], g[3]), (f[3], g[2]), (f[4], g[1]), (f[5], g[0]), (f[6], g19[9]), (f[7], g19[8]), (f[8], g19[7]), (f[9], g19[6])]),
        sum([(f[0], g[6]), (f2[1], g[5]), (f[2], g[4]), (f2[3], g[3]), (f[4], g[2]), (f2[5], g[1]), (f[6], g[0]), (f2[7], g19[9]), (f[8], g19[8]), (f2[9], g19[7])]),
        sum([(f[0], g[7]), (f[1], g[6]), (f[2], g[5]), (f[3], g[4]), (f[4], g[3]), (f[5], g[2]), (f[6], g[1]), (f[7], g[0]), (f[8], g19[9]), (f[9], g19[8])]),
        sum([(f[0], g[8]), (f2[1], g[7]), (f[2], g[6]), (f2[3], g[5]), (f[4], g[4]), (f2[5], g[3]), (f[6], g[2]), (f2[7], g[1]), (f[8], g[0]), (f2[9], g19[9])]),
        sum([(f[0], g[9]), (f[1], g[8]), (f[2], g[7]), (f[3], g[6]), (f[4], g[5]), (f[5], g[4]), (f[6], g[3]), (f[7], g[2]), (f[8], g[1]), (f[9], g[0])]),
    ])
}

#[rustfmt::skip]
#[inline(always)]
pub fn sq(f: &Pair) -> Pair {
    let f = &f.0;
    let f2 = f.map(|f| simd::add(f, f));
    let f4 = f2.map(|f| simd::add(f, f));
    let f19 = f.map(|f| times(f, 19));
    reduce([
        sum([(f[0], f[0]), (f4[1], f19[9]), (f2[2], f19[8]), (f4[3], f19[7]), (f2[4], f19[6]), (f2[5], f19[5])]),
        sum([(f2[0], f[1]), (f2[2], f19[9]), (f2[3], f19[8]), (f2[4], f19[7]), (f2[5], f19[6])]),
        sum([(f2[0], f[2]), (f2[1], f[1]), (f4[3], f19[9]), (f2[4], f19[8]), (f4[5], f19[7]), (f[6], f19[6])]),
        sum([(f2[0], f[3]), (f2[1], f[2]), (f2[4], f19[9]), (f2[5], f19[8]), (f2[6], f19[7])]),
        sum([(f2[0], f[4]), (f4[1], f[3]), (f[2], f[2]), (f4[5], f19[9]), (f2[6], f19[8]), (f2[7], f19[7])]),
        sum([(f2[0], f[5]), (f2[1], f[4]), (f2[2], f[3]), (f2[6], f19[9]), (f2[7], f19[8])]),
        sum([(f2[0], f[6]), (f4[1], f[5]), (f2[2], f[4]), (f2[3], f[3]), (f4[7], f19[9]), (f[8], f19[8])]),
        sum([(f2[0], f[7]), (f2[1], f[6]), (f2[2], f[5]), (f2[3], f[4]), (f2[8], f19[9])]),
        sum([(f2[0], f[8]), (f4[1], f[7]), (f2[2], f[6]), (f4[3], f[5]), (f[4], f[4]), (f2[9], f19[9])]),
        sum([(f2[0], f[9]), (f2[1], f[8]), (f2[2], f[7]), (f2[3], f[6]), (f2[4], f[5])]),
    ])
}

impl Pair {
    #[inline(always)]
    pub fn new(a: &Fe, b: &Fe) -> Self {
        let limb = |fe: &Fe, i: usize| if i % 2 == 0 { fe.0[i / 2] & LOW26 } else { fe.0[i / 2] >> 26 } as u32;
        Pair(core::array::from_fn(|i| half([limb(a, i), limb(b, i)])))
    }
    /// The value must be 1-wide.
    pub fn split(&self) -> [Fe; 2] {
        let limbs = self.0.map(lanes);
        [0, 1].map(|lane| {
            Fe(core::array::from_fn(|i| limbs[2 * i][lane] as u64 + ((limbs[2 * i + 1][lane] as u64) << 26)))
        })
    }
    #[inline(always)]
    pub fn select(mask: u64, yes: &Pair, no: &Pair) -> Self {
        Pair(core::array::from_fn(|i| simd::select(mask as u32, yes.0[i], no.0[i])))
    }
    pub fn zeroize(&mut self) {
        for limb in &mut self.0 {
            // SAFETY: a valid, aligned reference.
            unsafe { std::ptr::write_volatile(limb, half([0; 2])) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fiat_crypto::curve25519_64::*;
    use sha2::{Digest, Sha512};

    /// The limbs as bytes modulo p, with no arithmetic of this file.
    fn value(limbs: [u32; 10]) -> [u8; 32] {
        let mut total = Fe([0; 5]);
        for (i, limb) in limbs.iter().enumerate().rev() {
            // total = total * 2^(26 or 25) + limb, from the top
            let shift = Fe([1 << if i % 2 == 0 { 26 } else { 25 }, 0, 0, 0, 0]);
            let mut sum = fiat_25519_loose_field_element([0; 5]);
            fiat_25519_add(&mut sum, &fiat_mul(&total, &shift), &Fe([*limb as u64, 0, 0, 0, 0]));
            fiat_25519_carry(&mut total, &sum);
        }
        bytes(&total)
    }
    fn fiat_mul(a: &Fe, b: &Fe) -> Fe {
        let mut out = Fe([0; 5]);
        fiat_25519_carry_mul(&mut out, &fiat_25519_loose_field_element(a.0), &fiat_25519_loose_field_element(b.0));
        out
    }
    fn bytes(a: &Fe) -> [u8; 32] {
        let mut out = [0; 32];
        fiat_25519_to_bytes(&mut out, a);
        out
    }
    fn fe(b: &[u8; 32]) -> Fe {
        let mut out = Fe([0; 5]);
        fiat_25519_from_bytes(&mut out, b);
        out
    }
    /// The largest limbs that are `width`-wide, or random ones below them.
    fn limbs(width: u64, seed: Option<u64>) -> [u32; 10] {
        core::array::from_fn(|i| {
            let most = width * (1005 << if i % 2 == 0 { 26 } else { 25 }) / 1000;
            seed.map_or(most, |seed| {
                u64::from_le_bytes(
                    Sha512::digest([seed, i as u64].map(u64::to_le_bytes).concat())[..8].try_into().unwrap(),
                ) % (most + 1)
            }) as u32
        })
    }
    fn check(out: &Pair, lane: usize, expected: [u8; 32]) {
        let limbs = out.0.map(lanes).map(|l| l[lane]);
        for (limb, most) in limbs.iter().zip(self::limbs(1, None)) {
            assert!(*limb <= most, "{limbs:x?}");
        }
        assert_eq!(value(limbs), expected);
        assert_eq!(bytes(&out.split()[lane]), expected);
    }
    fn pair(a: [u32; 10], b: [u32; 10]) -> Pair {
        Pair(core::array::from_fn(|i| half([a[i], b[i]])))
    }

    #[test]
    fn same_as_fiat_up_to_the_widest_inputs() {
        for seed in 0..2000 {
            // Lane 0 has the largest limbs that the comments allow. Lane 1 has random ones.
            let (f0, f1) = (limbs(5, None), limbs(5, Some(seed)));
            let (g0, g1) = (limbs(3, None), limbs(3, Some(seed + 10_000)));
            let (f, g) = (pair(f0, f1), pair(g0, g1));
            let expect = |a, b| bytes(&fiat_mul(&fe(&value(a)), &fe(&value(b))));
            check(&mul(&f, &g), 0, expect(f0, g0));
            check(&mul(&f, &g), 1, expect(f1, g1));
            check(&sq(&g), 0, expect(g0, g0));
            check(&sq(&g), 1, expect(g1, g1));
            check(&carry(&f), 0, value(f0));
            check(&carry(&f), 1, value(f1));

            let (a, b) = (limbs(1, Some(seed)), limbs(1, None));
            let difference = sub(&pair(a, b), &pair(b, b));
            let mut expected = fiat_25519_loose_field_element([0; 5]);
            fiat_25519_sub(&mut expected, &fe(&value(a)), &fe(&value(b)));
            let mut carried = Fe([0; 5]);
            fiat_25519_carry(&mut carried, &expected);
            check(&carry(&difference), 0, bytes(&carried));
            check(&carry(&difference), 1, [0; 32]);
        }
    }

    #[test]
    fn new_and_split_keep_the_value() {
        let [a, b] = [1, 2].map(|seed| fe(&value(limbs(1, Some(seed)))));
        let [a2, b2] = Pair::new(&a, &b).split();
        assert_eq!([bytes(&a), bytes(&b)], [bytes(&a2), bytes(&b2)]);
    }
}
