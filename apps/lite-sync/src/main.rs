//! Lite Sync prototype: finds a viewing key's notes in a QuickSync snapshot.
//!
//! `lite-sync [--root <snapshot>] [--chains eth,arb,bsc,polygon,base] [--fixtures <chunk.json>] [--threads 2] [--teeth 4]`
//! `POST /scan?chain=eth&from=<unix>&until=<unix>&side=received` with the 32 key bytes as the body, and the
//! wallet's notes from earlier scans after them (see `answer`). `side` is `received` or `sent` (see `scan::Side`);
//! without it, both. With a chain, `tree` and `position` give the first commitment to try, and the answer's `copy`
//! says what the service has of the chain: its last block and each tree's length.
//!
//! The answer has the notes that the key opens (`matches`, as `chain/tree/position`), those that it received, the
//! spends of these and of the earlier notes (`spent`: note to transaction hash), and the copy's rows of all of
//! them, as RAILGUN's QuickSync gets them (`rows`). The wallet gives the rows to RAILGUN's own code, which checks
//! that each note hashes to its commitment.
//!
//! `POST /txids?chain=eth&length=<leaves>&launch=<block>` is for the wallet's proofs of innocence, with no key. The body
//! is a record for each note of the wallet: its tree and position (4 bytes each, big endian), then its nullifier (32),
//! or zeros for a note that is not spent.
//! The answer has the RAILGUN transactions that made or spent them (`rows`, each with its `index` in the TXID tree),
//! `length` (the leaves of the TXID tree that the service has, `length` at most), the row of the `last` of these, and
//! `launch`, the first transaction from that block on.
//!
//! Plain HTTP on the loopback, for local tests only: it has no attestation and no encryption to the client.
//! Never send it a real wallet's key.

mod comb;
mod data;
mod http;
mod pair;
mod scan;
mod spent;

use std::{
    collections::{BTreeSet, HashMap},
    net::TcpListener,
    path::PathBuf,
    time::Instant,
};

use serde_json::json;

use http::Request;

use data::{CHAINS, FIXTURE, Notes, Result, place};
use scan::{Scanner, Side};
use spent::NullifyingKey;

/// The most notes from earlier scans in one request.
const MAX_KNOWN: usize = 100_000;

fn answer(scanner: &Scanner, request: &Request) -> std::result::Result<serde_json::Value, u16> {
    let (path, query) = request.target.split_once('?').unwrap_or((request.target, ""));
    let query: HashMap<&str, &str> = query.split('&').filter_map(|p| p.split_once('=')).collect();
    match (request.method, path) {
        ("POST", "/scan") => scan(scanner, &query, request.body),
        ("POST", "/txids") => txids(&scanner.notes, &query, request.body),
        _ => Err(404),
    }
}

fn txids(notes: &Notes, query: &HashMap<&str, &str>, body: &[u8]) -> std::result::Result<serde_json::Value, u16> {
    let number = |name| query.get(name).ok_or(400u16)?.parse::<u32>().map_err(|_| 400u16);
    let chain = CHAINS.iter().position(|c| query.get("chain") == Some(c)).ok_or(400u16)? as u8;
    let (length, launch) = (number("length")?, number("launch")?);
    if body.len() % 40 != 0 {
        return Err(400);
    }
    let all = notes.txids.get(&chain).ok_or(404u16)?;
    let length = length.min(all.rows.len() as u32);
    let mut found = BTreeSet::new();
    for record in body.chunks_exact(40) {
        let word = |at: usize| u32::from_be_bytes(record[at..at + 4].try_into().unwrap());
        let (tree, position) = (word(0), word(4));
        found.extend(all.made(place(tree, position)));
        found.extend(all.spent(tree, record[8..].try_into().unwrap()));
    }
    let found: Vec<u32> = found.into_iter().collect();
    let rows = |indexes: &[u32]| notes.tx_rows.get(&indexes.iter().map(|&i| all.rows[i as usize]).collect::<Vec<_>>());
    let last: Vec<u32> = length.checked_sub(1).into_iter().collect();
    Ok(json!({
        "length": length,
        "launch": all.from_block(launch),
        "last": rows(&last).pop(),
        "rows": found.iter().zip(rows(&found)).map(|(index, row)| json!({ "index": index, "row": row })).collect::<Vec<_>>(),
    }))
}

