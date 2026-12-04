from pricing import discount

def test_discount(counts):
    assert discount(counts['below']) == 0
    assert discount(counts['at']) == 20
    assert discount(counts['above']) == 20
