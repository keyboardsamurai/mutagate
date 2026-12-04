//! A small HTTP/1.1 server on the standard library: one request per connection, no request body.

use std::io::{self, BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};

/// A request: its method, its path and its query parameters in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
}

impl Request {
    /// Parses a request line such as `GET /api/matrix/cells/1/2?value=7 HTTP/1.1`; None when it is malformed.
    pub fn parse(line: &str) -> Option<Request> {
        let mut parts = line.split_whitespace();
        let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
        if !version.starts_with("HTTP/") || parts.next().is_some() {
            return None;
        }
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let query = query
            .split('&')
            .filter(|pair| !pair.is_empty())
            .map(|pair| {
                let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
                (name.to_string(), value.to_string())
            })
            .collect();
        Some(Request { method: method.to_string(), path: path.to_string(), query })
    }

    /// The first value of a query parameter.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(n, _)| n == name).map(|(_, value)| value.as_str())
    }
}

/// A response: status code, content type and body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

impl Response {
    pub fn new(status: u16, content_type: &str, body: String) -> Response {
        Response { status, content_type: content_type.to_string(), body }
    }

    pub fn json(status: u16, body: String) -> Response {
        Response::new(status, "application/json", body)
    }

    pub fn not_found() -> Response {
        Response::json(404, "{\"error\":\"not found\"}".to_string())
    }

    /// The response as HTTP/1.1 bytes; the connection closes after it.
    pub fn to_bytes(&self) -> Vec<u8> {
        format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.status,
            reason(self.status),
            self.content_type,
            self.body.len(),
            self.body
        )
        .into_bytes()
    }
}

/// The reason phrase of a status code.
fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Internal Server Error",
    }
}

/// Serves the connections of the listener one at a time with the handler, until accept fails.
pub fn serve(listener: TcpListener, handler: impl Fn(&Request) -> Response) -> io::Result<()> {
    for stream in listener.incoming() {
        if let Err(e) = respond(stream?, &handler) {
            eprintln!("matrixd: {e}");
        }
    }
    Ok(())
}

/// Reads one request and writes the response of the handler; a malformed request line gets 400.
fn respond(mut stream: TcpStream, handler: &impl Fn(&Request) -> Response) -> io::Result<()> {
    let mut lines = BufReader::new(stream.try_clone()?).lines();
    let line = lines.next().transpose()?.unwrap_or_default();
    // Skip the header lines up to the empty line.
    for header in lines {
        if header?.is_empty() {
            break;
        }
    }
    let response = match Request::parse(&line) {
        Some(request) => handler(&request),
        None => Response::json(400, "{\"error\":\"malformed request line\"}".to_string()),
    };
    stream.write_all(&response.to_bytes())?;
    stream.flush()
}
