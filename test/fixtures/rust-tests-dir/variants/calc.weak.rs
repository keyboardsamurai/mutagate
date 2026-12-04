use calc::calc::{average, clamp};

#[test]
fn clamp_runs() {
    clamp(5, 0, 10);
}

#[test]
fn average_of_nothing() {
    assert_eq!(average(&[]), None);
}
