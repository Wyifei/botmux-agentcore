import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container import eventlog  # noqa: E402
from botmux_container.eventlog import EventLog  # noqa: E402


def fresh_process():
    """Forget the in-memory indexes, as a container restart would."""
    eventlog._indexes.clear()


def new_log(root, turn_id="t1"):
    log = EventLog(root, turn_id)
    log.create()
    return log


def test_poll_resumes_from_any_seq_and_survives_a_restart(tmp_path):
    log = new_log(tmp_path)
    for n in range(5):
        log.append({"type": "progress", "n": n})
    assert [e["seq"] for e in log.read_since(0)] == [1, 2, 3, 4, 5]
    assert [e["seq"] for e in EventLog(tmp_path, "t1").read_since(3)] == [4, 5]
    assert log.read_since(5) == []

    fresh_process()
    reopened = EventLog(tmp_path, "t1")
    assert [e["seq"] for e in reopened.read_since(2)] == [3, 4, 5]
    assert reopened.append({"type": "final"}) == 6


def test_writer_and_poller_objects_share_one_sequence(tmp_path):
    writer = new_log(tmp_path)
    poller = EventLog(tmp_path, "t1")
    writer.append({"type": "a"})
    poller.append({"type": "b"})
    writer.append({"type": "c"})
    assert [(e["seq"], e["type"]) for e in poller.read_since(0)] == [(1, "a"), (2, "b"), (3, "c")]


def test_torn_final_line_is_dropped_so_the_next_event_is_not_lost(tmp_path):
    log = new_log(tmp_path)
    log.append({"type": "a"})
    with log.path.open("ab") as f:
        f.write(b'{"seq":2,"type":"tor')  # crash mid-write
    fresh_process()
    reopened = EventLog(tmp_path, "t1")
    assert reopened.append({"type": "b"}) == 2
    assert [e["type"] for e in reopened.read_since(0)] == ["a", "b"]


def test_batches_are_bounded(tmp_path):
    log = new_log(tmp_path)
    for n in range(eventlog.MAX_POLL_EVENTS + 50):
        log.append({"type": "progress", "n": n})
    first = log.read_since(0)
    assert len(first) == eventlog.MAX_POLL_EVENTS
    assert len(log.read_since(first[-1]["seq"])) == 50


def test_poll_cost_does_not_grow_with_the_log(tmp_path):
    # A day-long turn: ~30k events, ~40 MB. A poll for the newest events must
    # not re-read the whole file.
    log = new_log(tmp_path)
    blob = "x" * 1300
    with log.path.open("ab") as f:
        for seq in range(1, 30_001):
            f.write(f'{{"seq":{seq},"ts":0,"type":"tool_result","text":"{blob}"}}\n'.encode())
    fresh_process()
    log = EventLog(tmp_path, "t1")  # one full scan per container process
    log.append({"type": "final"})

    started = time.perf_counter()
    for _ in range(50):
        tail = log.read_since(29_999)
    per_poll = (time.perf_counter() - started) / 50
    assert [e["seq"] for e in tail] == [30_000, 30_001]
    assert per_poll < 0.005, f"{per_poll * 1000:.1f} ms per poll"
