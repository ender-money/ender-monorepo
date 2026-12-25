//! Lite Sync prototype: finds a viewing key's notes in a QuickSync snapshot.
//!
//! `lite-sync [--root <snapshot>] [--fixtures <rows.json>] [--threads 2] [--teeth 4]`
//! `POST /scan?chain=eth&from=<unix>&until=<unix>&side=received` with the 32 key bytes as the body. `side` is
//! `received` or `sent` (see `scan::Side`); without it, both.
//!
//! Plain HTTP on the loopback, for local tests only: it has no attestation and no encryption to the client.
//! Never send it a real wallet's key.

mod comb;
mod data;
mod pair;
mod scan;

use std::{collections::HashMap, path::PathBuf, time::Instant};

use serde_json::json;
use tiny_http::{Method, Request, Response, Server};
use zeroize::Zeroizing;

use data::{CHAINS, FIXTURE, Notes, Result};
use scan::{Scanner, Side};

fn answer(scanner: &Scanner, request: &mut Request) -> std::result::Result<serde_json::Value, u16> {
    let url = request.url().to_owned();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    if *request.method() != Method::Post || path != "/scan" {
        return Err(404);
    }
    let query: HashMap<&str, &str> = query.split('&').filter_map(|p| p.split_once('=')).collect();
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
    let mut key = Zeroizing::new([0; 33]);
    let mut length = 0;
    while length < key.len() {
        match request.as_reader().read(&mut key[length..]).map_err(|_| 400u16)? {
            0 => break,
            n => length += n,
        }
    }
    if length != 32 {
        return Err(400);
    }
    let start = Instant::now();
    let found =
        scanner.scan(key[..32].try_into().unwrap(), |c| chain.map_or(c != FIXTURE, |chain| c == chain), times, side);
    let matches: Vec<String> = found
        .notes
        .iter()
        .map(|i| {
            let note = &scanner.notes.notes[*i as usize];
            format!("{}/{}/{}", CHAINS[note.chain as usize], note.tree, note.position)
        })
        .collect();
    Ok(json!({ "count": found.count, "points": found.points, "matches": matches, "ms": start.elapsed().as_secs_f64() * 1000.0 }))
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut options: HashMap<&str, &str> =
        args.chunks(2).filter_map(|p| Some((p[0].as_str(), p.get(1)?.as_str()))).collect();
    let mut number = |name, default| options.remove(name).map_or(Ok(default), str::parse::<usize>);
    let (threads, teeth) = (number("--threads", 2)?, number("--teeth", 4)?);
    let (root, fixtures) =
        (options.remove("--root").map(PathBuf::from), options.remove("--fixtures").map(PathBuf::from));
    if !options.is_empty() || args.len() % 2 != 0 || threads == 0 || teeth == 1 || teeth > 5 {
        return Err(
            "usage: lite-sync [--root <snapshot>] [--fixtures <rows.json>] [--threads 2] [--teeth 0|2..5]".into()
        );
    }

    let start = Instant::now();
    let notes = Notes::load(root.as_deref(), fixtures.as_deref(), threads)?;
    let read = start.elapsed().as_millis();
    let scanner = Scanner::new(notes, teeth, threads);
    let server = Server::http("127.0.0.1:0")?;
    println!(
        "{}",
        json!({
            "port": server.server_addr().to_ip().unwrap().port(),
            "notes": scanner.notes.notes.len(),
            "points": scanner.notes.points.len(),
            "readMs": read,
            "tablesMs": start.elapsed().as_millis() - read,
            "tablesMiB": scanner.table_bytes() >> 20,
        })
    );
    for mut request in server.incoming_requests() {
        let _ = match answer(&scanner, &mut request) {
            Ok(value) => request.respond(Response::from_string(value.to_string())),
            Err(status) => request.respond(Response::empty(status)),
        };
    }
    Ok(())
}
