import asyncio
import base64
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container import Service  # noqa: E402


class FakeDriver:
    agent_kind = "fake"

    def __init__(self, script=None, block=None):
        self.script = script or [{"type": "thread", "threadId": "t-1"},
                                 {"type": "progress", "text": "working"},
                                 {"type": "final", "content": "done"}]
        self.block = block
        self.requests = []

    def cli_version(self):
        return "0"

    async def run(self, req, emit):
        self.requests.append(req)
        for event in self.script:
            if self.block is not None and event.get("type") == "final":
                await self.block.wait()
            if event.get("type") == "raise":
                raise RuntimeError("boom")
            emit(event)


def run(coro):
    return asyncio.run(coro)


async def drain(svc, turn_id):
    seen, since = [], 0
    for _ in range(100):
        r = await svc.handle({"op": "poll", "turnId": turn_id, "sinceSeq": since})
        assert r["ok"], r
        seen += r["events"]
        if r["events"]:
            since = r["events"][-1]["seq"]
        if r["done"]:
            return seen
        await asyncio.sleep(0.01)
    raise AssertionError("turn never finished")


def test_hello_creates_then_matches_marker(tmp_path):
    async def main():
        svc = Service(tmp_path, FakeDriver())
        first = await svc.handle({"op": "hello", "botmuxSessionId": "s1", "expectExisting": False})
        again = await svc.handle({"op": "hello", "botmuxSessionId": "s1", "expectExisting": True})
        other = await svc.handle({"op": "hello", "botmuxSessionId": "s2", "expectExisting": True})
        return first, again, other

    first, again, other = run(main())
    assert first["workspace"] == "created"
    assert again["workspace"] == "matched"
    assert other["workspace"] == "lost"


def test_resume_on_empty_volume_is_lost_and_writes_nothing(tmp_path):
    svc = Service(tmp_path, FakeDriver())
    r = run(svc.handle({"op": "hello", "botmuxSessionId": "s1", "expectExisting": True}))
    assert r["workspace"] == "lost"
    assert not (tmp_path / ".botmux" / "session.json").exists()


def test_turn_events_are_ordered_and_terminal(tmp_path):
    async def main():
        svc = Service(tmp_path, FakeDriver())
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        r = await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        assert r["accepted"] and not r["duplicate"]
        events = await drain(svc, "turn-1")
        status = await svc.handle({"op": "status"})
        return events, status

    events, status = run(main())
    assert [e["type"] for e in events] == ["thread", "progress", "final"]
    assert [e["seq"] for e in events] == [1, 2, 3]
    assert status["lastThreadId"] == "t-1" and status["activeTurnId"] is None


def test_start_turn_requires_hello_and_is_idempotent(tmp_path):
    async def main():
        svc = Service(tmp_path, FakeDriver())
        before = await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        first = await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await drain(svc, "turn-1")
        dup = await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        return before, first, dup

    before, first, dup = run(main())
    assert before["error"]["code"] == "workspace_not_initialized"
    assert first["accepted"] and not first["duplicate"]
    assert dup["accepted"] and dup["duplicate"]


def test_second_turn_while_busy_is_rejected_and_cancel_fails_the_turn(tmp_path):
    async def main():
        gate = asyncio.Event()
        svc = Service(tmp_path, FakeDriver(block=gate))
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await asyncio.sleep(0.01)
        busy = await svc.handle({"op": "start_turn", "turnId": "turn-2", "prompt": "again"})
        cancelled = await svc.handle({"op": "cancel_turn", "turnId": "turn-1"})
        events = await drain(svc, "turn-1")
        return busy, cancelled, events

    busy, cancelled, events = run(main())
    assert busy["error"]["code"] == "busy"
    assert cancelled["cancelled"] is True
    assert events[-1]["type"] == "failure" and events[-1]["status"] == "cancelled"


def test_driver_exception_becomes_failure(tmp_path):
    async def main():
        svc = Service(tmp_path, FakeDriver(script=[{"type": "raise"}]))
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        return await drain(svc, "turn-1")

    events = run(main())
    assert events[-1]["type"] == "failure" and events[-1]["code"] == "driver_error"
    # Shown in chat: the exception text ("boom") stays in the runtime log.
    assert "boom" not in events[-1]["message"] and "RuntimeError" in events[-1]["message"]


def test_turn_orphaned_by_restart_is_reported_ambiguous(tmp_path):
    async def main():
        gate = asyncio.Event()
        old = Service(tmp_path, FakeDriver(block=gate))
        await old.handle({"op": "hello", "botmuxSessionId": "s1"})
        await old.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await asyncio.sleep(0.01)
        # A new process on the same volume (instance replaced mid-turn).
        new = Service(tmp_path, FakeDriver())
        events = await drain(new, "turn-1")
        return old.boot_id, new.boot_id, events

    old_boot, new_boot, events = run(main())
    assert old_boot != new_boot
    assert [e["type"] for e in events] == ["thread", "progress", "failure"]
    assert events[-1]["code"] == "instance_restarted" and events[-1]["status"] == "ambiguous"


def test_attachments_are_materialized_with_safe_names(tmp_path):
    async def main():
        driver = FakeDriver()
        svc = Service(tmp_path, driver)
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        ok = await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi",
                               "attachments": [{"name": "a.txt", "dataBase64": base64.b64encode(b"x").decode()}]})
        bad = await svc.handle({"op": "start_turn", "turnId": "turn-2", "prompt": "hi",
                                "attachments": [{"name": "../evil", "dataBase64": ""}]})
        await drain(svc, "turn-1")
        return driver, ok, bad

    driver, ok, bad = run(main())
    assert ok["accepted"]
    assert driver.requests[0].attachments[0].read_bytes() == b"x"
    assert bad["error"]["code"] == "bad_request"


