"""Operation-scoped addresses (backend/api/op_scope.py): each address serves one class of operation."""
from backend.api.op_scope import check_device, check_request, parse

S = parse("172.28.0.21=lock,172.28.0.22=alarm,172.28.0.23=light,172.28.0.24=read,bad=nothing")


def test_parse_keeps_known_classes_only():
    assert S == {"172.28.0.21": "lock", "172.28.0.22": "alarm", "172.28.0.23": "light", "172.28.0.24": "read"}


def test_an_unlisted_address_is_not_restricted():
    assert check_request("172.28.0.10", "POST", "/api/sensor", S) is None
    assert check_device("172.28.0.10", "lock", S) is None
    assert check_request(None, "GET", "/api/sensors", S) is None


def test_a_command_address_takes_only_its_own_device():
    assert check_request("172.28.0.21", "POST", "/api/command", S) is None
    assert check_device("172.28.0.21", "lock", S) is None
    assert check_device("172.28.0.21", "light", S)[0] == 403
    assert check_device("172.28.0.23", "lock", S)[0] == 403


def test_a_command_address_serves_no_reads_and_no_ingest():
    assert check_request("172.28.0.21", "GET", "/api/sensors", S)[0] == 403
    assert check_request("172.28.0.22", "POST", "/api/sensor", S)[0] == 403


def test_the_read_address_serves_no_commands():
    for path in ("/", "/api/sensors", "/api/devices"):
        assert check_request("172.28.0.24", "GET", path, S) is None
    assert check_request("172.28.0.24", "POST", "/api/command", S)[0] == 403
    assert check_request("172.28.0.24", "POST", "/api/sensor", S)[0] == 403
