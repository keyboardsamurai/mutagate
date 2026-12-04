use calc::calc::{average, clamp, is_even};

#[test]
fn clamp_inside_and_outside() {
    assert_eq!(clamp(5, 0, 10), 5);
    assert_eq!(clamp(-1, 0, 10), 0);
    assert_eq!(clamp(11, 0, 10), 10);
    assert_eq!(clamp(0, 0, 10), 0);
    assert_eq!(clamp(10, 0, 10), 10);
}

#[test]
fn averages() {
    assert_eq!(average(&[]), None);
    assert_eq!(average(&[4]), Some(4));
    assert_eq!(average(&[2, 4, 9]), Some(5));
}

#[test]
fn evens() {
    assert!(is_even(4));
    assert!(!is_even(3));
    assert!(is_even(0));
}
