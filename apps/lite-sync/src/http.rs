//! The least of HTTP/1.1 that the prototype needs, so that a request's bytes stay in one buffer, which is zeroed
//! after each request. A body needs `Content-Length`. Answers go in one write, with
//! TCP_NODELAY: an answer in two segments would wait for the client's delayed ACK (40 ms on Linux).

use std::{
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    sync::Mutex,
    thread,
    time::Duration,
};

use zeroize::{Zeroize, Zeroizing};

pub struct Request<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub body: &'a [u8],
}

/// The most bytes of a request's head.
const HEAD: usize = 8192;

/// Each connection's thread holds one request buffer.
const CONNECTIONS: usize = 16;

/// A thread for each connection, so that an idle one holds back no other. `answer` runs one at a time: a scan uses
/// every core that it may.
pub fn serve(listener: TcpListener, body_limit: usize, answer: impl Fn(&Request) -> (u16, String) + Sync) {
    let turn = Mutex::new(());
    let answer = |request: &Request| {
        let _turn = turn.lock().unwrap();
        answer(request)
    };
    thread::scope(|scope| {
        for _ in 0..CONNECTIONS {
            scope.spawn(|| {
                let mut buffer = Zeroizing::new(vec![0u8; HEAD + body_limit]);
                loop {
                    let Ok((mut stream, _)) = listener.accept() else { continue };
                    let _ = connection(&mut stream, &mut buffer, body_limit, &answer);
                    // The request and the start of the next one, if the client sent it already.
                    buffer.as_mut_slice().zeroize();
                }
            });
        }
    });
}

fn connection(
    stream: &mut TcpStream,
    buffer: &mut [u8],
    body_limit: usize,
    answer: &impl Fn(&Request) -> (u16, String),
) -> io::Result<()> {
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut filled = 0;
    loop {
        // The head.
        let head_end = loop {
            if let Some(at) = buffer[..filled].windows(4).position(|w| w == b"\r\n\r\n") {
                break at + 4;
            }
            if filled >= HEAD {
                return reply(stream, 431, "", true);
            }
            match stream.read(&mut buffer[filled..HEAD])? {
                0 => return Ok(()),
                n => filled += n,
            }
        };
        let head = match parse(&buffer[..head_end], body_limit) {
            Ok(head) => head,
            Err(status) => return reply(stream, status, "", true),
        };
        if head.expect_continue {
            stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        }
        // The body.
        let end = head_end + head.length;
        while filled < end {
            match stream.read(&mut buffer[filled..end])? {
                0 => return Ok(()),
                n => filled += n,
            }
        }
        let (status, body) =
            answer(&Request { method: &head.method, target: &head.target, body: &buffer[head_end..end] });
        // What came after this request is the next one's.
        buffer.copy_within(end..filled, 0);
        filled -= end;
        buffer[filled..].zeroize();
        reply(stream, status, &body, head.close)?;
        if head.close {
            return Ok(());
        }
    }
}

struct Head {
    method: String,
    target: String,
    length: usize,
    close: bool,
    expect_continue: bool,
}

fn parse(head: &[u8], body_limit: usize) -> Result<Head, u16> {
    let head = std::str::from_utf8(head).map_err(|_| 400u16)?;
    let mut first = head.split("\r\n").next().unwrap_or_default().split(' ');
    let (method, target, version) = (first.next().unwrap_or_default(), first.next().unwrap_or_default(), first.next());
    let header = |name: &str| {
        let mut fields = head.split("\r\n").skip(1).filter_map(|l| l.split_once(':'));
        fields.find(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().to_ascii_lowercase())
    };
    if header("transfer-encoding").is_some() {
        return Err(411);
    }
    let length = header("content-length").map_or(Ok(0), |v| v.parse::<usize>()).map_err(|_| 400u16)?;
    if length > body_limit {
        return Err(413);
    }
    Ok(Head {
        method: method.to_owned(),
        target: target.to_owned(),
        length,
        close: version != Some("HTTP/1.1") || header("connection").as_deref() == Some("close"),
        expect_continue: header("expect").as_deref() == Some("100-continue"),
    })
}

fn reply(stream: &mut TcpStream, status: u16, body: &str, close: bool) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Content Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    };
    let connection = if close { "close" } else { "keep-alive" };
    let mut out = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {connection}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body.as_bytes());
    stream.write_all(&out)
}
