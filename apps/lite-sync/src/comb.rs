//! One secret scalar times many public Ed25519 points.
//!
//! The points come from the chain and never change, so each one gets a small table once (a signed comb).
//! A scan then needs about a quarter of the doublings and no square root.
//! Doublings and additions run on two points at once (`pair.rs`). The rest of the field arithmetic is fiat-crypto's
//! (formally verified). The tests compare this file with curve25519-dalek.
//!
//! No branch or memory address depends on the scalar, except the count of its trailing zero bits.

use fiat_crypto::curve25519_64::*;
use zeroize::{Zeroize, Zeroizing};

use crate::pair::{self, Pair};

type Fe = fiat_25519_tight_field_element;
type Loose = fiat_25519_loose_field_element;

const ZERO: Fe = fiat_25519_tight_field_element([0; 5]);
const ONE: Fe = fiat_25519_tight_field_element([1, 0, 0, 0, 0]);
const LOW51: u64 = (1 << 51) - 1;

#[inline(always)]
fn mul(a: &Loose, b: &Loose) -> Fe {
    let mut out = ZERO;
    fiat_25519_carry_mul(&mut out, a, b);
    out
}
#[inline(always)]
fn sq(a: &Loose) -> Fe {
    let mut out = ZERO;
    fiat_25519_carry_square(&mut out, a);
    out
}
#[inline(always)]
fn loose(a: &Fe) -> Loose {
    fiat_25519_loose_field_element(a.0)
}
#[inline(always)]
fn add(a: &Fe, b: &Fe) -> Loose {
    let mut out = fiat_25519_loose_field_element([0; 5]);
    fiat_25519_add(&mut out, a, b);
    out
}
#[inline(always)]
fn sub(a: &Fe, b: &Fe) -> Loose {
    let mut out = fiat_25519_loose_field_element([0; 5]);
    fiat_25519_sub(&mut out, a, b);
    out
}
#[inline(always)]
fn carry(a: &Loose) -> Fe {
    let mut out = ZERO;
    fiat_25519_carry(&mut out, a);
    out
}
fn times(a: &Fe, b: &Fe) -> Fe {
    mul(&loose(a), &loose(b))
}
fn sq_n(a: &Fe, n: usize) -> Fe {
    (0..n).fold(*a, |a, _| sq(&loose(&a)))
}
fn to_bytes(a: &Fe) -> [u8; 32] {
    let mut out = [0; 32];
    fiat_25519_to_bytes(&mut out, a);
    out
}
fn from_bytes(b: &[u8; 32]) -> Fe {
    let word = |i: usize| u64::from_le_bytes(b[i * 8..][..8].try_into().unwrap());
    unpack(&[word(0), word(1), word(2), word(3) & (u64::MAX >> 1)])
}
#[inline(always)]
fn unpack(w: &[u64; 4]) -> Fe {
    fiat_25519_tight_field_element([
        w[0] & LOW51,
        (w[0] >> 51 | w[1] << 13) & LOW51,
        (w[1] >> 38 | w[2] << 26) & LOW51,
        (w[2] >> 25 | w[3] << 39) & LOW51,
        w[3] >> 12,
    ])
}
fn pack(a: &Fe) -> [u64; 4] {
    let b = to_bytes(a);
    std::array::from_fn(|i| u64::from_le_bytes(b[i * 8..][..8].try_into().unwrap()))
}

/// (a^(2^250 - 1), a^11)
fn pow_250(a: &Fe) -> (Fe, Fe) {
    let a2 = sq_n(a, 1);
    let a9 = times(&sq_n(&a2, 2), a);
    let a11 = times(&a9, &a2);
    let p5 = times(&sq_n(&a11, 1), &a9);
    let p10 = times(&sq_n(&p5, 5), &p5);
    let p20 = times(&sq_n(&p10, 10), &p10);
    let p40 = times(&sq_n(&p20, 20), &p20);
    let p50 = times(&sq_n(&p40, 10), &p10);
    let p100 = times(&sq_n(&p50, 50), &p50);
    let p200 = times(&sq_n(&p100, 100), &p100);
    (times(&sq_n(&p200, 50), &p50), a11)
}
fn invert(a: &Fe) -> Fe {
    let (p250, a11) = pow_250(a);
    times(&sq_n(&p250, 5), &a11)
}
/// Montgomery's trick: one inversion for all. No input may be zero (a Z of a complete formula never is).
fn invert_all(values: &mut [Fe]) {
    let mut before = Zeroizing::new(Vec::with_capacity(values.len()));
    let mut product = ONE;
    for v in values.iter() {
        before.push(product.0);
        product = times(&product, v);
    }
    let mut inverse = invert(&product);
    for (v, b) in values.iter_mut().zip(before.iter()).rev() {
        let next = times(&inverse, v);
        *v = times(&inverse, &fiat_25519_tight_field_element(*b));
        inverse = next;
    }
}

