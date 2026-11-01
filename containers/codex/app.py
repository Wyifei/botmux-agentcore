"""AgentCore Runtime entrypoint for the Codex container (same as claude-code/app.py but the driver)."""
from __future__ import annotations

import contextlib
import logging
import os
from pathlib import Path

from bedrock_agentcore.identity.auth import IdentityClient
from bedrock_agentcore.runtime import BedrockAgentCoreApp, BedrockAgentCoreContext

from botmux_container import Service, TurnRequest
from botmux_container.model_proxy import ModelBackend, ModelProxy
from botmux_container.turn_trace import end_turn_span, start_turn_span, untraced
from codex_driver import CodexDriver

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))

WORKSPACE = Path(os.environ.get("BOTMUX_WORKSPACE", "/mnt/workspace"))

# A customer's own model backend instead of Bedrock (unset: Bedrock).
MODEL_BACKEND = ModelBackend.from_env()


@contextlib.asynccontextmanager
async def lifespan(_app):
    await service.tools.start()
    proxy = None
    if MODEL_BACKEND is not None:
        proxy = ModelProxy(MODEL_BACKEND, lambda: service.api_key(MODEL_BACKEND.credential_provider))
        await proxy.start()
    try:
        yield
    finally:
        if proxy is not None:
            await proxy.stop()
        await service.tools.stop()


app = BedrockAgentCoreApp(lifespan=lifespan)


def _turn_start(req: TurnRequest):
    # The async task keeps /ping at HealthyBusy while the turn runs; the root
    # span makes the whole turn one trace (botmux_container/turn_trace.py).
    task_id = app.add_async_task("turn", {"turnId": req.turn_id})
    return task_id, start_turn_span(req)


def _turn_end(token, terminal) -> None:
    task_id, span = token
    end_turn_span(span, terminal)
    app.complete_async_task(task_id)


service = Service(WORKSPACE, CodexDriver(WORKSPACE), on_task_start=_turn_start, on_task_end=_turn_end)


def _token_fetcher():
    """API keys from AgentCore Identity, using the workload access token the
    runtime minted for THIS invocation (present when the caller passed
    runtimeUserId). None when there is no token to use."""
    wat = BedrockAgentCoreContext.get_workload_access_token()
    if not wat:
        return None

    async def fetch(provider_name: str) -> str:
        client = IdentityClient(os.environ.get("AWS_REGION", ""))
        # Called from hello (clone) and the git credential helper, outside any
        # turn's trace: untraced, or each call would be a one-span trace.
        with untraced():
            return await client.get_api_key(provider_name=provider_name, agent_identity_token=wat)

    return fetch


@app.entrypoint
async def invoke(payload, context):
    return await service.handle(payload, getattr(context, "session_id", None), _token_fetcher())


if __name__ == "__main__":
    app.run()
