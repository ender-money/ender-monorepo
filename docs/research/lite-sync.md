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
| Resident after the start (with no TXID rows) | 1,131 MiB: 594 tables, 327 rows (deflated), the rest notes and indexes |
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

## The engine with Lite Sync (2026-12-27)

The second option of the Merkle paths, tested: `packages/engine/src/lite-sync.ts` gives RAILGUN's engine the wallet's rows from the service and a hash alone for each other commitment. `packages/engine/bench/lite-spend.ts` runs the engine in Chromium on a fork of Sepolia. New wallets that knew their notes from the service alone paid privately and unshielded, and the contract took the proofs. Their notes and history were the same as from the whole history. A device that was closed got a new note and a spend with 96 bytes of hashes, in 0.4 s.

The first sync of a new, empty wallet on Ethereum (one Chromium on 4 Neoverse N1 cores, with the service on the same machine; files from the same machine too, so no download time):

| | Whole history | Lite Sync |
|---|---:|---:|
| Download | 218.3 MiB | 10.4 MiB |
| Time to the balance | 297 s | 16.6 s |
| Time to the end (the finished trees' roots) | 359 s | 54.0 s |
| Stored | 1,413 MiB | 52 MiB |

Of the 16.6 s, the service took 5.4 s. The rest of the 54 s is the trees: 7.5 s of Poseidon for each finished one. A phone was not measured.

- **What both have.** The service and the hash files can be at different blocks. The wallet takes the older one's, and the rest from the RPC: a hash after the service's last leaf would hide a note. So the service's answer has its last block and each tree's length (`copy`).
- **A leaf past a tree's end.** The copy has Ethereum's leaf 1/0 as 0/65536. RAILGUN's engine converts it, and the service did not at first: it would have missed the spend of that note.
- **Rows for any key.** A random key opens some 60 to 110 rows on Sepolia, at points of small order. RAILGUN drops them all, but they are in each first answer.

This test build has no proof of innocence (no node watches a fork), and no TXID tree: the next section has them.

## The TXID tree and the proofs of innocence (2026-12-27)

The TXID tree now comes the same way (`liteTxids` in `lite-sync.ts`): the hash of each leaf, and the service's rows for the wallet's own transactions. RAILGUN's node (`ppoi.fdi.network`) accepted the root of each tree, for a new, empty wallet on each real network:

| Network | Transactions | Files, with the notes' hashes | Time for the TXIDs |
|---|---:|---:|---:|
| Ethereum | 167,730 | 15.6 MiB | 20.4 s |
| Arbitrum | 76,434 | 6.7 MiB | 9.9 s |
| Polygon | 56,861 | 5.1 MiB | 9.4 s |
| BNB Smart Chain | 29,037 | 3.5 MiB | 4.8 s |
| Sepolia | 5,504 | 0.7 MiB | 1.9 s |

Two networks ran at a time, but for Ethereum. The TXID hashes of all networks are 10.2 MiB. Sepolia's TXIDs stop at 4,178 transactions with the whole history (the break in RAILGUN's verification hashes, [quicksync-r2.md](quicksync-r2.md)); the hashes do not need that chain.

Ethereum's first sync with the proofs of innocence, in the same setup as above (one run each; the service ran on the same machine for Lite Sync only):

| | Whole history | Lite Sync |
|---|---:|---:|
| Download | 218.7 MiB | 15.6 MiB |
| Time to the balance | 307 s | 18.5 s |
| Time to the end (all roots, and the TXIDs) | 433 s | 78.0 s |
| Stored | 2,244 MiB | 52 to 84 MiB |

`bench/lite-spend.ts --poi` has the wallet's side, on the fork of Sepolia with the script as RAILGUN's node. A wallet paid and unshielded, and closed. A new device knew all of it from the service. When the node had validated the two transactions, the device made both proofs of innocence (RAILGUN's prover verifies each before it sends it), at a root that the node had. The data that goes into a proof was the same as from the whole history, also after wrong hashes and with no service.

- **RAILGUN's wait for unshields.** Its own TXID sync, which takes over after refused hashes, stopped at the first unshield of another wallet: Lite Sync gives no event for it. It now goes on when the notes are read up to that block.
- **The end of the copy.** RAILGUN's node can be some transactions ahead of the copy (9 to 11 on Ethereum in these tests). The engine read 20 MiB of the copy again for them; now it asks the Squid.
- **The service's memory.** The TXID rows are 133 MiB of it (deflated). Resident after the start: 1,306 MiB; peak: 1,476 MiB; start: 32 s. The rows are public and could stay on the disk.
- **What the service can still do.** It can leave a transaction out, and then its proof waits with no error. The hashes cannot show that.

## Not done

- A real spend on a real network, with RAILGUN's own node taking its proof of innocence.
- Nothing writes the hash files to R2: `scripts/hashes-export.mjs` makes them from a snapshot.

- No attestation and no encryption to the client: plain HTTP on the loopback.
- The snapshot is fixed: no new blocks.
- One scan at a time: a full scan (10 s) holds back a day's scan (29 ms).
- No check of `comb.rs` and `pair.rs` by someone else. The tests compare them with curve25519-dalek and fiat-crypto.
- Not run on AWS: no CPU-credit or Graviton numbers.