/// The curve's constants, from their definitions: d = -121665/121666, i = 2^((p-1)/4).
pub struct Curve {
    d: Fe,
    d2: Fe,
    i: Fe,
}
impl Curve {
    pub fn new() -> Self {
        let small = |n| fiat_25519_tight_field_element([n, 0, 0, 0, 0]);
        let d = carry(&sub(&ZERO, &times(&small(121665), &invert(&small(121666)))));
        let (p250, _) = pow_250(&small(2));
        // (p-1)/4 = 2 * (2^252 - 3) + 1
        let i = times(&sq_n(&times(&sq_n(&p250, 2), &small(2)), 1), &small(2));
        Curve { d, d2: carry(&add(&d, &d)), i }
    }

    /// The affine point, or `None` when the bytes are not one. Takes the same encodings as curve25519-dalek.
    pub fn decompress(&self, bytes: &[u8; 32]) -> Option<[Fe; 2]> {
        let y = from_bytes(bytes);
        let yy = sq_n(&y, 1);
        let u = carry(&sub(&yy, &ONE));
        let v = carry(&add(&times(&yy, &self.d), &ONE));
        let v3 = times(&sq_n(&v, 1), &v);
        let v7 = times(&sq_n(&v3, 1), &v);
        let uv7 = times(&u, &v7);
        let (p250, _) = pow_250(&uv7);
        let power = times(&sq_n(&p250, 2), &uv7);
        let mut x = times(&times(&u, &v3), &power);
        let check = to_bytes(&times(&sq_n(&x, 1), &v));
        if check != to_bytes(&u) {
            if check != to_bytes(&carry(&sub(&ZERO, &u))) {
                return None;
            }
            x = times(&x, &self.i);
        }
        if to_bytes(&x)[0] & 1 != bytes[31] >> 7 {
            x = carry(&sub(&ZERO, &x));
        }
        Some([x, y])
    }

    fn niels(&self, [x, y]: &[Fe; 2]) -> Niels {
        [pack(&carry(&add(y, x))), pack(&carry(&sub(y, x))), pack(&times(&times(x, y), &self.d2))]
    }
}

/// y + x, y - x and 2dxy of an affine point, each in 32 canonical bytes.
pub type Niels = [[u64; 4]; 3];

/// Two points in extended coordinates (a = -1).
#[derive(Clone, Copy)]
struct Points {
    x: Pair,
    y: Pair,
    z: Pair,
}
/// In the comments, (n) is a width: see `pair.rs`.
struct Completed {
    e: Pair,
    f: Pair,
    g: Pair,
    h: Pair,
}
impl Completed {
    #[inline(always)]
    fn points(&self) -> Points {
        Points { x: pair::mul(&self.f, &self.e), y: pair::mul(&self.g, &self.h), z: pair::mul(&self.f, &self.g) }
    }
    /// The coordinate T = XY/Z. Only an addition needs it.
    #[inline(always)]
    fn t(&self) -> Pair {
        pair::mul(&self.e, &self.h)
    }
}
impl Points {
    fn affine(a: &[Fe; 2], b: &[Fe; 2]) -> Self {
        Points { x: Pair::new(&a[0], &b[0]), y: Pair::new(&a[1], &b[1]), z: Pair::new(&ONE, &ONE) }
    }
    #[inline(always)]
    fn double(&self) -> Completed {
        let (xx, yy, zz) = (pair::sq(&self.x), pair::sq(&self.y), pair::sq(&self.z));
        let xy2 = pair::sq(&pair::add(&self.x, &self.y));
        Completed {
            e: pair::carry(&pair::sub(&pair::sub(&xy2, &xx), &yy)), // (1), from (5)
            f: pair::sub(&pair::add(&pair::add(&zz, &zz), &xx), &yy), // (5)
            g: pair::sub(&yy, &xx),                                 // (3)
            h: pair::add(&yy, &xx),                                 // (2)
        }
    }
    /// The entries are up to 2-wide.
    #[inline(always)]
    fn add(&self, t: &Pair, [plus, minus, t2d]: &[Pair; 3]) -> Completed {
        let a = pair::mul(&pair::sub(&self.y, &self.x), minus);
        let b = pair::mul(&pair::add(&self.y, &self.x), plus);
        let c = pair::mul(t, t2d);
        let d = pair::add(&self.z, &self.z);
        Completed {
            e: pair::sub(&b, &a), // (3)
            f: pair::sub(&d, &c), // (4)
            g: pair::add(&d, &c), // (3)
            h: pair::add(&b, &a), // (2)
        }
    }
}

