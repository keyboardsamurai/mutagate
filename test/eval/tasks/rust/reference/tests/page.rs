use matrix::http::Response;
use matrix::page::render;
use matrix::service::Service;

#[test]
fn render_shows_each_row_and_the_sign_of_each_cell() {
    let service = Service::new(2, 2).unwrap();
    service.set(0, 1, -3).unwrap();
    service.set(1, 0, 8).unwrap();
    let html = "<!DOCTYPE html><html><head><title>Matrix</title></head><body><h1>Matrix 2x2</h1><table>\
        <tr><th>1</th><td class='zero'>0</td><td class='negative'>-3</td></tr>\
        <tr><th>2</th><td class='positive'>8</td><td class='zero'>0</td></tr>\
        </table></body></html>";
    assert_eq!(render(&service), Response::new(200, "text/html; charset=utf-8", html.to_string()));
}

#[test]
fn render_marks_the_values_next_to_zero() {
    let service = Service::new(1, 3).unwrap();
    service.set(0, 0, -1).unwrap();
    service.set(0, 2, 1).unwrap();
    let body = render(&service).body;
    assert!(body.contains("<h1>Matrix 1x3</h1>"), "{body}");
    assert!(body.contains("<tr><th>1</th><td class='negative'>-1</td><td class='zero'>0</td><td class='positive'>1</td></tr>"), "{body}");
}
