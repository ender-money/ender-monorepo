//! Reads a QuickSync snapshot. Of each commitment it keeps what a scan needs, and the row as the copy has it.
//! Of each nullifier and unshield, the row and the keys to find it.
//! Layout: `<root>/<chain>.json` (the head) and `<root>/<chain>/<file>` (gzipped chunks and an NDJSON tail).

use std::{
    borrow::Cow,
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
};

use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
/// The index is the chain's number in a request's records: only add at the end.
pub const CHAINS: [&str; 7] = ["eth", "arb", "bsc", "polygon", "base", "fixture", "sepolia"];
pub const FIXTURE: u8 = 5;

/// What the snapshot has of one chain: everything up to block `cursor`, which is `trees[i]` leaves in tree `i`.
#[derive(Serialize)]
pub struct Copy {
    pub cursor: u64,
    pub trees: Vec<u32>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    /// Sealed with the viewing key itself: no curve point.
    Generated,
    Legacy,
    Transact,
    Shield,
}

/// The sealed bytes are iv (16), tag (16) and the ciphertext, at `start..end` of `Notes::bytes`.
pub struct Note {
    pub chain: u8,
    pub kind: Kind,
    pub tree: u32,
    pub position: u32,
    pub time: u32,
    start: u32,
    end: u32,
}

/// Rows as text, deflated in groups: they are for the answer only.
#[derive(Default)]
pub struct Rows {
    blocks: Vec<Box<[u8]>>,
    /// The block of each row, and where the row ends in the block's text. It starts where the row before it ends,
    /// or at 0.
    rows: Vec<(u32, u32)>,
    open: String,
}
const ROWS_PER_BLOCK: u32 = 64;
impl Rows {
    fn push(&mut self, row: &str) {
        self.open.push_str(row);
        self.rows.push((self.blocks.len() as u32, self.open.len() as u32));
        if self.rows.len() as u32 % ROWS_PER_BLOCK == 0 {
            self.close();
        }
    }
    fn close(&mut self) {
        if self.open.is_empty() {
            return;
        }
        let mut deflate = DeflateEncoder::new(Vec::new(), Compression::fast());
        deflate.write_all(self.open.as_bytes()).unwrap();
        self.blocks.push(deflate.finish().unwrap().into_boxed_slice());
        self.open.clear();
    }
    /// Both must be closed.
    fn append(&mut self, other: Rows) {
        let offset = self.blocks.len() as u32;
        self.rows.extend(other.rows.into_iter().map(|(block, end)| (block + offset, end)));
        self.blocks.extend(other.blocks);
    }
    pub fn len(&self) -> u32 {
        self.rows.len() as u32
    }
    pub fn bytes(&self) -> usize {
        self.blocks.iter().map(|b| b.len()).sum::<usize>() + size_of_val(&self.rows[..])
    }
    /// The rows at these indexes, in this order.
    pub fn get(&self, indexes: &[u32]) -> Vec<Box<RawValue>> {
        let mut texts: HashMap<u32, String> = HashMap::new();
        indexes
            .iter()
            .map(|&i| {
                let (block, end) = self.rows[i as usize];
                let start = match i.checked_sub(1).map(|j| self.rows[j as usize]) {
                    Some((before, end)) if before == block => end,
                    _ => 0,
                };
                let text = texts.entry(block).or_insert_with(|| {
                    let mut text = String::new();
                    DeflateDecoder::new(&self.blocks[block as usize][..]).read_to_string(&mut text).unwrap();
                    text
                });
                RawValue::from_string(text[start as usize..end as usize].to_owned()).unwrap()
            })
            .collect()
    }
}

/// A nullifier: a note of `tree` was spent in `tx`. Sorted by chain, tree and nullifier, as a lookup needs.
pub struct Spend {
    pub chain: u8,
    pub tree: u32,
    pub nullifier: [u8; 32],
    pub tx: [u8; 32],
    /// In `Notes::spend_rows`.
    pub row: u32,
}

