//! The REST handlers under /api/matrix: the matrix and its cells as JSON, with errors as 400.

use crate::http::{Request, Response};
use crate::service::Service;

/// The response to a request under /api/matrix; None when no route matches.
pub fn handle(service: &Service, request: &Request) -> Option<Response> {
    let rest = request.path.strip_prefix("/api/matrix")?;
    let segments: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    match (request.method.as_str(), segments.as_slice()) {
        ("GET", []) => Some(show(service)),
        ("DELETE", []) => {
            service.clear();
            Some(Response::new(204, "application/json", String::new()))
        }
        ("GET", ["cells", row, col]) => Some(respond(position(row, col).and_then(|(row, col)| service.get(row, col).map_err(|e| e.to_string())))),
        ("PUT", ["cells", row, col]) => Some(respond(position(row, col).and_then(|(row, col)| {
            let value = parse(request.param("value"), "value")?;
            service.set(row, col, value).map(|()| value).map_err(|e| e.to_string())
        }))),
        ("POST", ["cells", row, col, "add"]) => Some(respond(position(row, col).and_then(|(row, col)| {
            let delta = parse(request.param("delta"), "delta")?;
            service.add(row, col, delta).map_err(|e| e.to_string())
        }))),
        _ => None,
    }
}

fn show(service: &Service) -> Response {
    let rows: Vec<String> = service.snapshot().iter().map(|row| format!("[{}]", join(row))).collect();
    Response::json(200, format!("{{\"rows\":{},\"cols\":{},\"cells\":[{}]}}", service.rows(), service.cols(), rows.join(",")))
}

fn join(values: &[i32]) -> String {
    values.iter().map(i32::to_string).collect::<Vec<_>>().join(",")
}

fn position(row: &str, col: &str) -> Result<(i32, i32), String> {
    let row = parse(Some(row), "row");
    let col = parse(Some(col), "col");
    Ok((row?, col?))
}

/// An i32 from a path segment or a query value.
fn parse(raw: Option<&str>, name: &str) -> Result<i32, String> {
    let raw = raw.unwrap_or("");
    raw.parse().map_err(|_| format!("invalid {name} {raw:?}"))
}

fn respond(result: Result<i32, String>) -> Response {
    match result {
        Ok(value) => Response::json(200, value.to_string()),
        Err(message) => Response::json(400, format!("{{\"error\":{}}}", quote(&message))),
    }
}

/// A JSON string.
fn quote(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}
