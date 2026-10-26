"""AgentCore Runtime entrypoint for the Claude Code container."""
from __future__ import annotations

import logging
import os
from pathlib import Path

from bedrock_agentcore.runtime import BedrockAgentCoreApp

from botmux_container import Service, TurnRequest
from claude_driver import ClaudeDriver

try:
    from opentelemetry import baggage, context as otel_context
except ImportError:  # running without ADOT (local unit tests)
    baggage = otel_context = None

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))

WORKSPACE = Path(os.environ.get("BOTMUX_WORKSPACE", "/mnt/workspace"))

app = BedrockAgentCoreApp()


def _turn_start(req: TurnRequest):
    # The async task keeps /ping at HealthyBusy while the turn runs; the
    # session.id baggage tags the turn's spans for AgentCore Evaluations.
    task_id = app.add_async_task("turn", {"turnId": req.turn_id})
    otel_token = None
    if baggage is not None and req.runtime_session_id:
        otel_token = otel_context.attach(baggage.set_baggage("session.id", req.runtime_session_id))
    return task_id, otel_token


def _turn_end(token) -> None:
    task_id, otel_token = token
    if otel_token is not None:
        otel_context.detach(otel_token)
    app.complete_async_task(task_id)


service = Service(WORKSPACE, ClaudeDriver(WORKSPACE), on_task_start=_turn_start, on_task_end=_turn_end)


@app.entrypoint
async def invoke(payload, context):
    return await service.handle(payload, getattr(context, "session_id", None))


if __name__ == "__main__":
    app.run()