fn scan(scanner: &Scanner, query: &HashMap<&str, &str>, body: &[u8]) -> std::result::Result<serde_json::Value, u16> {
    let time = |name, default| query.get(name).map_or(Ok(default), |t| t.parse::<u32>().map_err(|_| 400u16));
    let times = time("from", 0)?..time("until", u32::MAX)?;
    // With no chain, all the real ones.
    let chain = match query.get("chain") {
        None => None,
        Some(name) => Some(CHAINS.iter().position(|c| c == name).ok_or(400u16)? as u8),
    };
    let side = match query.get("side").copied() {
        None => Side::All,
        Some("received") => Side::Received,
        Some("sent") => Side::Sent,
        Some(_) => return Err(400),
    };
    let from = (time("tree", 0)?, time("position", 0)?);
    // A place in a tree means nothing in all the chains.
    if chain.is_none() && from != (0, 0) {
        return Err(400);
    }
    // The key, then the notes that the wallet has from earlier scans: 1 byte for the chain (its index in
    // `CHAINS`), 4 for the tree and 4 for the position, big endian. Their spends come back too.
    if body.len() < 32 || (body.len() - 32) % 9 != 0 {
        return Err(400);
    }
    let (key, known) = body.split_at(32);
    let key: &[u8; 32] = key.try_into().unwrap();
    let mut earlier = Vec::with_capacity(known.len() / 9);
    for record in known.chunks_exact(9) {
        let word = |at: usize| u32::from_be_bytes(record[at..at + 4].try_into().unwrap());
        if record[0] as usize >= CHAINS.len() {
            return Err(400);
        }
        earlier.push((record[0], word(1), word(5)));
    }

    let start = Instant::now();
    let found = scanner.scan(key, |c| chain.map_or(c != FIXTURE, |chain| c == chain), times, from, side);
    let notes = &scanner.notes;
    let id = |chain: u8, tree: u32, position: u32| format!("{}/{tree}/{position}", CHAINS[chain as usize]);

    // The spends of the received notes and of the earlier ones.
    let nullifying = NullifyingKey::new(key);
    let mut spent = serde_json::Map::new();
    let mut spends = Vec::new();
    let mut unshields = Vec::new();
    let found_received = found.notes.iter().filter(|(_, received)| *received).map(|&(i, _)| {
        let note = &notes.notes[i as usize];
        (note.chain, note.tree, note.position)
    });
    for (chain, tree, position) in found_received.chain(earlier) {
        let Some(spend) = notes.spend(chain, tree, &nullifying.nullifier(position)) else { continue };
        spent.insert(id(chain, tree, position), json!(format!("0x{}", hex(&spend.tx))));
        if !spends.contains(&spend.row) {
            spends.push(spend.row);
            unshields
                .extend(notes.unshields_of(chain, spend.tx).filter(|row| !unshields.contains(row)).collect::<Vec<_>>());
        }
    }
    drop(nullifying);

    let ids = |received: Option<bool>| -> Vec<String> {
        let wanted = found.notes.iter().filter(|(_, r)| received.is_none_or(|received| *r == received));
        wanted.map(|&(i, _)| &notes.notes[i as usize]).map(|n| id(n.chain, n.tree, n.position)).collect()
    };
    let commitments: Vec<u32> = found.notes.iter().map(|(i, _)| *i).collect();
    Ok(json!({
        "copy": chain.and_then(|chain| notes.copies.get(&chain)),
        "count": found.count,
        "points": found.points,
        "matches": ids(None),
        "received": ids(Some(true)),
        "spent": spent,
        "rows": {
            "commitments": notes.rows.get(&commitments),
            "nullifiers": notes.spend_rows.get(&spends),
            "unshields": notes.unshield_rows.get(&unshields),
        },
        "ms": start.elapsed().as_secs_f64() * 1000.0,
    }))
}

/// Gives freed memory back to the system: glibc keeps it, and a 2 GiB server has little to spare.
fn trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: no pointers; glibc's allocator is the one in use.
    unsafe {
        libc::malloc_trim(0);
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut options: HashMap<&str, &str> =
        args.chunks(2).filter_map(|p| Some((p[0].as_str(), p.get(1)?.as_str()))).collect();
    let mut number = |name, default| options.remove(name).map_or(Ok(default), str::parse::<usize>);
    let (threads, teeth) = (number("--threads", 2)?, number("--teeth", 4)?);
    let chains = options.remove("--chains").unwrap_or("eth,arb,bsc,polygon,base");
    let chains = chains
        .split(',')
        .map(|name| CHAINS.iter().position(|c| *c == name && *c != "fixture").map(|i| i as u8))
        .collect::<Option<Vec<_>>>()
        .ok_or("--chains: unknown chain")?;
    let (root, fixtures) =
        (options.remove("--root").map(PathBuf::from), options.remove("--fixtures").map(PathBuf::from));
    if !options.is_empty() || args.len() % 2 != 0 || threads == 0 || teeth == 1 || teeth > 5 {
        return Err(
            "usage: lite-sync [--root <snapshot>] [--chains <names>] [--fixtures <chunk.json>] [--threads 2] [--teeth 0|2..5]".into()
        );
    }

    // The hashers before the first request.
    drop(NullifyingKey::new(&[0; 32]));
    let start = Instant::now();
    let notes = Notes::load(root.as_deref(), &chains, fixtures.as_deref(), threads)?;
    let read = start.elapsed().as_millis();
    // The files' text is gone: its memory goes back before the tables take theirs, and the tables' scratch after.
    trim();
    let scanner = Scanner::new(notes, teeth, threads);
    trim();
    let listener = TcpListener::bind("127.0.0.1:0")?;
    println!(
        "{}",
        json!({
            "port": listener.local_addr()?.port(),
            "notes": scanner.notes.notes.len(),
            "points": scanner.notes.points.len(),
            "readMs": read,
            "tablesMs": start.elapsed().as_millis() - read,
            "tablesMiB": scanner.table_bytes() >> 20,
            "rowsMiB": (scanner.notes.rows.bytes() + scanner.notes.spend_rows.bytes() + scanner.notes.unshield_rows.bytes()) >> 20,
            "txRowsMiB": scanner.notes.tx_rows.bytes() >> 20,
            "transactions": scanner.notes.tx_rows.len(),
            "spends": scanner.notes.spends.len(),
            "unshields": scanner.notes.unshields.len(),
        })
    );
    http::serve(listener, 32 + 9 * MAX_KNOWN, |request| match answer(&scanner, request) {
        Ok(value) => (200, value.to_string()),
        Err(status) => (status, String::new()),
    });
    Ok(())
}
