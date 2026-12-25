# Lite Sync (prototype, 2026-12-25)

Question: can a server find a wallet's RAILGUN notes from its viewing key, fast and on a cheap server, so that a phone does not download and scan the whole history? The server would run in a TEE (AWS NitroTPM with an attested image, about $17.51 a month on a `t4g.small`), and the key would live there only for one request. The spending key never leaves the device.

## Data (R2 copy, 2026-12-25)

| Network | Commitments | Nullifiers | R2 size |
|---|---:|---:|---:|
| Ethereum | 340,780 | 300,942 | 226.3 MB |
| Arbitrum | 143,362 | 121,990 | 100.9 MB |
| Polygon | 108,521 | 89,257 | 66.9 MB |
| BNB Smart Chain | 85,431 | 50,785 | 53.4 MB |
| Base | 958 | 472 | 1.2 MB |
| All | 679,052 | 563,446 | 448.7 MB |

In the last 30 days, about 2,058 commitments came each day. The commitments have 811,496 distinct curve points: many notes share one (the same sender and receiver, a wallet's shield key).

## Scan speed

Two Neoverse N1 cores (the core of Graviton2), the same queries to both, with the same answers. The JavaScript is `packages/engine/src/cpu-tasks.ts` (RAILGUN's code, with WASM for the curve) in two workers; the Rust is `apps/lite-sync`.

| Scan | JavaScript | Rust | Rust, received only |
|---|---:|---:|---:|
| Ethereum | 126.4 s | 5.4 s | 3.7 s |
| All five networks | 244.7 s | 10.2 s | 7.0 s |
| A day (median of 30) | 474 ms | 29 ms | 25 ms |
| The busiest day (19,101 commitments) | 4.3 s | 38 ms | 34 ms |

- curve25519-dalek with no tables: 34 s for Ethereum. The tables (768 bytes for each point, 594 MiB) and the NEON field code (`pair.rs`) give the rest.
- The scan uses both cores: 1.99 times as fast on two as on one, 3.76 times on four.
- In the hot loop, 1,678 loads and stores go to the stack for 1,998 vector multiplications: NEON has too few registers for the layout. Packing two limbs in each register, or assembly, may give 1.3 to 2 times more. Not tried.
- A receiver's key comes from a note's first point only (`blindedSenderViewingKey`, `ephemeralKeys[0]`). The balance needs 69% of the multiplications; the notes that the wallet sent come in a second pass.

## Memory and start

| | |
|---|---|
| Start (read, then tables) | 29 s |
| Resident after the start | 1,131 MiB: 594 tables, 327 rows (deflated), the rest notes and indexes |
| Peak | 1,293 MiB |
| With `--teeth 3` | 297 MiB less, and scans about 30% slower |

The copy grows about 9% a month, so a 2 GiB server has a few months of room with 4 teeth.

## What the answer has

The service finds the notes that the key opens and the spends of the received ones (`poseidon(poseidon(viewingKey), position)` in the note's tree, as RAILGUN's `AbstractWallet`), and gives the copy's rows of all of them: commitments, nullifiers and unshields, as RAILGUN's QuickSync gets them. A later scan sends the positions of the wallet's unspent notes, and gets their new spends. The fixtures check the nullifiers against RAILGUN's own `TransactNote.getNullifier`, with keys above and below the field's modulus.

The service does not decrypt the notes or check their hashes: that needs the wallet's master public key and RAILGUN's token lookup, and RAILGUN's code checks each note that the engine stores (`createScannedDBCommitments`). A false match (a note at a point of small order opens with many keys) is dropped there.

## What a spend needs

RAILGUN's engine on the device has the whole history today. With Lite Sync it has the wallet's rows only. Two parts of a spend need more:

1. **The Merkle path of each input** (`Transaction.deriveTransactionInputs` calls `getRoot` and `getMerkleProof` of the UTXO tree). The path depends on every leaf of the note's tree. The contract keeps every past root (`rootHistory`), so a path at any root that the contract has is valid, and the device can check the root with one call. Options:
   - The service gives each unspent note's path at the newest root of its tree. The device checks the root on the chain. `getRoot` and `getMerkleProof` would need a patch, as `fast-trees.ts` patches other methods of the tree. The download is about 0.5 KB a note.
   - The device downloads the commitments' hashes only (20.7 MiB for all networks, against 448.7 MB today) and makes the trees with RAILGUN's code, as now. No change in how RAILGUN spends, but the device still makes every tree.
2. **Proof of innocence.** A spend's proof before the transaction (`generatePreTransactionPOI`) asks the POI node for the list proofs of the inputs' blinded commitments (`poseidon(hash, npk, global position)`, all from the note) and makes a stand-in TXID proof: it needs no TXID tree. The device does need the TXID tree for the proofs after a transaction (`generatePOIsAllSentCommitmentsAndUnshieldEvents`, which reads `getRailgunTxidCurrentMerkletreeData`) and for the "TXID tree behind the POI node" pause (`txidStatus`). The copy's `transactions` rows are 122 MiB deflated (329,210 rows); the tree needs only each one's leaf hash (about 10 MiB), and the full rows only for the wallet's own transactions, which the service can give.

## Not done

- No attestation and no encryption to the client: plain HTTP on the loopback.
- The snapshot is fixed: no new blocks.
- One request at a time: a full scan (10 s) holds back a day's scan (29 ms).
- No check of `comb.rs` and `pair.rs` by someone else. The tests compare them with curve25519-dalek and fiat-crypto.
- Not run on AWS: no CPU-credit or Graviton numbers.