/// A chain's RAILGUN transactions, in the order of the TXID tree: the index is the leaf's place, counted over all trees.
#[derive(Default)]
pub struct Txids {
    /// The row of each, in `Notes::tx_rows`.
    pub rows: Vec<u32>,
    /// Never smaller than the one before.
    blocks: Vec<u32>,
    /// (first commitment, commitments, index), sorted. Of those that made any.
    made: Vec<(u32, u32, u32)>,
    /// (tree, nullifier, index), sorted.
    spent: Vec<(u32, [u8; 32], u32)>,
}
impl Txids {
    /// The transaction that made the commitment at this place, counted over all trees. None for a shield.
    pub fn made(&self, place: u32) -> Option<u32> {
        let &(first, count, index) = self.made[..self.made.partition_point(|m| m.0 <= place)].last()?;
        (place - first < count).then_some(index)
    }
    /// The transaction that spent a note of this tree.
    pub fn spent(&self, tree: u32, nullifier: &[u8; 32]) -> Option<u32> {
        let at = self.spent.binary_search_by_key(&(tree, nullifier), |s| (s.0, &s.1)).ok()?;
        Some(self.spent[at].2)
    }
    /// The first transaction at this block or later.
    pub fn from_block(&self, block: u32) -> Option<u32> {
        let at = self.blocks.partition_point(|b| *b < block);
        (at < self.blocks.len()).then_some(at as u32)
    }

    /// The tree goes up to the first row with no leaf hash (the copy's Worker adds them some time later): the hash files end there too.
    fn new(chain: &str, mut found: Vec<Tx>) -> Result<Self> {
        found.sort_unstable_by_key(|t| t.id);
        if let Some(t) = found.windows(2).find(|w| w[0].id == w[1].id) {
            return Err(format!("{chain}: two transactions with the ID {:?}", t[0].id).into());
        }
        let mut all = Txids::default();
        for (i, tx) in found.into_iter().take_while(|t| t.hashed).enumerate() {
            let i = i as u32;
            all.rows.push(tx.row);
            all.blocks.push(u32::try_from(tx.id[0])?);
            if tx.count > 0 {
                all.made.push((tx.first, tx.count, i));
            }
            all.spent.extend(tx.nullifiers.into_iter().map(|n| (tx.tree_in, n, i)));
        }
        all.made.sort_unstable();
        all.spent.sort_unstable();
        all.spent.shrink_to_fit();
        Ok(all)
    }
}

/// A RAILGUN transaction as its file has it.
struct Tx {
    chain: u8,
    /// The block, the transaction in the block, and the place in the transaction: the order of RAILGUN's TXID tree.
    id: [u64; 3],
    first: u32,
    count: u32,
    tree_in: u32,
    nullifiers: Vec<[u8; 32]>,
    hashed: bool,
    row: u32,
}

#[derive(Default)]
pub struct Notes {
    pub notes: Vec<Note>,
    /// The row of each note, at the note's index.
    pub rows: Rows,
    pub spends: Vec<Spend>,
    pub spend_rows: Rows,
    /// (chain, transaction hash, row in `unshield_rows`), sorted.
    pub unshields: Vec<(u8, [u8; 32], u32)>,
    pub unshield_rows: Rows,
    /// By chain. None for a chain whose copy has no RAILGUN transactions (Base).
    pub txids: HashMap<u8, Txids>,
    pub tx_rows: Rows,
    bytes: Vec<u8>,
    /// Each distinct point once: many notes share one (the same sender and receiver, or a wallet's shield key).
    pub points: Vec<[u8; 32]>,
    /// Sorted.
    pub uses: Vec<Use>,
    /// By chain. None for the fixtures.
    pub copies: HashMap<u8, Copy>,
}