def test_unknown_op_and_bad_payload(tmp_path):
    svc = Service(tmp_path, FakeDriver())
    assert run(svc.handle({"op": "nope"}))["error"]["code"] == "unsupported_op"
    assert run(svc.handle("x"))["error"]["code"] == "bad_request"
    assert run(svc.handle({"op": "poll", "turnId": "missing", "sinceSeq": 0}))["error"]["code"] == "unknown_turn"


def test_hello_clones_only_into_this_sessions_volume(tmp_path):
    calls = []

    async def fetch(provider):
        calls.append(provider)
        raise RuntimeError("stop before git")

    async def main():
        svc = Service(tmp_path, FakeDriver())
        lost = await svc.handle({"op": "hello", "botmuxSessionId": "s1", "expectExisting": True,
                                 "repository": {"url": "acme/app"}}, None, fetch)
        created = await svc.handle({"op": "hello", "botmuxSessionId": "s1",
                                    "repository": {"url": "acme/app"}}, None, fetch)
        return lost, created

    lost, created = run(main())
    assert lost["workspace"] == "lost" and "repository" not in lost
    assert created["workspace"] == "created" and created["repository"]["status"] == "failed"
    assert calls == ["botmux-github-readonly"]


def test_git_credential_uses_the_latest_invocation_token_and_the_read_only_provider(tmp_path, monkeypatch):
    monkeypatch.delenv("BOTMUX_GIT_CLONE_PROVIDER", raising=False)
    svc = Service(tmp_path, FakeDriver())

    async def scenario():
        early = await svc._git_credential({"protocol": "https", "host": "github.com"})
        asked = []

        async def fetch(provider):
            asked.append(provider)
            return "ro-token"

        await svc.handle({"op": "status"}, "rs", fetch)
        other = await svc._git_credential({"protocol": "https", "host": "gitlab.com"})
        ok = await svc._git_credential({"protocol": "https", "host": "github.com"})
        return early, other, ok, asked

    early, other, ok, asked = run(scenario())
    assert early["code"] == "no_token"
    assert other["code"] == "unsupported_host"
    assert ok == {"outcome": "completed", "username": "x-access-token", "password": "ro-token"}
    assert asked == ["botmux-github-readonly"]


class SteerableDriver(FakeDriver):
    """A driver that, like ClaudeDriver, accepts type-ahead and a clean interrupt."""

    def __init__(self):
        super().__init__()
        self.gate = asyncio.Event()
        self.injected = []
        self.interrupted = False

    async def run(self, req, emit):
        await self.gate.wait()
        if self.interrupted:
            emit({"type": "failure", "code": "interrupted", "message": "x", "status": "cancelled", "retryable": False})
        else:
            emit({"type": "final", "content": " + ".join(["hi", *self.injected])})

    async def inject(self, turn_id, text):
        self.injected.append(text)
        return True

    async def interrupt(self, turn_id):
        self.interrupted = True
        self.gate.set()
        return True


def test_inject_input_reaches_the_running_turn_and_shows_on_the_card(tmp_path):
    async def main():
        driver = SteerableDriver()
        svc = Service(tmp_path, driver)
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        idle = await svc.handle({"op": "inject_input", "turnId": "turn-1", "text": "x"})
        await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await asyncio.sleep(0.01)
        ok = await svc.handle({"op": "inject_input", "turnId": "turn-1", "text": "also X"})
        empty = await svc.handle({"op": "inject_input", "turnId": "turn-1", "text": "  "})
        driver.gate.set()
        return idle, ok, empty, await drain(svc, "turn-1")

    idle, ok, empty, events = run(main())
    assert idle["error"]["code"] == "not_accepting_input"
    assert ok["injected"] is True and empty["error"]["code"] == "bad_request"
    assert {"type": "progress", "text": "↳ 用户插话：also X"} in [{k: e[k] for k in ("type", "text")} for e in events if e["type"] == "progress"]
    assert events[-1]["content"] == "hi + also X"


def test_interrupt_and_cancel_stop_the_turn_cleanly(tmp_path):
    async def main():
        driver = SteerableDriver()
        svc = Service(tmp_path, driver)
        await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
        await svc.handle({"op": "start_turn", "turnId": "turn-1", "prompt": "hi"})
        await asyncio.sleep(0.01)
        r = await svc.handle({"op": "cancel_turn", "turnId": "turn-1"})
        return r, await drain(svc, "turn-1")

    r, events = run(main())
    assert r["cancelled"] is True
    # The driver's own cancelled failure, not a task cancellation.
    assert events[-1]["code"] == "interrupted" and events[-1]["status"] == "cancelled"


def test_errors_reaching_the_caller_carry_no_exception_text(tmp_path, caplog):
    class Leaky(FakeDriver):
        def cli_version(self):
            raise RuntimeError("detail arn:aws:iam::123:role/x /internal/path")

    async def main():
        svc = Service(tmp_path, Leaky())
        return await svc.handle({"op": "hello", "botmuxSessionId": "s1"})

    out = run(main())
    assert out["error"]["code"] == "internal_error"
    assert "RuntimeError" in out["error"]["message"] and "arn:" not in out["error"]["message"]
    assert "arn:aws:iam::123:role/x" in caplog.text  # still available to operators
