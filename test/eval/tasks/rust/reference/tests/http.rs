use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use matrix::http::{serve, Request, Response};

#[test]
fn parse_reads_method_path_and_query() {
    let request = Request::parse("PUT /api/matrix/cells/1/2?value=7&&flag&value=8 HTTP/1.1\r\n").unwrap();
    assert_eq!(request.method, "PUT");
    assert_eq!(request.path, "/api/matrix/cells/1/2");
    assert_eq!(request.query, vec![("value".to_string(), "7".to_string()), ("flag".to_string(), String::new()), ("value".to_string(), "8".to_string())]);
    assert_eq!(request.param("value"), Some("7"));
    assert_eq!(request.param("flag"), Some(""));
    assert_eq!(request.param("missing"), None);
    assert_eq!(Request::parse("GET / HTTP/1.0").unwrap().query, vec![]);
}

#[test]
fn parse_rejects_malformed_request_lines() {
    for line in ["", "GET", "GET /", "GET / FTP/1.0", "GET / HTTP/1.1 extra"] {
        assert_eq!(Request::parse(line), None, "{line:?}");
    }
}

#[test]
fn responses_carry_status_reason_type_and_length() {
    let text = |status, body: &str| String::from_utf8(Response::json(status, body.to_string()).to_bytes()).unwrap();
    assert_eq!(text(200, "[1]"), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 3\r\nConnection: close\r\n\r\n[1]");
    assert!(text(204, "").starts_with("HTTP/1.1 204 No Content\r\n"));
    assert!(text(400, "").starts_with("HTTP/1.1 400 Bad Request\r\n"));
    assert!(text(500, "").starts_with("HTTP/1.1 500 Internal Server Error\r\n"));
    assert_eq!(Response::not_found(), Response::new(404, "application/json", r#"{"error":"not found"}"#.to_string()));
    assert!(String::from_utf8(Response::not_found().to_bytes()).unwrap().starts_with("HTTP/1.1 404 Not Found\r\n"));
}

fn server() -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || serve(listener, |request: &Request| Response::new(200, "text/plain", format!("{} {} {:?}", request.method, request.path, request.param("q")))));
    addr
}

fn exchange(addr: std::net::SocketAddr, request: &str) -> String {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn serve_answers_each_connection_with_the_handler() {
    let addr = server();
    let body = r#"GET /a Some("1")"#;
    let expected = format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    assert_eq!(exchange(addr, "GET /a?q=1 HTTP/1.1\r\nHost: localhost\r\nAccept: */*\r\n\r\n"), expected);
    assert_eq!(exchange(addr, "GET /a?q=1 HTTP/1.1\r\n\r\n"), expected, "a second connection");
}

#[test]
fn serve_answers_a_malformed_request_line_with_400() {
    let response = exchange(server(), "NONSENSE\r\n\r\n");
    assert!(response.starts_with("HTTP/1.1 400 Bad Request\r\n"), "{response}");
    assert!(response.ends_with(r#"{"error":"malformed request line"}"#), "{response}");
}