/// Two table entries, both negated when `negative` is all ones, else none.
#[inline(always)]
fn signed(a: &Niels, b: &Niels, negative: u64) -> [Pair; 3] {
    let [plus, minus, t2d] = [0, 1, 2].map(|i| Pair::new(&unpack(&a[i]), &unpack(&b[i])));
    let negated = pair::sub(&Pair::new(&ZERO, &ZERO), &t2d);
    [
        Pair::select(negative, &minus, &plus),
        Pair::select(negative, &plus, &minus),
        Pair::select(negative, &negated, &t2d),
    ]
}

/// The comb with no scalar bits left: 0 + the first entry.
fn start(entries: &[Pair; 3]) -> Completed {
    let (zero, one) = (Pair::new(&ZERO, &ZERO), Pair::new(&ONE, &ONE));
    Points { x: zero, y: one, z: one }.add(&zero, entries)
}

/// The comb's shape. `teeth` bits of the scalar go in each step, and a point's table has 2^(teeth-1) entries of 96 bytes.
#[derive(Clone, Copy)]
pub struct Shape {
    pub teeth: usize,
}
impl Shape {
    pub fn entries(self) -> usize {
        1 << (self.teeth - 1)
    }
    fn columns(self) -> usize {
        // teeth * columns bits (at most 256) must hold any scalar below 2^253, with one more for the signs.
        254usize.div_ceil(self.teeth)
    }

    /// The tables of these points, one after the other.
    pub fn tables(self, curve: &Curve, points: &[[Fe; 2]]) -> Vec<Niels> {
        // Each item is the two lanes' points. The result has lane 0's first, for each `group` of items.
        let affine = |items: &[Points], group: usize| {
            let mut inverses: Vec<Fe> = items.iter().flat_map(|p| p.z.split()).collect();
            invert_all(&mut inverses);
            let niels: Vec<[Niels; 2]> = items
                .iter()
                .zip(inverses.chunks_exact(2))
                .map(|(p, z)| {
                    let (x, y) = (p.x.split(), p.y.split());
                    [0, 1].map(|lane| curve.niels(&[times(&x[lane], &z[lane]), times(&y[lane], &z[lane])]))
                })
                .collect();
            niels
                .chunks_exact(group)
                .flat_map(|group| [0, 1].map(|lane| group.iter().map(move |n| n[lane])))
                .flatten()
                .collect::<Vec<Niels>>()
        };
        // 2^(columns * tooth) * P for each tooth
        let mut teeth = Vec::with_capacity(points.len().div_ceil(2) * self.teeth);
        for two in points.chunks(2) {
            let mut p = Points::affine(&two[0], two.last().unwrap());
            teeth.push(p);
            for _ in 1..self.teeth {
                for _ in 0..self.columns() {
                    p = p.double().points();
                }
                teeth.push(p);
            }
        }
        // Entry i: the top tooth, plus or minus each lower one. A set bit of i is a plus.
        let mut sums = Vec::with_capacity(points.len().div_ceil(2) * self.entries());
        for teeth in affine(&teeth, self.teeth).chunks_exact(2 * self.teeth) {
            let (a, b) = teeth.split_at(self.teeth);
            let top = self.teeth - 1;
            let mut row = vec![start(&signed(&a[top], &b[top], 0))];
            for tooth in (0..top).rev() {
                let add = |p: &Completed| {
                    [u64::MAX, 0].map(|sign| p.points().add(&p.t(), &signed(&a[tooth], &b[tooth], sign)))
                };
                row = row.iter().flat_map(add).collect();
            }
            sums.extend(row.iter().map(Completed::points));
        }
        let mut tables = affine(&sums, self.entries());
        tables.truncate(points.len() * self.entries());
        tables
    }

