use matrix::controller::handle;
use matrix::http::{Request, Response};
use matrix::service::Service;

fn call(service: &Service, method: &str, target: &str) -> Option<Response> {
    handle(service, &Request::parse(&format!("{method} {target} HTTP/1.1")).unwrap())
}

fn json(status: u16, body: &str) -> Option<Response> {
    Some(Response::json(status, body.to_string()))
}

#[test]
fn get_shows_the_matrix() {
    let service = Service::new(2, 3).unwrap();
    service.set(1, 2, -5).unwrap();
    service.set(0, 1, 7).unwrap();
    assert_eq!(call(&service, "GET", "/api/matrix"), json(200, r#"{"rows":2,"cols":3,"cells":[[0,7,0],[0,0,-5]]}"#));
    assert_eq!(call(&service, "GET", "/api/matrix/"), json(200, r#"{"rows":2,"cols":3,"cells":[[0,7,0],[0,0,-5]]}"#));
}

#[test]
fn delete_clears_the_matrix() {
    let service = Service::new(1, 2).unwrap();
    service.set(0, 1, 3).unwrap();
    assert_eq!(call(&service, "DELETE", "/api/matrix"), Some(Response::new(204, "application/json", String::new())));
    assert_eq!(service.snapshot(), vec![vec![0, 0]]);
}

#[test]
fn cells_can_be_read_set_and_added_to() {
    let service = Service::new(2, 2).unwrap();
    assert_eq!(call(&service, "PUT", "/api/matrix/cells/1/0?value=-12"), json(200, "-12"));
    assert_eq!(call(&service, "GET", "/api/matrix/cells/1/0"), json(200, "-12"));
    assert_eq!(call(&service, "POST", "/api/matrix/cells/1/0/add?delta=5"), json(200, "-7"));
    assert_eq!(call(&service, "POST", "/api/matrix/cells/0/1/add?other=1&delta=2"), json(200, "2"));
    assert_eq!(service.snapshot(), vec![vec![0, 2], vec![-7, 0]]);
}

#[test]
fn bad_input_is_a_400_with_a_json_message() {
    let service = Service::new(2, 2).unwrap();
    assert_eq!(call(&service, "GET", "/api/matrix/cells/x/0"), json(400, r#"{"error":"invalid row \"x\""}"#));
    assert_eq!(call(&service, "GET", "/api/matrix/cells/0/y"), json(400, r#"{"error":"invalid col \"y\""}"#));
    assert_eq!(call(&service, "GET", "/api/matrix/cells/x/y"), json(400, r#"{"error":"invalid row \"x\""}"#));
    assert_eq!(call(&service, "PUT", "/api/matrix/cells/0/0"), json(400, r#"{"error":"invalid value \"\""}"#));
    assert_eq!(call(&service, "PUT", "/api/matrix/cells/0/0?value=a\\b"), json(400, r#"{"error":"invalid value \"a\\\\b\""}"#));
    assert_eq!(call(&service, "PUT", "/api/matrix/cells/x/0?value=1"), json(400, r#"{"error":"invalid row \"x\""}"#));
    assert_eq!(call(&service, "POST", "/api/matrix/cells/0/0/add?delta=2147483648"), json(400, r#"{"error":"invalid delta \"2147483648\""}"#));
    assert_eq!(call(&service, "POST", "/api/matrix/cells/x/0/add?delta=1"), json(400, r#"{"error":"invalid row \"x\""}"#));
    assert_eq!(service.snapshot(), vec![vec![0, 0], vec![0, 0]]);
}

#[test]
fn service_errors_are_a_400() {
    let service = Service::new(2, 2).unwrap();
    let outside = json(400, r#"{"error":"cell out of bounds: cell (2, 0) is outside a 2x2 matrix"}"#);
    assert_eq!(call(&service, "GET", "/api/matrix/cells/2/0"), outside);
    assert_eq!(call(&service, "PUT", "/api/matrix/cells/2/0?value=1"), outside);
    assert_eq!(call(&service, "POST", "/api/matrix/cells/2/0/add?delta=1"), outside);
    service.set(0, 0, i32::MAX).unwrap();
    assert_eq!(call(&service, "POST", "/api/matrix/cells/0/0/add?delta=1"), json(400, r#"{"error":"integer overflow: 2147483647 + 1"}"#));
}

#[test]
fn other_requests_match_no_route() {
    let service = Service::new(1, 1).unwrap();
    for (method, target) in [("GET", "/"), ("GET", "/api/matrixx"), ("POST", "/api/matrix"), ("PUT", "/api/matrix"), ("GET", "/api/matrix/cells/0"),
        ("DELETE", "/api/matrix/cells/0/0"), ("GET", "/api/matrix/cells/0/0/add"), ("POST", "/api/matrix/cells/0/0/sub?delta=1"), ("GET", "/api/matrix/rows/0/0")]
    {
        assert_eq!(call(&service, method, target), None, "{method} {target}");
    }
}
