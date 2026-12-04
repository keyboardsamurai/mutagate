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
    fn discount_at_the_edges() {
        assert_eq!(discount(9), 0);
        assert_eq!(discount(10), 20);
        assert_eq!(discount(11), 20);
    }

    #[test]
    fn total_with_and_without_discount() {
        assert_eq!(total(5, 2), 10);
        assert_eq!(total(3, 3), 9);
        assert_eq!(total(10, 10), 80);
        assert_eq!(total(7, 20), 112);
    }

    #[test]
    fn labels() {
        assert_eq!(label(0), "none");
        assert_eq!(label(1), "one");
        assert_eq!(label(2), "many");
    }
}