    /// `scalar` is little endian, below 2^253 and not zero.
    pub fn digits(self, scalar: &[u8; 32]) -> Digits {
        let mut words: [u64; 4] = std::array::from_fn(|i| u64::from_le_bytes(scalar[i * 8..][..8].try_into().unwrap()));
        let shift_right = |w: &mut [u64; 4]| {
            for i in 0..4 {
                w[i] = w[i] >> 1 | w.get(i + 1).map_or(0, |next| next << 63);
            }
        };
        assert!(words != [0; 4] && words[3] >> 61 == 0);
        // The comb takes odd scalars only. The zeros come back as doublings at the end, which is also
        // right for a point outside the prime-order group, where "scalar + group order" is not.
        let mut zeros = 0;
        while words[0] & 1 == 0 {
            shift_right(&mut words);
            zeros += 1;
        }
        // Bit i of k says if 2^i is added or subtracted: k = (scalar + 2^bits - 1) / 2.
        shift_right(&mut words);
        let top = self.teeth * self.columns() - 1;
        words[top / 64] |= 1 << (top % 64);
        let bit = |i: usize| words[i / 64] >> (i % 64) & 1;
        let columns = (0..self.columns()).rev().map(|column| {
            let negative = bit(column + self.columns() * (self.teeth - 1)).wrapping_sub(1);
            let lower = (0..self.teeth - 1).map(|tooth| bit(column + self.columns() * tooth) << tooth).sum::<u64>();
            (((lower ^ negative) & (self.entries() as u64 - 1)), negative)
        });
        let digits = Digits { shape: self, columns: columns.collect(), zeros };
        words.zeroize();
        digits
    }
}

pub struct Digits {
    pub shape: Shape,
    /// From the top: which entry, and all ones to negate it.
    columns: Vec<(u64, u64)>,
    zeros: usize,
}
impl Drop for Digits {
    fn drop(&mut self) {
        self.columns.zeroize();
        self.zeros.zeroize();
    }
}
impl Digits {
    /// scalar * P in compressed form, for the points that own these tables.
    pub fn multiply(&self, tables: &[&[Niels]]) -> Zeroizing<Vec<[u8; 32]>> {
        let mut points = Vec::with_capacity(tables.len() + 1);
        for two in tables.chunks(2) {
            let (a, b) = (two[0], two[two.len() - 1]);
            let mut sum = match self.shape.teeth {
                2 => self.two::<2>(a, b),
                3 => self.two::<4>(a, b),
                4 => self.two::<8>(a, b),
                5 => self.two::<16>(a, b),
                teeth => panic!("no comb with {teeth} teeth"),
            };
            let (x, y, z) = (sum.x.split(), sum.y.split(), sum.z.split());
            points.extend([0, 1].map(|lane| [x[lane], y[lane], z[lane]]));
            [&mut sum.x, &mut sum.y, &mut sum.z].into_iter().for_each(Pair::zeroize);
        }
        points.truncate(tables.len());
        let mut inverses: Vec<Fe> = points.iter().map(|p| p[2]).collect();
        invert_all(&mut inverses);
        let mut out = Zeroizing::new(Vec::with_capacity(tables.len()));
        for (p, z) in points.iter_mut().zip(&mut inverses) {
            let mut bytes = to_bytes(&times(&p[1], z));
            bytes[31] |= to_bytes(&times(&p[0], z))[0] << 7;
            out.push(bytes);
            p.iter_mut().chain([z]).for_each(|fe| fe.0.zeroize());
        }
        out
    }

