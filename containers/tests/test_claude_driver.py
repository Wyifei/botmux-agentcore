import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "common"))
sys.path.insert(0, str(ROOT / "claude-code"))

from claude_agent_sdk import AssistantMessage, ResultMessage, SystemMessage, TextBlock  # noqa: E402

import claude_driver  # noqa: E402
from botmux_container import TurnRequest  # noqa: E402


def result(text="done", *, is_error=False, input_tokens=10, output_tokens=2, terminal_reason="completed"):
    return ResultMessage(subtype="error_during_execution" if is_error else "success", duration_ms=1,
                         duration_api_ms=1, is_error=is_error, num_turns=1, session_id="thread-1",
                         total_cost_usd=0.01, result=text, terminal_reason=terminal_reason,
                         usage={"input_tokens": input_tokens, "output_tokens": output_tokens,
                                "cache_read_input_tokens": 100, "cache_creation_input_tokens": 5},
                         model_usage={"global.anthropic.claude-sonnet-5-5": {}})


def state(value):
    return SystemMessage(subtype="session_state_changed", data={"state": value})


def say(text):
    return AssistantMessage(content=[TextBlock(text=text)], model="m")


class FakeClient:
    """Plays one scripted list of frames per receive_response() call. A
    callable frame is run instead of yielded (to act mid-response)."""

    def __init__(self, rounds, context=None):
        self.rounds = list(rounds)
        self.context = context
        self.queries, self.interrupted, self.disconnected = [], False, False

    async def connect(self):
        pass

    async def query(self, text):
        self.queries.append(text)

    async def interrupt(self):
        self.interrupted = True

    async def get_context_usage(self):
        if isinstance(self.context, Exception):
            raise self.context
        return self.context

    async def disconnect(self):
        self.disconnected = True

    async def receive_response(self):
        frames = self.rounds.pop(0) if self.rounds else []
        for frame in frames:
            if callable(frame):
                await frame()
                continue
            yield frame
            if isinstance(frame, ResultMessage):
                return
        if not frames:
            await asyncio.sleep(3600)  # nothing more from the CLI


def run_turn(tmp_path, client, *, during=None):
    driver = claude_driver.ClaudeDriver(tmp_path, client_factory=lambda _options: client)
    events = []
    req = TurnRequest(turn_id="turn-1", prompt="hi")

    async def main():
        if during:
            client.rounds[0].insert(during[0], lambda: during[1](driver))
        await driver.run(req, events.append)

    asyncio.run(main())
    return events


CONTEXT = {"totalTokens": 62000, "maxTokens": 200000, "percentage": 31.0}


def test_one_response_is_the_turn(tmp_path):
    client = FakeClient([[say("working"), result("all done")]], context=CONTEXT)
    events = run_turn(tmp_path, client)
    final = events[-1]
    assert final["type"] == "final" and final["content"] == "all done"
    assert final["usage"]["in"] == 115 and final["usage"]["out"] == 2
    assert final["usage"]["context"] == {"usedTokens": 62000, "windowTokens": 200000, "percentUsed": 31.0}
    assert {"type": "progress", "text": "working"} in events
    assert client.queries == ["hi"] and client.disconnected


def test_context_usage_failure_does_not_block_final(tmp_path):
    client = FakeClient([[result("ok")]], context=RuntimeError("no control channel"))
    final = run_turn(tmp_path, client)[-1]
    assert final["type"] == "final" and "context" not in final["usage"]


def test_error_result_is_a_failure(tmp_path):
    final = run_turn(tmp_path, FakeClient([[result("boom", is_error=True)]], context=CONTEXT))[-1]
    assert final["type"] == "failure" and final["status"] == "failed"


def test_type_ahead_answered_as_a_further_response(tmp_path):
    client = FakeClient([[say("step 1"), result("first", input_tokens=10)],
                         [state("running"), say("on it"), result("second", input_tokens=20), ],
                         [state("idle")]], context=CONTEXT)
    events = run_turn(tmp_path, client, during=(1, lambda d: d.inject("turn-1", "also do X")))
    finals = [e for e in events if e["type"] in ("final", "failure")]
    assert len(finals) == 1 and finals[0]["content"] == "second"
    assert finals[0]["usage"]["in"] == 10 + 20 + 2 * 105
    assert client.queries == ["hi", "also do X"]


def test_type_ahead_folded_into_the_running_response(tmp_path):
    client = FakeClient([[say("step 1"), result("first")], [state("idle")]], context=CONTEXT)
    events = run_turn(tmp_path, client, during=(1, lambda d: d.inject("turn-1", "also do X")))
    finals = [e for e in events if e["type"] in ("final", "failure")]
    assert len(finals) == 1 and finals[0]["content"] == "first"


def test_no_follow_up_frame_ends_the_turn(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_driver, "IDLE_WAIT_S", 0.05)
    client = FakeClient([[say("step 1"), result("first")], []], context=CONTEXT)
    events = run_turn(tmp_path, client, during=(1, lambda d: d.inject("turn-1", "also")))
    assert events[-1]["type"] == "final"


def test_interrupt_ends_with_a_cancelled_failure(tmp_path):
    client = FakeClient([[say("step 1"), result("", is_error=True, terminal_reason="aborted_tools")]],
                        context=CONTEXT)
    events = run_turn(tmp_path, client, during=(1, lambda d: d.interrupt("turn-1")))
    final = events[-1]
    assert client.interrupted
    assert final["type"] == "failure" and final["status"] == "cancelled" and final["code"] == "interrupted"


def test_no_input_accepted_after_the_turn(tmp_path):
    client = FakeClient([[result("ok")]], context=CONTEXT)
    driver = claude_driver.ClaudeDriver(tmp_path, client_factory=lambda _options: client)

    async def main():
        await driver.run(TurnRequest(turn_id="turn-1", prompt="hi"), lambda _e: None)
        return await driver.inject("turn-1", "late"), await driver.interrupt("turn-1")

    assert asyncio.run(main()) == (False, False)


def test_customer_backend_points_the_cli_at_the_proxy(tmp_path, monkeypatch):
    import pytest
    from botmux_container.model_proxy import PLACEHOLDER_KEY

    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_URL", "https://llm.example.com")
    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_KIND", "anthropic")
    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_CREDENTIAL", "customer-llm-key")
    env = claude_driver.ClaudeDriver(tmp_path)._options(TurnRequest(turn_id="t", prompt="p")).env
    assert env["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:8765"
    assert env["ANTHROPIC_API_KEY"] == PLACEHOLDER_KEY and env["CLAUDE_CODE_USE_BEDROCK"] == "0"

    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_KIND", "openai-responses")
    with pytest.raises(ValueError):
        claude_driver.ClaudeDriver(tmp_path)


def test_without_a_backend_the_cli_uses_bedrock(tmp_path, monkeypatch):
    monkeypatch.delenv("BOTMUX_MODEL_BACKEND_URL", raising=False)
    env = claude_driver.ClaudeDriver(tmp_path)._options(TurnRequest(turn_id="t", prompt="p")).env
    assert "ANTHROPIC_BASE_URL" not in env and "ANTHROPIC_API_KEY" not in env
