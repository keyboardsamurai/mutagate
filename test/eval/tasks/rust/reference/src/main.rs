//! matrixd: serves the matrix on MATRIX_ADDR (default 127.0.0.1:8080), sized by MATRIX_SIZE (<rows>x<cols>, default 3x3)
//! and filled with MATRIX_FILL (default 0).

use std::env;
use std::io::Write;
use std::net::TcpListener;
use std::process::ExitCode;

use matrix::http::{self, Request, Response};
use matrix::service::Service;
use matrix::{controller, page};

fn main() -> ExitCode {
    let service = match new_service(env::var("MATRIX_SIZE").ok().as_deref(), env::var("MATRIX_FILL").ok().as_deref()) {
        Ok(service) => service,
        Err(message) => {
            eprintln!("matrixd: {message}");
            return ExitCode::FAILURE;
        }
    };
    let addr = env::var("MATRIX_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".to_string());
    let listener = match TcpListener::bind(&addr) {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("matrixd: cannot listen on {addr}: {e}");
            return ExitCode::FAILURE;
        }
    };
    if let Ok(local) = listener.local_addr() {
        println!("matrixd listening on http://{local}");
        let _ = std::io::stdout().flush();
    }
    match http::serve(listener, app(service)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("matrixd: {e}");
            ExitCode::FAILURE
        }
    }
}

/// The application: the REST API under /api/matrix and the HTML page at /; any other request is 404.
fn app(service: Service) -> impl Fn(&Request) -> Response {
    move |request| {
        if request.method == "GET" && request.path == "/" {
            return page::render(&service);
        }
        controller::handle(&service, request).unwrap_or_else(Response::not_found)
    }
}

/// The service for MATRIX_SIZE and MATRIX_FILL: every cell holds the fill value.
fn new_service(size: Option<&str>, fill: Option<&str>) -> Result<Service, String> {
    let size = size.unwrap_or("3x3");
    let parts: Vec<&str> = size.trim().split(['x', 'X']).collect();
    if parts.len() != 2 {
        return Err(format!("MATRIX_SIZE must look like <rows>x<cols>, got {size:?}"));
    }
    let rows = parts[0].trim().parse::<i32>().map_err(|e| format!("MATRIX_SIZE rows: {e}"))?;
    let cols = parts[1].trim().parse::<i32>().map_err(|e| format!("MATRIX_SIZE cols: {e}"))?;
    let value = fill.unwrap_or("0").trim().parse::<i32>().map_err(|e| format!("MATRIX_FILL: {e}"))?;
    let service = Service::new(rows, cols).map_err(|e| e.to_string())?;
    for row in 0..rows {
        for col in 0..cols {
            service.set(row, col, value).map_err(|e| e.to_string())?;
        }
    }
    Ok(service)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(app: &impl Fn(&Request) -> Response, method: &str, target: &str) -> Response {
        app(&Request::parse(&format!("{method} {target} HTTP/1.1")).unwrap())
    }

    #[test]
    fn new_service_reads_size_and_fill() {
        let service = new_service(Some(" 2X3 "), Some(" -4 ")).unwrap();
        assert_eq!((service.rows(), service.cols()), (2, 3));
        assert_eq!(service.snapshot(), vec![vec![-4; 3]; 2]);
        let service = new_service(Some("1 x 2"), None).unwrap();
        assert_eq!(service.snapshot(), vec![vec![0, 0]]);
    }

    #[test]
    fn new_service_defaults_to_a_zero_3x3() {
        assert_eq!(new_service(None, None).unwrap().snapshot(), vec![vec![0; 3]; 3]);
    }

    #[test]
    fn new_service_rejects_bad_settings() {
        assert_eq!(new_service(Some("3"), None).err().unwrap(), r#"MATRIX_SIZE must look like <rows>x<cols>, got "3""#);
        assert_eq!(new_service(Some("1x2x3"), None).err().unwrap(), r#"MATRIX_SIZE must look like <rows>x<cols>, got "1x2x3""#);
        assert_eq!(new_service(Some("ax2"), None).err().unwrap(), "MATRIX_SIZE rows: invalid digit found in string");
        assert_eq!(new_service(Some("2xb"), None).err().unwrap(), "MATRIX_SIZE cols: invalid digit found in string");
        assert_eq!(new_service(Some("2x2"), Some("big")).err().unwrap(), "MATRIX_FILL: invalid digit found in string");
        assert_eq!(new_service(Some("0x2"), None).err().unwrap(), "invalid matrix size: dimensions must be positive, got 0x2");
    }

    #[test]
    fn app_serves_the_page_the_api_and_404() {
        let app = app(new_service(Some("1x2"), Some("5")).unwrap());
        assert_eq!(call(&app, "GET", "/").content_type, "text/html; charset=utf-8");
        assert!(call(&app, "GET", "/").body.contains("<td class='positive'>5</td>"));
        assert_eq!(call(&app, "GET", "/api/matrix").body, r#"{"rows":1,"cols":2,"cells":[[5,5]]}"#);
        assert_eq!(call(&app, "POST", "/api/matrix/cells/0/1/add?delta=1").body, "6");
        assert_eq!(call(&app, "POST", "/"), Response::not_found());
        assert_eq!(call(&app, "GET", "/index.html"), Response::not_found());
    }
}
