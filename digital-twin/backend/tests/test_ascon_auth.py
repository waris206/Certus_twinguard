"""Sealed readings (backend/ascon_auth.py): frames built exactly as the firmware builds them."""
from backend.ascon import ascon_encrypt
from backend.ascon_auth import AsconVerifier
from backend.sensor_line import parse_line

KEY = bytes(range(16))
LINE = "LED:1 Light:3514 Door:1 Flame:0 Gas:1 PIR:1 T:20.0C H:64%"


def seal(boot, ctr, text=LINE, board="esp32-01", key=KEY):
    header = f"ASCON1 {board} {boot:08x} {ctr:08x}"
    nonce = board.encode() + boot.to_bytes(4, "big") + ctr.to_bytes(4, "big")
    return f"{header} {ascon_encrypt(key, nonce, header.encode(), text.encode(), 'Ascon-AEAD128').hex()}"


def test_a_sealed_line_opens_to_the_reading_line():
    v = AsconVerifier(KEY)
    assert v.open(seal(1, 0)) == LINE
    assert parse_line(v.open(seal(1, 1)))["motion"] == 1


def test_changed_ciphertext_tag_or_header_is_refused():
    v = AsconVerifier(KEY)
    good = seal(1, 0)
    head, sealed = good.rsplit(" ", 1)
    for i in (0, len(sealed) - 1):                          # first ciphertext byte, last tag byte
        flipped = sealed[:i] + ("0" if sealed[i] != "0" else "1") + sealed[i + 1:]
        assert v.open(f"{head} {flipped}") is None
    assert v.open(good.replace(" 00000000 ", " 00000005 ", 1)) is None   # counter moved: nonce and AD differ
    assert v.stats["bad_tag"] == 3


def test_replay_and_going_back_are_refused():
    v = AsconVerifier(KEY)
    assert v.open(seal(2, 5)) is not None
    assert v.open(seal(2, 5)) is None                       # the same line again
    assert v.open(seal(2, 4)) is None                       # an older one
    assert v.open(seal(1, 900)) is None                     # from an earlier boot
    assert v.open(seal(3, 0)) is not None                   # the next boot starts again at 0
    assert v.stats["replayed"] == 3


def test_another_board_another_key_or_garbage_is_refused():
    v = AsconVerifier(KEY)
    assert v.open(seal(1, 0, board="esp32-99")) is None
    assert v.open(seal(1, 1, key=bytes(16))) is None
    assert v.open("LED:1 Light:3514 Door:1 Flame:0 Gas:1 PIR:1 T:20.0C H:64%") is None
    assert v.open("ASCON1 esp32-01 zz 00 00") is None
    assert v.stats["accepted"] == 0


def test_the_last_counter_survives_a_twin_restart(tmp_path):
    state = str(tmp_path / "last.json")
    assert AsconVerifier(KEY, state_path=state).open(seal(4, 7)) is not None
    restarted = AsconVerifier(KEY, state_path=state)
    assert restarted.open(seal(4, 7)) is None
    assert restarted.open(seal(4, 8)) is not None