    fn two<const ENTRIES: usize>(&self, a: &[Niels], b: &[Niels]) -> Points {
        let tables: [&[Niels; ENTRIES]; 2] = [a.try_into().unwrap(), b.try_into().unwrap()];
        let entry = |&(index, negative): &(u64, u64)| {
            // Reads every entry, so the address says nothing about the scalar.
            let mut entries: [Niels; 2] = [[[0; 4]; 3]; 2];
            for i in 0..ENTRIES {
                let mask = std::hint::black_box(((i as u64 ^ index).wrapping_sub(1) as i64 >> 63) as u64);
                for (out, table) in entries.iter_mut().zip(tables) {
                    for (out, limb) in out.as_flattened_mut().iter_mut().zip(table[i].as_flattened()) {
                        *out |= limb & mask;
                    }
                }
            }
            signed(&entries[0], &entries[1], negative)
        };
        let (first, rest) = self.columns.split_first().unwrap();
        let mut sum = start(&entry(first)).points();
        for digit in rest {
            let doubled = sum.double();
            sum = doubled.points().add(&doubled.t(), &entry(digit)).points();
        }
        for _ in 0..self.zeros {
            sum = sum.double().points();
        }
        sum
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use curve25519_dalek::{constants::EIGHT_TORSION, edwards::CompressedEdwardsY, scalar::Scalar};
    use sha2::{Digest, Sha512};

    fn hash(n: u64) -> [u8; 32] {
        Sha512::digest(n.to_le_bytes())[..32].try_into().unwrap()
    }

    /// Hashes (about half are points), every small-order point, sums with them, and non-canonical y values.
    fn encodings() -> Vec<[u8; 32]> {
        let mut all: Vec<[u8; 32]> = (0..300).map(hash).collect();
        let points: Vec<_> = all.iter().filter_map(|b| CompressedEdwardsY(*b).decompress()).take(16).collect();
        for torsion in EIGHT_TORSION {
            all.push(torsion.compress().0);
            all.extend(points.iter().map(|p| (p + torsion).compress().0));
        }
        for low in 0..=255u8 {
            for high in [0x7f, 0xff] {
                let mut bytes = [0xff; 32];
                (bytes[0], bytes[31]) = (low, high);
                all.push(bytes);
            }
        }
        for low in 0..4 {
            for high in [0, 0x80] {
                let mut bytes = [0; 32];
                (bytes[0], bytes[31]) = (low, high);
                all.push(bytes);
            }
        }
        all
    }

    #[test]
    fn decompress_takes_the_same_points_as_dalek() {
        let curve = Curve::new();
        let mut taken = 0;
        for bytes in encodings() {
            let ours = curve.decompress(&bytes).map(|[x, y]| {
                let mut out = to_bytes(&y);
                out[31] |= to_bytes(&x)[0] << 7;
                out
            });
            let theirs = CompressedEdwardsY(bytes).decompress().map(|p| p.compress().0);
            assert_eq!(ours, theirs, "{bytes:02x?}");
            taken += ours.is_some() as usize;
        }
        assert!(taken > 250);
    }

    #[test]
    fn two_teeth_multiply_as_dalek() {
        multiply_as_dalek(2);
    }
    #[test]
    fn three_teeth_multiply_as_dalek() {
        multiply_as_dalek(3);
    }
    #[test]
    fn four_teeth_multiply_as_dalek() {
        multiply_as_dalek(4);
    }
    #[test]
    fn five_teeth_multiply_as_dalek() {
        multiply_as_dalek(5);
    }

    fn multiply_as_dalek(teeth: usize) {
        let curve = Curve::new();
        let mut scalars: Vec<Scalar> = (0..24).map(|i| Scalar::from_bytes_mod_order(hash(1000 + i))).collect();
        scalars.extend((0..4).map(|i| -Scalar::from(1u64 << i)));
        scalars.extend([1u64, 2, 3, 8, 1 << 63].map(Scalar::from));
        scalars.push(Scalar::from_bytes_mod_order(std::array::from_fn(|i| if i == 31 { 0x10 } else { 0 })));
        let points: Vec<_> = encodings()
            .into_iter()
            .filter_map(|b| Some((curve.decompress(&b)?, CompressedEdwardsY(b).decompress()?)))
            .collect();
        let affine: Vec<_> = points.iter().map(|p| p.0).collect();
        let shape = Shape { teeth };
        let tables = shape.tables(&curve, &affine);
        let tables: Vec<&[Niels]> = tables.chunks_exact(shape.entries()).collect();
        for scalar in &scalars {
            let ours = shape.digits(scalar.as_bytes()).multiply(&tables);
            for (ours, (_, point)) in ours.iter().zip(&points) {
                assert_eq!(*ours, (scalar * point).compress().0, "{scalar:?}");
            }
        }
    }
}
