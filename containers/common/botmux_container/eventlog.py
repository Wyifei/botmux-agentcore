"""Append-only, per-turn event log on the session workspace.

Each turn owns ``<root>/<turnId>/events.jsonl``. Every line is one JSON
object carrying a monotonically increasing ``seq`` (starting at 1), so a
poller can resume from the last ``seq`` it has seen after any disconnect,
provider restart or container restart. ``done`` marks the terminal edge.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

TURN_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
MAX_POLL_EVENTS = 200
MAX_POLL_BYTES = 1024 * 1024


class EventLog:
    def __init__(self, root: Path, turn_id: str):
        if not TURN_ID_RE.match(turn_id):
            raise ValueError(f"invalid turnId: {turn_id!r}")
        self.dir = root / turn_id
        self.path = self.dir / "events.jsonl"
        self.done_path = self.dir / "done"
        self._lock = threading.Lock()
        self._seq = self._count_existing()

    def _count_existing(self) -> int:
        if not self.path.exists():
            return 0
        last = 0
        with self.path.open("rb") as f:
            for line in f:
                try:
                    last = int(json.loads(line)["seq"])
                except (ValueError, KeyError):
                    # A torn final line from a crash mid-write; it was never
                    # observable as a complete event, so it is skipped.
                    continue
        return last

    def exists(self) -> bool:
        return self.dir.exists()

    def create(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=False)

    def append(self, event: dict[str, Any]) -> int:
        with self._lock:
            self._seq += 1
            record = {"seq": self._seq, "ts": time.time(), **event}
            line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
            with self.path.open("a", encoding="utf-8") as f:
                f.write(line)
                f.flush()
                os.fsync(f.fileno())
            return self._seq

    def mark_done(self) -> None:
        self.done_path.write_text(str(self._seq), encoding="utf-8")

    def is_done(self) -> bool:
        return self.done_path.exists()

    def read_since(self, since_seq: int) -> list[dict[str, Any]]:
        if not self.path.exists():
            return []
        events: list[dict[str, Any]] = []
        size = 0
        with self.path.open("rb") as f:
            for line in f:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if record.get("seq", 0) <= since_seq:
                    continue
                size += len(line)
                if events and (len(events) >= MAX_POLL_EVENTS or size > MAX_POLL_BYTES):
                    break
                events.append(record)
        return events
