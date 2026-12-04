import pytest


@pytest.fixture
def counts():
    return {'below': 9, 'at': 10, 'above': 11}
