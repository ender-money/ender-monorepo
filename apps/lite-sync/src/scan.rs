//! Which notes a viewing key can open. The same test as RAILGUN's code (`packages/engine/src/cpu-tasks.ts`):
//! AES-256-GCM accepts the note under the key that the viewing key and one of the note's points give.

use std::{collections::HashMap, ops::Range};

use aes_gcm::{
    AesGcm, KeyInit,
    aead::{AeadInOut, consts::U16},
    aes::Aes256,
};
use curve25519_dalek::{edwards::CompressedEdwardsY, scalar::Scalar};
use sha2::{Digest, Sha256, Sha512};
use zeroize::Zeroizing;

use crate::{
    comb::{Curve, Niels, Shape},
    data::{Kind, Note, Notes, RECEIVE, SEND, Use, in_parallel},
};

/// Which points to multiply. `Received` and then `Sent` do the work of `All`, split in two: a wallet's balance
/// needs only the first.
#[derive(Clone, Copy, PartialEq)]
pub enum Side {
    All,
    /// The points that can open a note to the wallet. Notes that it sent can come too, when they share a point.
    Received,
    /// The rest: points that can open only a note that the wallet sent.
    Sent,
}

/// How many points go together: they share one field inversion.
const BATCH: usize = 64;

pub struct Scanner {
    pub notes: Notes,
    threads: usize,
    /// `None` multiplies with curve25519-dalek and no tables, to compare.
    comb: Option<Comb>,
}
struct Comb {
    shape: Shape,
    tables: Vec<Niels>,
    /// Where in `tables` each point's is, in units of `shape.entries()`. `None`: the bytes are no point.
    index: Vec<Option<u32>>,
}

pub struct Found {
    pub count: usize,
    /// How many points it multiplied.
    pub points: usize,
    /// Indexes into `notes.notes`, sorted, and whether the wallet received the note (else it sent it).
    pub notes: Vec<(u32, bool)>,
}

impl Scanner {
    /// With 0 teeth, no tables.
    pub fn new(notes: Notes, teeth: usize, threads: usize) -> Self {
        let comb = (teeth > 0).then(|| {
            let (shape, curve) = (Shape { teeth }, Curve::new());
            let batches: Vec<_> = notes.points.chunks(BATCH).collect();
            let affine = in_parallel(threads, batches.len(), |i| {
                batches[i].iter().map(|b| curve.decompress(b)).collect::<Vec<_>>()
            });
            let mut valid = 0;
            let index = affine.iter().flatten().map(|p| p.map(|_| (valid, valid += 1).0)).collect();
            let affine: Vec<_> = affine.into_iter().flatten().flatten().collect();
            let mut tables = vec![[[0; 4]; 3]; affine.len() * shape.entries()];
            // Written in place: the tables are most of the memory.
            let slots: Vec<_> = tables
                .chunks_mut(BATCH * shape.entries())
                .zip(affine.chunks(BATCH))
                .map(std::sync::Mutex::new)
                .collect();
            in_parallel(threads, slots.len(), |i| {
                let (out, points) = &mut *slots[i].lock().unwrap();
                out.copy_from_slice(&shape.tables(&curve, points));
            });
            drop(slots);
            Comb { shape, tables, index }
        });
        Scanner { notes, threads, comb }
    }

    pub fn table_bytes(&self) -> usize {
        self.comb.as_ref().map_or(0, |c| size_of_val(&c.tables[..]))
    }