/// A point's role in a note. The receiver's key comes from the first point (`blindedSenderViewingKey`, or
/// `ephemeralKeys[0]` in a legacy note, as RAILGUN's `AbstractWallet`), and the sender's from the second.
/// (point, note, sides)
pub type Use = (u32, u32, u8);
pub const RECEIVE: u8 = 1;
pub const SEND: u8 = 2;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    tree_number: u32,
    tree_position: u32,
    block_timestamp: &'a str,
    commitment_type: &'a str,
    #[serde(borrow, default)]
    encrypted_random: Option<[&'a str; 2]>,
    #[serde(default)]
    shield_key: Option<&'a str>,
    #[serde(borrow, default)]
    encrypted_bundle: Option<[&'a str; 3]>,
    #[serde(borrow, default)]
    ciphertext: Option<Transact<'a>>,
    #[serde(borrow, default)]
    legacy_ciphertext: Option<Legacy<'a>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transact<'a> {
    #[serde(borrow)]
    ciphertext: Sealed<'a>,
    blinded_sender_viewing_key: &'a str,
    blinded_receiver_viewing_key: &'a str,
    memo: &'a str,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Legacy<'a> {
    #[serde(borrow)]
    ciphertext: Sealed<'a>,
    ephemeral_keys: [&'a str; 2],
    memo: Vec<&'a str>,
}
#[derive(Deserialize)]
struct Sealed<'a> {
    iv: &'a str,
    tag: &'a str,
    #[serde(borrow)]
    data: Vec<&'a str>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NullifierRow<'a> {
    tree_number: u32,
    nullifier: &'a str,
    transaction_hash: &'a str,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnshieldRow<'a> {
    transaction_hash: &'a str,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TxRow<'a> {
    id: &'a str,
    #[serde(borrow)]
    nullifiers: Vec<&'a str>,
    #[serde(borrow)]
    commitments: Vec<&'a str>,
    utxo_tree_in: &'a str,
    utxo_tree_out: &'a str,
    utxo_batch_start_position_out: &'a str,
    has_unshield: bool,
    #[serde(default)]
    leaf_hash: Option<&'a str>,
}
/// A chunk, and the fixtures' file.
#[derive(Deserialize)]
struct Chunk<'a> {
    #[serde(borrow)]
    commitments: Vec<&'a RawValue>,
    #[serde(borrow, default)]
    nullifiers: Vec<&'a RawValue>,
    #[serde(borrow, default)]
    unshields: Vec<&'a RawValue>,
    #[serde(borrow, default)]
    transactions: Vec<&'a RawValue>,
}
#[derive(Deserialize)]
struct Head {
    cursor: u64,
    chunks: Vec<File>,
    tail: File,
}
#[derive(Deserialize)]
struct File {
    file: String,
}

/// Appends hex. With a width, zeros fill the left: the copy drops them in old rows, and RAILGUN's
/// QuickSync formatters put them back.
fn hex(out: &mut Vec<u8>, text: &str, width: Option<usize>) -> Result<()> {
    let text = text.strip_prefix("0x").unwrap_or(text);
    let digits = width.map_or(text.len(), |w| w * 2);
    if text.len() > digits || digits % 2 != 0 {
        return Err(format!("{} hex digits for {width:?} bytes", text.len()).into());
    }
    let mut high = None;
    for c in std::iter::repeat_n('0', digits - text.len()).chain(text.chars()) {
        let digit = c.to_digit(16).ok_or("not hex")? as u8;
        match high.take() {
            None => high = Some(digit),
            Some(high) => out.push(high << 4 | digit),
        }
    }
    Ok(())
}
pub fn point(text: &str) -> Result<[u8; 32]> {
    let mut out = Vec::with_capacity(32);
    hex(&mut out, text, Some(32))?;
    Ok(out.try_into().unwrap())
}

/// A commitment's place, counted over all trees. RAILGUN gives a transaction with no commitment tree 99999, position 99999.
pub fn place(tree: u32, position: u32) -> u32 {
    tree.saturating_mul(1 << 16).saturating_add(position)
}
/// RAILGUN's graph ID: three numbers of 32 bytes.
fn graph_id(text: &str) -> Result<[u64; 3]> {
    let mut bytes = Vec::with_capacity(96);
    hex(&mut bytes, text, None)?;
    if bytes.len() != 96 || bytes.chunks(32).any(|word| word[..24] != [0; 24]) {
        return Err(format!("the ID {text}").into());
    }
    Ok([0, 32, 64].map(|at| u64::from_be_bytes(bytes[at + 24..at + 32].try_into().unwrap())))
}

/// One file's notes, before the points of all files are made distinct.
#[derive(Default)]
struct Part {
    notes: Vec<(Note, [Option<([u8; 32], u8)>; 2])>,
    bytes: Vec<u8>,
    rows: Rows,
    spends: Vec<Spend>,
    spend_rows: Rows,
    unshields: Vec<(u8, [u8; 32], u32)>,
    unshield_rows: Rows,
    txs: Vec<Tx>,
    tx_rows: Rows,
}
impl Part {
    fn push(&mut self, chain: u8, kind: &str, raw: &RawValue) -> Result<()> {
        match kind {
            "commitments" => {
                self.commitment(chain, &serde_json::from_str(raw.get())?)?;
                self.rows.push(raw.get());
            }
            "nullifiers" => {
                let row: NullifierRow = serde_json::from_str(raw.get())?;
                let (nullifier, tx) = (point(row.nullifier)?, point(row.transaction_hash)?);
                self.spends.push(Spend { chain, tree: row.tree_number, nullifier, tx, row: self.spend_rows.len() });
                self.spend_rows.push(raw.get());
            }
            "unshields" => {
                let row: UnshieldRow = serde_json::from_str(raw.get())?;
                self.unshields.push((chain, point(row.transaction_hash)?, self.unshield_rows.len()));
                self.unshield_rows.push(raw.get());
            }
            "transactions" => {
                let row: TxRow = serde_json::from_str(raw.get())?;
                self.txs.push(Tx {
                    chain,
                    id: graph_id(row.id)?,
                    // As RAILGUN: the commitment of an unshield is the last one, and it is not in the tree.
                    count: row.commitments.len() as u32 - u32::from(row.has_unshield && !row.commitments.is_empty()),
                    first: place(row.utxo_tree_out.parse()?, row.utxo_batch_start_position_out.parse()?),
                    tree_in: row.utxo_tree_in.parse()?,
                    nullifiers: row.nullifiers.iter().map(|n| point(n)).collect::<Result<_>>()?,
                    hashed: row.leaf_hash.is_some(),
                    row: self.tx_rows.len(),
                });
                self.tx_rows.push(raw.get());
            }
            _ => {}
        }
        Ok(())
    }

    fn chunk(&mut self, chain: u8, json: &[u8]) -> Result<()> {
        let chunk: Chunk = serde_json::from_slice(json)?;
        for (kind, rows) in [
            ("commitments", chunk.commitments),
            ("nullifiers", chunk.nullifiers),
            ("unshields", chunk.unshields),
            ("transactions", chunk.transactions),
        ] {
            rows.into_iter().try_for_each(|raw| self.push(chain, kind, raw))?;
        }
        Ok(())
    }

    fn close(mut self) -> Self {
        [&mut self.rows, &mut self.spend_rows, &mut self.unshield_rows, &mut self.tx_rows]
            .into_iter()
            .for_each(Rows::close);
        self
    }

    fn commitment(&mut self, chain: u8, row: &Row) -> Result<()> {
        let start = self.bytes.len() as u32;
        let out = &mut self.bytes;
        let seal = |out: &mut Vec<u8>, sealed: &Sealed| -> Result<()> {
            hex(out, sealed.iv, Some(16))?;
            hex(out, sealed.tag, Some(16))?;
            sealed.data.iter().try_for_each(|word| hex(out, word, Some(32)))
        };
        let missing = || format!("a {} without its ciphertext", row.commitment_type);
        let (kind, points) = match row.commitment_type {
            "LegacyGeneratedCommitment" => {
                let [iv_tag, random] = row.encrypted_random.ok_or_else(missing)?;
                hex(out, iv_tag, Some(32))?;
                hex(out, random, Some(16))?;
                (Kind::Generated, [None, None])
            }
            "LegacyEncryptedCommitment" => {
                let c = row.legacy_ciphertext.as_ref().ok_or_else(missing)?;
                seal(out, &c.ciphertext)?;
                // The first two words of the memo are not sealed.
                c.memo.iter().skip(2).try_for_each(|word| hex(out, word, None))?;
                (Kind::Legacy, [Some(point(c.ephemeral_keys[0])?), Some(point(c.ephemeral_keys[1])?)])
            }
            "TransactCommitment" => {
                let c = row.ciphertext.as_ref().ok_or_else(missing)?;
                seal(out, &c.ciphertext)?;
                hex(out, c.memo, None)?;
                (
                    Kind::Transact,
                    [Some(point(c.blinded_sender_viewing_key)?), Some(point(c.blinded_receiver_viewing_key)?)],
                )
            }
            "ShieldCommitment" => {
                let bundle = row.encrypted_bundle.ok_or_else(missing)?;
                hex(out, bundle[0], Some(32))?;
                hex(out, bundle[1], Some(32))?;
                out.truncate(start as usize + 48);
                (Kind::Shield, [Some(point(row.shield_key.ok_or_else(missing)?)?), None])
            }
            other => return Err(format!("unknown commitment type {other}").into()),
        };
        // A note to oneself has one point for both.
        let points = match points {
            [a, b] if a == b => [a.map(|p| (p, RECEIVE | SEND)), None],
            [a, b] => [a.map(|p| (p, RECEIVE)), b.map(|p| (p, SEND))],
        };
        let end = self.bytes.len() as u32;
        let time = row.block_timestamp.parse()?;
        // The copy can count on past a tree's end (Ethereum has a leaf at 0/65536, which is 1/0), as RAILGUN's engine expects.
        let (tree, position) = (row.tree_number + (row.tree_position >> 16), row.tree_position & 0xffff);
        self.notes.push((Note { chain, kind, tree, position, time, start, end }, points));
        Ok(())
    }
}

fn read(root: &Path, chain: u8, file: &str, tail: bool) -> Result<Part> {
    let mut part = Part::default();
    let bytes = fs::read(root.join(CHAINS[chain as usize]).join(file))?;
    if tail {
        for line in str::from_utf8(&bytes)?.lines().filter(|l| !l.is_empty()) {
            let (kind, raw): (Cow<str>, &RawValue) = serde_json::from_str(line)?;
            part.push(chain, &kind, raw)?;
        }
    } else {
        let mut json = Vec::new();
        flate2::read::GzDecoder::new(&bytes[..]).read_to_end(&mut json)?;
        part.chunk(chain, &json)?;
    }
    Ok(part.close())
}

impl Notes {
    pub fn load(root: Option<&Path>, chains: &[u8], fixtures: Option<&Path>, threads: usize) -> Result<Self> {
        let mut files = Vec::new();
        let mut copies = HashMap::new();
        for &chain in chains {
            let Some(root) = root else { break };
            let name = CHAINS[chain as usize];
            let head: Head = serde_json::from_slice(&fs::read(root.join(format!("{name}.json")))?)?;
            files.extend(head.chunks.into_iter().map(|c| (root, chain, c.file, false)));
            files.push((root, chain, head.tail.file, true));
            copies.insert(chain, Copy { cursor: head.cursor, trees: Vec::new() });
        }
        let mut parts = in_parallel(threads, files.len(), |i| -> Result<Part> {
            let (root, chain, file, tail) = &files[i];
            read(root, *chain, file, *tail).map_err(|e| format!("{file}: {e}").into())
        });
        if let Some(path) = fixtures {
            let mut part = Part::default();
            part.chunk(FIXTURE, &fs::read(path)?)?;
            parts.push(Ok(part.close()));
        }

        let mut all = Notes { copies, ..Notes::default() };
        let mut known = HashMap::new();
        let mut txs: HashMap<u8, Vec<Tx>> = HashMap::new();
        for part in parts {
            let part = part?;
            let (spends, unshields) = (all.spend_rows.len(), all.unshield_rows.len());
            all.spends.extend(part.spends.into_iter().map(|s| Spend { row: s.row + spends, ..s }));
            all.unshields.extend(part.unshields.into_iter().map(|(chain, tx, row)| (chain, tx, row + unshields)));
            let row = all.tx_rows.len();
            for tx in part.txs {
                txs.entry(tx.chain).or_default().push(Tx { row: tx.row + row, ..tx });
            }
            all.tx_rows.append(part.tx_rows);
            all.rows.append(part.rows);
            all.spend_rows.append(part.spend_rows);
            all.unshield_rows.append(part.unshield_rows);
            let offset = u32::try_from(all.bytes.len())?;
            u32::try_from(all.bytes.len() + part.bytes.len())?;
            all.bytes.extend(part.bytes);
            for (mut note, points) in part.notes {
                note.start += offset;
                note.end += offset;
                for (point, sides) in points.into_iter().flatten() {
                    let id = *known.entry(point).or_insert_with(|| {
                        all.points.push(point);
                        all.points.len() as u32 - 1
                    });
                    all.uses.push((id, all.notes.len() as u32, sides));
                }
                all.notes.push(note);
            }
        }
        // The wallet takes the leaves' hashes from elsewhere and trusts these lengths: no leaf may be missing.
        for (&chain, copy) in &mut all.copies {
            let mut at: Vec<_> = all.notes.iter().filter(|n| n.chain == chain).map(|n| (n.tree, n.position)).collect();
            at.sort_unstable();
            for (tree, position) in at {
                if tree as usize == copy.trees.len() {
                    copy.trees.push(0);
                }
                match copy.trees.last_mut() {
                    Some(length) if *length == position => *length += 1,
                    _ => return Err(format!("{}: a gap before {tree}/{position}", CHAINS[chain as usize]).into()),
                }
            }
        }
        for (chain, found) in txs {
            all.txids.insert(chain, Txids::new(CHAINS[chain as usize], found)?);
        }
        all.spends.sort_unstable_by_key(|s| (s.chain, s.tree, s.nullifier));
        all.unshields.sort_unstable();
        all.uses.sort_unstable();
        all.uses.shrink_to_fit();
        all.notes.shrink_to_fit();
        all.bytes.shrink_to_fit();
        all.points.shrink_to_fit();
        Ok(all)
    }

    /// The spend of a note, if the copy has it.
    pub fn spend(&self, chain: u8, tree: u32, nullifier: &[u8; 32]) -> Option<&Spend> {
        let at =
            self.spends.binary_search_by_key(&(chain, tree, nullifier), |s| (s.chain, s.tree, &s.nullifier)).ok()?;
        Some(&self.spends[at])
    }

    /// The unshields of a transaction.
    pub fn unshields_of(&self, chain: u8, tx: [u8; 32]) -> impl Iterator<Item = u32> + '_ {
        let tx = &tx;
        let from = self.unshields.partition_point(|u| (u.0, &u.1) < (chain, tx));
        let tx = *tx;
        self.unshields[from..].iter().take_while(move |u| (u.0, u.1) == (chain, tx)).map(|u| u.2)
    }

    pub fn sealed(&self, note: &Note) -> &[u8] {
        &self.bytes[note.start as usize..note.end as usize]
    }
}

/// `work(0..count)` on this many threads, in order.
pub fn in_parallel<T: Send>(threads: usize, count: usize, work: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let one = || {
        let mut done = Vec::new();
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            if i >= count {
                return done;
            }
            done.push((i, work(i)));
        }
    };
    let mut done: Vec<(usize, T)> = thread::scope(|scope| {
        let workers: Vec<_> = (0..threads).map(|_| scope.spawn(one)).collect();
        workers.into_iter().flat_map(|w| w.join().unwrap()).collect()
    });
    done.sort_unstable_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, value)| value).collect()
}
