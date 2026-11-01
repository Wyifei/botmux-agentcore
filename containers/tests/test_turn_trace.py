import asyncio
import sys
from pathlib import Path

from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container import Service  # noqa: E402
from botmux_container.turn_trace import end_turn_span, start_turn_span, untraced  # noqa: E402

EXPORTER = InMemorySpanExporter()
_provider = TracerProvider()
_provider.add_span_processor(SimpleSpanProcessor(EXPORTER))
trace.set_tracer_provider(_provider)


class SpanDriver:
    """Opens a child span the way the OpenInference AGENT span does."""
    agent_kind = "fake"

    def __init__(self, terminal):
        self.terminal = terminal

    def cli_version(self):
        return "0"

    async def run(self, req, emit):
        with trace.get_tracer("test").start_as_current_span("ClaudeAgentSDK.query"):
            pass
        emit(self.terminal)


async def run_turn(tmp_path, terminal, turn_id="turn-1"):
    svc = Service(tmp_path, SpanDriver(terminal), on_task_start=start_turn_span, on_task_end=end_turn_span)
    await svc.handle({"op": "hello", "botmuxSessionId": "s1"})
    # The request's own span must not become the turn's parent.
    with trace.get_tracer("test").start_as_current_span("POST /invocations"):
        r = await svc.handle({"op": "start_turn", "turnId": turn_id, "prompt": "hi",
                              "caller": {"unionId": "on_u1"}}, runtime_session_id="bmx-s1")
    assert r["ok"], r
    for _ in range(100):
        if not svc._tasks:
            break
        await asyncio.sleep(0.01)
    spans = {s.name: s for s in EXPORTER.get_finished_spans()}
    EXPORTER.clear()
    return spans


def test_turn_is_one_trace_under_a_root_span(tmp_path):
    spans = asyncio.run(run_turn(tmp_path, {"type": "final", "content": "done"}))
    root, agent, request = spans["botmux.turn"], spans["ClaudeAgentSDK.query"], spans["POST /invocations"]
    assert root.parent is None
    assert root.context.trace_id != request.context.trace_id
    assert agent.parent.span_id == root.context.span_id
    assert agent.context.trace_id == root.context.trace_id
    assert root.kind == trace.SpanKind.SERVER
    assert dict(root.attributes) == {"session.id": "bmx-s1", "user.id": "on_u1", "botmux.turn_id": "turn-1",
                                     "botmux.turn.status": "completed"}


def test_failed_turn_marks_the_root_span(tmp_path):
    spans = asyncio.run(run_turn(tmp_path, {"type": "failure", "code": "claude_error", "message": "boom",
                                            "status": "failed", "retryable": False}))
    root = spans["botmux.turn"]
    assert root.status.status_code == StatusCode.ERROR
    assert root.attributes["error.type"] == "claude_error"
    assert root.attributes["botmux.turn.status"] == "failed"


def test_untraced_suppresses_instrumented_calls():
    # The key every OpenTelemetry instrumentation (botocore included) checks.
    from opentelemetry import context

    with untraced():
        assert context.get_value(context._SUPPRESS_INSTRUMENTATION_KEY) is True
    assert not context.get_value(context._SUPPRESS_INSTRUMENTATION_KEY)


def test_turn_usage_becomes_one_aggregated_client_span(tmp_path):
    usage = {"in": 53611, "out": 131, "cacheReadTokens": 35631, "cacheCreateTokens": 17974,
             "model": "global.anthropic.claude-sonnet-5-5", "costUsd": 0.1, "context": {"usedTokens": 1}}
    spans = asyncio.run(run_turn(tmp_path, {"type": "final", "content": "done", "usage": usage}))
    root, chat = spans["botmux.turn"], spans["chat global.anthropic.claude-sonnet-5-5"]
    assert chat.kind == trace.SpanKind.CLIENT
    assert chat.parent.span_id == root.context.span_id
    assert chat.start_time == root.start_time
    assert dict(chat.attributes) == {
        "gen_ai.operation.name": "chat", "gen_ai.request.model": "global.anthropic.claude-sonnet-5-5",
        "gen_ai.usage.input_tokens": 53611, "gen_ai.usage.output_tokens": 131,
        "gen_ai.usage.cache_read.input_tokens": 35631, "gen_ai.usage.cache_write.input_tokens": 17974,
        "botmux.usage.aggregated": True,
        "session.id": "bmx-s1", "user.id": "on_u1", "botmux.turn_id": "turn-1",
    }


def test_failed_turn_still_records_spent_tokens_and_no_usage_means_no_span(tmp_path):
    spans = asyncio.run(run_turn(tmp_path, {"type": "failure", "code": "interrupted", "message": "x",
                                            "status": "cancelled", "retryable": False,
                                            "usage": {"in": 10, "out": 1, "model": "m"}}))
    assert spans["chat m"].attributes["gen_ai.usage.input_tokens"] == 10
    spans = asyncio.run(run_turn(tmp_path / "b", {"type": "final", "content": "done"}))
    assert not [n for n in spans if n.startswith("chat ")]