    /// `from`: the first (tree, position).
    pub fn scan(
        &self,
        viewing_key: &[u8; 32],
        chains: impl Fn(u8) -> bool + Sync,
        times: Range<u32>,
        from: (u32, u32),
        side: Side,
    ) -> Found {
        let wanted =
            |note: &Note| chains(note.chain) && times.contains(&note.time) && (note.tree, note.position) >= from;
        let mut found: Vec<(u32, bool)> = Vec::new();
        let mut count = 0;
        for (i, note) in self.notes.notes.iter().enumerate().filter(|(_, note)| wanted(note)) {
            count += 1;
            if note.kind == Kind::Generated && side != Side::Sent && opens(viewing_key, self.notes.sealed(note)) {
                found.push((i as u32, true));
            }
        }

        // The notes of each point, for the points that this scan needs.
        let is_wanted = |&(_, note, _): &Use| wanted(&self.notes.notes[note as usize]);
        let has = |uses: &[Use], role| uses.iter().any(|u| u.2 & role != 0 && is_wanted(u));
        let needed = |uses: &&[Use]| match side {
            Side::All => uses.iter().any(is_wanted),
            Side::Received => has(uses, RECEIVE),
            Side::Sent => has(uses, SEND) && !has(uses, RECEIVE),
        };
        let groups: Vec<_> = self.notes.uses.chunk_by(|a, b| a.0 == b.0).filter(needed).collect();
        let scalar = Zeroizing::new(scalar(viewing_key));
        let digits = self.comb.as_ref().map(|comb| comb.shape.digits(scalar.as_bytes()));
        let batches: Vec<_> = groups.chunks(BATCH).collect();
        let hits = in_parallel(self.threads, batches.len(), |i| {
            let mut hits = Vec::new();
            // Each note of the point, in either role: the key is there already.
            let mut open = |uses: &[Use], shared: &[u8; 32]| {
                let hashed = Zeroizing::new(<[u8; 32]>::from(Sha256::digest(shared)));
                for &(_, index, sides) in uses.iter().filter(|u| is_wanted(u)) {
                    let note = &self.notes.notes[index as usize];
                    let key = if note.kind == Kind::Legacy { shared } else { &hashed };
                    if opens(key, self.notes.sealed(note)) {
                        hits.push((index, sides & RECEIVE != 0));
                    }
                }
            };
            match (&self.comb, &digits) {
                (Some(comb), Some(digits)) => {
                    let size = comb.shape.entries();
                    let (uses, tables): (Vec<&[Use]>, Vec<&[Niels]>) = batches[i]
                        .iter()
                        .filter_map(|uses| {
                            Some((*uses, &comb.tables[comb.index[uses[0].0 as usize]? as usize * size..][..size]))
                        })
                        .unzip();
                    for (uses, shared) in uses.iter().zip(digits.multiply(&tables).iter()) {
                        open(uses, shared);
                    }
                }
                _ => {
                    for uses in batches[i] {
                        let point = CompressedEdwardsY(self.notes.points[uses[0].0 as usize]).decompress();
                        if let Some(point) = point {
                            open(uses, &Zeroizing::new((*scalar * point).compress().0));
                        }
                    }
                }
            }
            hits
        });
        // A note with two points of the wallet can be there two times: received wins.
        let mut notes: HashMap<u32, bool> = HashMap::new();
        for (index, received) in hits.into_iter().flatten() {
            *notes.entry(index).or_default() |= received;
        }
        found.extend(notes);
        found.sort_unstable();
        Found { count, points: groups.len(), notes: found }
    }
}

/// As RAILGUN's `getPrivateScalarFromPrivateKey`.
fn scalar(viewing_key: &[u8; 32]) -> Scalar {
    let hash = Zeroizing::new(<[u8; 64]>::from(Sha512::digest(viewing_key)));
    let mut head = Zeroizing::new(<[u8; 32]>::try_from(&hash[..32]).unwrap());
    head[0] &= 0b1111_1000;
    head[31] = head[31] & 0b0111_1111 | 0b0100_0000;
    Scalar::from_bytes_mod_order(*head)
}

fn opens(key: &[u8; 32], sealed: &[u8]) -> bool {
    let (iv, rest) = sealed.split_at(16);
    let (tag, data) = rest.split_at(16);
    let mut data = Zeroizing::new(data.to_vec());
    AesGcm::<Aes256, U16>::new(key.into())
        .decrypt_inout_detached(iv.try_into().unwrap(), &[], data.as_mut_slice().into(), tag.try_into().unwrap())
        .is_ok()
}
