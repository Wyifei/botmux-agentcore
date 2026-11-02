"""Append-only, per-turn event log on the session workspace.

Each turn owns ``<root>/<turnId>/events.jsonl``. Every line is one JSON
object carrying a monotonically increasing ``seq`` (starting at 1), so a
poller can resume from the last ``seq`` it has seen after any disconnect,
provider restart or container restart. ``done`` marks the terminal edge.

The provider polls about once a second for as long as a turn runs, and a
turn can run for a day. So the service keeps an in-memory index per log
(the byte offset of every event) and a poll reads only the lines after the
requested ``seq``, instead of re-reading the whole file. The index is
rebuilt from the file once per container process.
"""
from __future__ import annotations

import bisect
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


class _Index:
    """Where each event of one log starts: seqs[i] begins at offsets[i]."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        self.loaded = False
        self.seqs: list[int] = []
        self.offsets: list[int] = []
        self.end = 0  # bytes of the file covered by the index

    @property
    def last_seq(self) -> int:
        return self.seqs[-1] if self.seqs else 0

    def load(self, path: Path) -> None:
        """First use in this process: index the file once (caller holds the lock)."""
        self.loaded = True
        if not path.exists():
            return
        with path.open("rb+") as f:
            offset = 0
            for line in f:
                if not line.endswith(b"\n"):
                    # A torn final line from a crash mid-write: it was never
                    # observable as a complete event. Drop it, or the next
                    # append would be glued onto it and lost too.
                    f.truncate(offset)
                    break
                try:
                    seq = int(json.loads(line)["seq"])
                except (ValueError, KeyError, TypeError):
                    seq = None
                if seq is not None and seq > self.last_seq:
                    self.seqs.append(seq)
                    self.offsets.append(offset)
                offset += len(line)
            self.end = offset


# One index per log file, shared by every EventLog object for it: the turn's
# writer and each poll construct their own.
_indexes: dict[Path, _Index] = {}
_indexes_lock = threading.Lock()


def _index_for(path: Path) -> _Index:
    with _indexes_lock:
        index = _indexes.get(path)
        if index is None:
            index = _indexes[path] = _Index()
    with index.lock:
        if index.loaded and index.end and (not path.exists() or path.stat().st_size < index.end):
            # The file was removed or replaced behind our back: start over.
            index.reset()
        if not index.loaded:
            index.load(path)
    return index


class EventLog:
    def __init__(self, root: Path, turn_id: str):
        if not TURN_ID_RE.match(turn_id):
            raise ValueError(f"invalid turnId: {turn_id!r}")
        self.dir = root / turn_id
        self.path = self.dir / "events.jsonl"
        self.done_path = self.dir / "done"
        self._index = _index_for(self.path)

    @property
    def _seq(self) -> int:
        return self._index.last_seq

    def exists(self) -> bool:
        return self.dir.exists()

    def create(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=False)

    def append(self, event: dict[str, Any]) -> int:
        index = self._index
        with index.lock:
            seq = index.last_seq + 1
            record = {"seq": seq, "ts": time.time(), **event}
            line = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            with self.path.open("ab") as f:
                f.write(line)
                f.flush()
                os.fsync(f.fileno())
            index.seqs.append(seq)
            index.offsets.append(index.end)
            index.end += len(line)
            return seq

    def mark_done(self) -> None:
        self.done_path.write_text(str(self._seq), encoding="utf-8")

    def is_done(self) -> bool:
        return self.done_path.exists()

    def read_since(self, since_seq: int) -> list[dict[str, Any]]:
        index = self._index
        with index.lock:
            first = bisect.bisect_right(index.seqs, since_seq)
            if first == len(index.seqs):
                return []
            start, end = index.offsets[first], index.end
        events: list[dict[str, Any]] = []
        size = 0
        with self.path.open("rb") as f:
            f.seek(start)
            while f.tell() < end:
                line = f.readline()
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
