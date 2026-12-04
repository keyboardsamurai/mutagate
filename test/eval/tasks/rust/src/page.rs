//! The HTML page at /: the matrix as a table.

use crate::http::Response;
use crate::service::Service;

/// The page with the matrix as a table; the class of each cell is the sign of its value.
pub fn render(service: &Service) -> Response {
    let mut html = String::with_capacity(128 * service.rows() as usize);
    html.push_str(&format!(
        "<!DOCTYPE html><html><head><title>Matrix</title></head><body><h1>Matrix {}x{}</h1><table>",
        service.rows(),
        service.cols()
    ));
    for (i, row) in service.snapshot().iter().enumerate() {
        html.push_str(&format!("<tr><th>{}</th>", i + 1));
        for value in row {
            html.push_str(&format!("<td class='{}'>{}</td>", kind(*value), value));
        }
        html.push_str("</tr>");
    }
    html.push_str("</table></body></html>");
    Response::new(200, "text/html; charset=utf-8", html)
}

fn kind(value: i32) -> &'static str {
    if value < 0 {
        "negative"
    } else if value == 0 {
        "zero"
    } else {
        "positive"
    }
}
