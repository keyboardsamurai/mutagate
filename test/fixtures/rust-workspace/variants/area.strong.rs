use shapes::area::{is_square, rectangle, triangle};

#[test]
fn rectangle_area() {
    assert_eq!(rectangle(2, 3), 6);
}

#[test]
fn triangle_area() {
    assert_eq!(triangle(4, 3), 6);
}

#[test]
fn squares() {
    assert!(is_square(2, 2));
    assert!(!is_square(2, 3));
    assert!(!is_square(0, 0));
}
