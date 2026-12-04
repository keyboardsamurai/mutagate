use shapes::area::{rectangle, triangle};

#[test]
fn rectangle_runs() {
    rectangle(2, 3);
}

#[test]
fn triangle_area() {
    assert_eq!(triangle(4, 3), 6);
}
