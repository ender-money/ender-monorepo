//! Which of the wallet's notes are spent, as RAILGUN's engine sees it: a note is spent when the copy has the
//! nullifier `poseidon(nullifyingKey, position)` in the note's tree, where `nullifyingKey = poseidon(viewingKey)`
//! (`AbstractWallet` and `TransactNote.getNullifier`).

use ark_bn254::Fr;
use ark_ff::{BigInteger, PrimeField};
use light_poseidon::{Poseidon, PoseidonHasher};
use std::sync::{LazyLock, Mutex};

use zeroize::Zeroize;

/// For one input and for two. Made once: making the parameters takes milliseconds.
static HASHERS: LazyLock<Mutex<[Poseidon<Fr>; 2]>> =
    LazyLock::new(|| Mutex::new([1, 2].map(|inputs| Poseidon::<Fr>::new_circom(inputs).unwrap())));
fn hash(inputs: &[Fr]) -> Fr {
    HASHERS.lock().unwrap()[inputs.len() - 1].hash(inputs).unwrap()
}

/// Secret: it links the wallet's spends. Zeroed when dropped.
pub struct NullifyingKey(Fr);

impl NullifyingKey {
    pub fn new(viewing_key: &[u8; 32]) -> Self {
        // As RAILGUN's Poseidon, the key's bytes are a big-endian number modulo the field (the tests check keys above it).
        let mut input = Fr::from_be_bytes_mod_order(viewing_key);
        let key = hash(&[input]);
        input.zeroize();
        NullifyingKey(key)
    }

    pub fn nullifier(&self, position: u32) -> [u8; 32] {
        hash(&[self.0, Fr::from(position)]).into_bigint().to_bytes_be().try_into().unwrap()
    }
}

impl Drop for NullifyingKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// circomlib's Poseidon: poseidon([1, 2]), from its test vectors.
    #[test]
    fn same_as_circomlib() {
        let hash = super::hash(&[Fr::from(1), Fr::from(2)]);
        assert_eq!(
            hash.into_bigint().to_string(),
            "7853200120776062878684798364095072458815029376092732009249414926327459813530"
        );
    }
}
