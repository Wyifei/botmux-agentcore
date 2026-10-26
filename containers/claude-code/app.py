"""AgentCore Runtime entrypoint for the Claude Code container."""
from __future__ import annotations

import contextlib
import logging
import os
from pathlib import Path

from bedrock_agentcore.identity.auth import IdentityClient
from bedrock_agentcore.runtime import BedrockAgentCoreApp, BedrockAgentCoreContext

from botmux_container import Service, TurnRequest
from claude_driver import ClaudeDriver

try:
    from opentelemetry import baggage, context as otel_context
except ImportError:  # running without ADOT (local unit tests)
    baggage = otel_context = None

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))

WORKSPACE = Path(os.environ.get("BOTMUX_WORKSPACE", "/mnt/workspace"))

@contextlib.asynccontextmanager
async def lifespan(_app):
    await service.tools.start()
    try:
        yield
    finally:
        await service.tools.stop()


app = BedrockAgentCoreApp(lifespan=lifespan)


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


def _token_fetcher():
    """API keys from AgentCore Identity, using the workload access token the
    runtime minted for THIS invocation (present when the caller passed
    runtimeUserId). None when there is no token to use."""
    wat = BedrockAgentCoreContext.get_workload_access_token()
    if not wat:
        return None

    async def fetch(provider_name: str) -> str:
        client = IdentityClient(os.environ.get("AWS_REGION", ""))
        return await client.get_api_key(provider_name=provider_name, agent_identity_token=wat)

    return fetch


@app.entrypoint
async def invoke(payload, context):
    return await service.handle(payload, getattr(context, "session_id", None), _token_fetcher())


if __name__ == "__main__":
    app.run()
