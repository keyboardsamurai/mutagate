pub fn discount(count: u32) -> u32 {
    if count >= 10 {
        20
    } else {
        0
    }
}

pub fn total(price: u32, count: u32) -> u32 {
    let gross = price * count;
    gross - gross * discount(count) / 100
}

pub fn label(count: u32) -> &'static str {
    match count {
        0 => "none",
        1 => "one",
        _ => "many",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_runs() {
        total(5, 2);
    }

    #[test]
    fn label_of_zero() {
        assert_eq!(label(0), "none");
    }
}
