pub fn rectangle(width: u32, height: u32) -> u32 {
    width * height
}

pub fn triangle(base: u32, height: u32) -> u32 {
    base * height / 2
}

pub fn is_square(width: u32, height: u32) -> bool {
    width == height && width > 0
}
