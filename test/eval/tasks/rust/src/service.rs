//! The matrix service: a fixed-size matrix of i32 cells that callers read and change at the same time.

use std::fmt;
use std::sync::atomic::{AtomicI32, Ordering};

/// The largest number of rows or columns.
pub const MAX_SIZE: i32 = 1000;

/// Why a matrix operation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// Rows or columns outside 1 to MAX_SIZE.
    InvalidSize(String),
    /// A cell outside the matrix.
    OutOfBounds(String),
    /// A result that does not fit in an i32.
    Overflow(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidSize(message) => write!(f, "invalid matrix size: {message}"),
            Error::OutOfBounds(message) => write!(f, "cell out of bounds: {message}"),
            Error::Overflow(message) => write!(f, "integer overflow: {message}"),
        }
    }
}

impl std::error::Error for Error {}

/// A matrix of integers with atomic cells, stored row by row.
pub struct Service {
    rows: i32,
    cols: i32,
    cells: Vec<AtomicI32>,
}

impl Service {
    /// A matrix of rows x cols cells, all 0; rows and cols must be from 1 to MAX_SIZE.
    pub fn new(rows: i32, cols: i32) -> Result<Service, Error> {
        if rows < 1 || cols < 1 {
            return Err(Error::InvalidSize(format!("dimensions must be positive, got {rows}x{cols}")));
        }
        if rows > MAX_SIZE || cols > MAX_SIZE {
            return Err(Error::InvalidSize(format!("dimensions must not exceed {MAX_SIZE}, got {rows}x{cols}")));
        }
        let cells = (0..rows * cols).map(|_| AtomicI32::new(0)).collect();
        Ok(Service { rows, cols, cells })
    }

    pub fn rows(&self) -> i32 {
        self.rows
    }

    pub fn cols(&self) -> i32 {
        self.cols
    }

    pub fn get(&self, row: i32, col: i32) -> Result<i32, Error> {
        Ok(self.cell(row, col)?.load(Ordering::SeqCst))
    }

    pub fn set(&self, row: i32, col: i32, value: i32) -> Result<(), Error> {
        self.cell(row, col)?.store(value, Ordering::SeqCst);
        Ok(())
    }

    /// Adds delta to a cell and returns the new value. A result outside i32 is an error, not a wrap.
    pub fn add(&self, row: i32, col: i32, delta: i32) -> Result<i32, Error> {
        let cell = self.cell(row, col)?;
        loop {
            let current = cell.load(Ordering::SeqCst);
            let next = i64::from(current) + i64::from(delta);
            if next > i64::from(i32::MAX) || next < i64::from(i32::MIN) {
                return Err(Error::Overflow(format!("{current} + {delta}")));
            }
            if cell.compare_exchange(current, next as i32, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
                return Ok(next as i32);
            }
        }
    }

    /// Sets every cell to 0.
    pub fn clear(&self) {
        for cell in &self.cells {
            cell.store(0, Ordering::SeqCst);
        }
    }

    /// A copy of all cells, row by row.
    pub fn snapshot(&self) -> Vec<Vec<i32>> {
        let grid: Vec<Vec<i32>> = (0..self.rows)
            .map(|row| (0..self.cols).map(|col| self.get(row, col).unwrap_or_default()).collect())
            .collect();
        grid.iter().map(|row| row.to_vec()).collect()
    }

    fn cell(&self, row: i32, col: i32) -> Result<&AtomicI32, Error> {
        if row < 0 || row >= self.rows || col < 0 || col >= self.cols {
            return Err(Error::OutOfBounds(format!("cell ({row}, {col}) is outside a {}x{} matrix", self.rows, self.cols)));
        }
        let index = (row * self.cols + col) as usize;
        if index >= self.cells.len() {
            return Err(Error::OutOfBounds(format!("cell index {index} is out of range")));
        }
        Ok(&self.cells[index])
    }
}
