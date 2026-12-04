use matrix::service::{Error, Service, MAX_SIZE};

#[test]
fn new_accepts_one_to_max_size() {
    for (rows, cols) in [(1, 1), (MAX_SIZE, 1), (1, MAX_SIZE), (3, 4)] {
        let service = Service::new(rows, cols).unwrap();
        assert_eq!((service.rows(), service.cols()), (rows, cols));
        assert_eq!(service.get(rows - 1, cols - 1), Ok(0));
    }
}

#[test]
fn new_rejects_sizes_outside_one_to_max_size() {
    for (rows, cols) in [(0, 1), (1, 0), (-1, 1), (1, -1)] {
        assert_eq!(Service::new(rows, cols).err(), Some(Error::InvalidSize(format!("dimensions must be positive, got {rows}x{cols}"))));
    }
    for (rows, cols) in [(MAX_SIZE + 1, 1), (1, MAX_SIZE + 1)] {
        assert_eq!(Service::new(rows, cols).err(), Some(Error::InvalidSize(format!("dimensions must not exceed 1000, got {rows}x{cols}"))));
    }
}

#[test]
fn cells_are_stored_row_by_row() {
    let service = Service::new(2, 3).unwrap();
    for row in 0..2 {
        for col in 0..3 {
            service.set(row, col, row * 10 + col).unwrap();
        }
    }
    assert_eq!(service.snapshot(), vec![vec![0, 1, 2], vec![10, 11, 12]]);
    assert_eq!(service.get(1, 2), Ok(12));
    assert_eq!(service.get(0, 2), Ok(2));
}

#[test]
fn cells_outside_the_matrix_are_rejected() {
    let service = Service::new(2, 3).unwrap();
    for (row, col) in [(-1, 0), (0, -1), (2, 0), (0, 3), (2, 3)] {
        let error = Error::OutOfBounds(format!("cell ({row}, {col}) is outside a 2x3 matrix"));
        assert_eq!(service.get(row, col), Err(error.clone()));
        assert_eq!(service.set(row, col, 1), Err(error.clone()));
        assert_eq!(service.add(row, col, 1), Err(error));
    }
    assert_eq!(service.snapshot(), vec![vec![0; 3]; 2]);
}

#[test]
fn add_returns_the_new_value() {
    let service = Service::new(1, 2).unwrap();
    assert_eq!(service.add(0, 1, 5), Ok(5));
    assert_eq!(service.add(0, 1, -7), Ok(-2));
    assert_eq!(service.get(0, 1), Ok(-2));
    assert_eq!(service.get(0, 0), Ok(0));
}

#[test]
fn add_rejects_overflow_and_keeps_the_cell() {
    let service = Service::new(1, 1).unwrap();
    service.set(0, 0, i32::MAX - 1).unwrap();
    assert_eq!(service.add(0, 0, 1), Ok(i32::MAX));
    assert_eq!(service.add(0, 0, 1), Err(Error::Overflow(format!("{} + 1", i32::MAX))));
    assert_eq!(service.get(0, 0), Ok(i32::MAX));
    service.set(0, 0, i32::MIN + 1).unwrap();
    assert_eq!(service.add(0, 0, -1), Ok(i32::MIN));
    assert_eq!(service.add(0, 0, -1), Err(Error::Overflow(format!("{} + -1", i32::MIN))));
    assert_eq!(service.get(0, 0), Ok(i32::MIN));
}

#[test]
fn clear_sets_every_cell_to_zero() {
    let service = Service::new(2, 2).unwrap();
    service.set(0, 0, 4).unwrap();
    service.set(1, 1, -4).unwrap();
    service.clear();
    assert_eq!(service.snapshot(), vec![vec![0, 0], vec![0, 0]]);
}

#[test]
fn snapshot_is_a_copy() {
    let service = Service::new(1, 1).unwrap();
    let before = service.snapshot();
    service.set(0, 0, 9).unwrap();
    assert_eq!(before, vec![vec![0]]);
    assert_eq!(service.snapshot(), vec![vec![9]]);
}

#[test]
fn errors_name_their_kind() {
    assert_eq!(Error::InvalidSize("x".into()).to_string(), "invalid matrix size: x");
    assert_eq!(Error::OutOfBounds("x".into()).to_string(), "cell out of bounds: x");
    assert_eq!(Error::Overflow("x".into()).to_string(), "integer overflow: x");
}

#[test]
fn concurrent_adds_are_not_lost() {
    let service = std::sync::Arc::new(Service::new(1, 1).unwrap());
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let service = service.clone();
            std::thread::spawn(move || {
                for _ in 0..1000 {
                    service.add(0, 0, 1).unwrap();
                }
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(service.get(0, 0), Ok(4000));
}
