"""One trace per turn.

The provider submits a turn with `start_turn` and then polls about once a
second, so tracing every `/invocations` request would split a session into one
trace per request. The image turns the HTTP server spans off
(OTEL_PYTHON_STARLETTE_EXCLUDED_URLS); instead each turn gets a root span
`botmux.turn`, under which the OpenInference AGENT span (model, token counts),
its TOOL spans and the turn's AWS calls are recorded.

Baggage carries session.id / user.id / botmux.turn_id onto every span of the
turn (ADOT copies session.id, plus the keys in OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS).

GenAI Observability's Sessions and Agent views add up tokens from CLIENT spans
only (one per model call, in the frameworks it expects). The CLI calls the
model in a subprocess, so the turn's usage is recorded as one CLIENT span
`chat <model>` marked botmux.usage.aggregated: the turn's total, not a call.
"""
from __future__ import annotations

import contextlib
from typing import Any, Iterator, Optional

try:
    from opentelemetry import baggage, context as otel_context, trace
    from opentelemetry.trace import SpanKind, Status, StatusCode
except ImportError:  # running without OpenTelemetry (local unit tests)
    trace = None

TRACER_NAME = "botmux_container"
SPAN_NAME = "botmux.turn"


def _turn_attributes(req: Any) -> dict[str, str]:
    user_id = req.caller.get("unionId") or req.caller.get("openId")
    attributes = {"session.id": req.runtime_session_id, "user.id": user_id, "botmux.turn_id": req.turn_id}
    return {k: v for k, v in attributes.items() if isinstance(v, str) and v}


def start_turn_span(req: Any) -> Optional[tuple[Any, Any]]:
    """Start the turn's root span and make it current for the calling task."""
    if trace is None:
        return None
    attributes = _turn_attributes(req)
    # A fresh context: the turn is never a child of the request that started it.
    ctx = otel_context.Context()
    for key, value in attributes.items():
        ctx = baggage.set_baggage(key, value, context=ctx)
    span = trace.get_tracer(TRACER_NAME).start_span(SPAN_NAME, context=ctx, kind=SpanKind.SERVER, attributes=attributes)
    token = otel_context.attach(trace.set_span_in_context(span, ctx))
    return span, token


def end_turn_span(handle: Optional[tuple[Any, Any]], terminal: Optional[dict[str, Any]]) -> None:
    if handle is None:
        return
    span, token = handle
    usage = terminal.get("usage") if terminal is not None else None
    if isinstance(usage, dict):
        _record_turn_usage(span, usage)
    if terminal is not None and terminal.get("type") == "failure":
        span.set_attribute("botmux.turn.status", str(terminal.get("status") or "failed"))
        span.set_attribute("error.type", str(terminal.get("code") or "unknown"))
        span.set_status(Status(StatusCode.ERROR, str(terminal.get("message") or "")[:500]))
    else:
        span.set_attribute("botmux.turn.status", "completed" if terminal is not None else "unknown")
    otel_context.detach(token)
    span.end()


def _record_turn_usage(root: Any, usage: dict[str, Any]) -> None:
    """The turn's token total as a CLIENT span (see the module docstring).

    Per-turn values only, never the session's running total. input_tokens
    includes cache reads and writes (OpenTelemetry GenAI semantics), like the
    AGENT span; the cache fields break that part out.
    """
    tokens = {k: usage.get(k) for k in ("in", "out", "cacheReadTokens", "cacheCreateTokens")}
    if not all(isinstance(v, int) and v >= 0 for v in (tokens["in"], tokens["out"])):
        return
    model = usage.get("model") if isinstance(usage.get("model"), str) and usage.get("model") else "unknown"
    attributes = {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": model,
        "gen_ai.usage.input_tokens": tokens["in"],
        "gen_ai.usage.output_tokens": tokens["out"],
        "botmux.usage.aggregated": True,
    }
    # The console's per-session sums also need session.id on this span.
    root_attributes = getattr(root, "attributes", None) or {}
    attributes.update({k: root_attributes[k] for k in ("session.id", "user.id", "botmux.turn_id") if k in root_attributes})
    for key, field in (("gen_ai.usage.cache_read.input_tokens", "cacheReadTokens"),
                       ("gen_ai.usage.cache_write.input_tokens", "cacheCreateTokens")):
        if isinstance(tokens[field], int) and tokens[field] >= 0:
            attributes[key] = tokens[field]
    ctx = trace.set_span_in_context(root)
    # Spans the whole turn, since it stands for all of the turn's model calls.
    usage_span = trace.get_tracer(TRACER_NAME).start_span(
        f"chat {model}", context=ctx, kind=SpanKind.CLIENT, attributes=attributes,
        start_time=getattr(root, "start_time", None))
    usage_span.end()


@contextlib.contextmanager
def untraced() -> Iterator[None]:
    """Suppress instrumentation (e.g. calls made outside any turn, which would
    otherwise each become a one-span trace)."""
    if trace is None:
        yield
        return
    token = otel_context.attach(otel_context.set_value(otel_context._SUPPRESS_INSTRUMENTATION_KEY, True))
    try:
        yield
    finally:
        otel_context.detach(token)
