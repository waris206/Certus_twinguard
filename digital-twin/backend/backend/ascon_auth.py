"""Sealed readings from the sensor board: Ascon-AEAD128 (NIST SP 800-232), verified here in the twin.

The board (firmware/esp32_ascon_sensors) encrypts each reading line itself, so the USB link and the
bridge host only forward ciphertext they cannot read or change. A line on MQTT home/sensor/ascon:

    ASCON1 <board> <boot> <ctr> <hex(ciphertext || 16-byte tag)>

  nonce            board (8 ASCII characters) || boot (4 bytes, big-endian) || ctr (4 bytes, big-endian)
  associated data  "ASCON1 <board> <boot> <ctr>", exactly as sent
  accepted when    the board is the expected one, the tag verifies under SENSOR_ASCON_KEY, and
                   (boot, ctr) is above the last accepted pair (replay). boot rises at every power-up of
                   the board and ctr from 0 after it, so a nonce never repeats.

The last accepted pair is kept in SENSOR_ASCON_STATE (a file), so a restarted twin still refuses a
replayed line; a recreated container starts empty and accepts from the board's next line on.
"""
from __future__ import annotations

import json
import os
from collections import Counter

from backend.ascon import ascon_decrypt

FRAME = "ASCON1"


class AsconVerifier:
    def __init__(self, key: bytes, board: str = "esp32-01", state_path: str | None = None):
        if len(key) != 16:
            raise ValueError("SENSOR_ASCON_KEY must be 16 bytes (32 hex characters)")
        if len(board.encode()) != 8:
            raise ValueError("the board id must be exactly 8 characters")
        self.key, self.board, self.state_path = key, board, state_path
        self.last: tuple[int, int] = (-1, -1)
        self.stats: Counter = Counter()
        if state_path and os.path.exists(state_path):
            try:
                self.last = tuple(json.load(open(state_path))["last"])
            except (OSError, ValueError, KeyError):
                pass

    @classmethod
    def from_env(cls) -> "AsconVerifier | None":
        raw = (os.environ.get("SENSOR_ASCON_KEY") or "").strip()
        if not raw:
            return None
        return cls(bytes.fromhex(raw), os.environ.get("SENSOR_BOARD_ID") or "esp32-01",
                   os.environ.get("SENSOR_ASCON_STATE") or "/tmp/ascon_last.json")

    def open(self, line: str) -> str | None:
        """The plaintext reading line, or None (counted in stats by reason) when it must not be used."""
        parts = line.strip().split()
        if len(parts) != 5 or parts[0] != FRAME:
            self.stats["malformed"] += 1
            return None
        _, board, boot_hex, ctr_hex, sealed = parts
        if board != self.board:
            self.stats["unknown_board"] += 1
            return None
        try:
            boot, ctr, sealed_bytes = int(boot_hex, 16), int(ctr_hex, 16), bytes.fromhex(sealed)
        except ValueError:
            self.stats["malformed"] += 1
            return None
        if (boot, ctr) <= self.last:
            self.stats["replayed"] += 1
            return None
        nonce = board.encode() + boot.to_bytes(4, "big") + ctr.to_bytes(4, "big")
        plaintext = ascon_decrypt(self.key, nonce, " ".join(parts[:4]).encode(), sealed_bytes, "Ascon-AEAD128")
        if plaintext is None:
            self.stats["bad_tag"] += 1
            return None
        self.last = (boot, ctr)
        self.stats["accepted"] += 1
        if self.state_path:
            try:
                json.dump({"last": self.last}, open(self.state_path, "w"))
            except OSError:
                pass
        return plaintext.decode(errors="replace")


VERIFIER = AsconVerifier.from_env()
