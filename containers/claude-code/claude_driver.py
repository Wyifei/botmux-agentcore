"""Claude Code turn driver built on the Python Claude Agent SDK.

The SDK runs the bundled Claude Code CLI as a subprocess; the OpenInference
instrumentation (activated by ADOT at startup) turns each response read with
`ClaudeSDKClient.receive_response()` into an AGENT span (model, token counts) with TOOL children, under the turn's root
span (botmux_container/turn_trace.py).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
from pathlib import Path

from typing import Any, Callable, Optional

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from botmux_container import Emit, TurnRequest
from botmux_container.model_proxy import PLACEHOLDER_KEY, ModelBackend
from botmux_container.skills import sync_registry_skills

log = logging.getLogger("botmux_container.claude")

MAX_TOOL_TEXT = 4000
# After a result, how long to wait for the CLI's next frame (more output, or
# "idle") before treating the turn as over.
IDLE_WAIT_S = 60
CONTEXT_USAGE_TIMEOUT_S = 10
EFFORTS = {"low", "medium", "high", "xhigh", "max"}

# botmux's prompt is written for a CLI running beside the daemon: it asks the
# model to reply through the `botmux send` CLI. Here there is no daemon and no
# such CLI; the final answer of each turn is delivered to the chat by the
# remote-runner protocol. Without this note the model retries `botmux send`
# (exit 127) and talks about it instead of answering.
REMOTE_DELIVERY_NOTE = (
    "You are running remotely as a botmux Remote Runner agent on Amazon Bedrock AgentCore. "
    "Your final response for each turn is delivered to the user's chat automatically, so do not "
    "send it with `botmux send`; only when the answer itself needs images, deliver it once with "
    "`botmux send --final --images ...` (then end the turn with a one-line summary). "
    "A remote `botmux` command is available for everything else: "
    "`botmux send` for progress updates or images (`--images`, up to 4) and @mentions, "
    "`botmux history`, `botmux quoted <om_id>`, `botmux bots list`, `botmux skill ...` and "
    "`botmux schedule ...`. Other botmux commands (ask, handoff, workflow, rename) are not "
    "available remotely. "
    "Files under /mnt/workspace (your working directory is /mnt/workspace/project) are kept "
    "on a persistent volume across turns and instance restarts; anything outside it may not be. "
    "Installed: Node.js 24, the GitHub CLI (gh), JDK 8 (JAVA_HOME=/opt/java/openjdk) and Maven 3.9 (Gradle only if the image was built with it; "
    "use ./gradlew when a project has one); Maven's local repository and Gradle's caches are on that "
    "volume. Put any extra tools you install under "
    "/mnt/workspace/tools, since system packages do not survive an instance restart. "
    "git and gh have GitHub credentials: `git clone/fetch/pull/push https://github.com/<owner>/<repo>` "
    "work directly (clone extra repositories under /mnt/workspace; use https URLs, not "
    "git@github.com:), and `gh` (pull requests, issues, reviews) is signed in the same way. "
    "Never look for or print the token. Never push to the default branch: push a new branch "
    "and open a pull request with `gh pr create`. "
    "The `agentcore` MCP tools whose names start with `registry___` search the approved "
    "skill and MCP catalog."
)

# The CLI's native metrics go to the in-container collector only (its log
# events and traces are off). These are set on the CLI subprocess, never on the
# service: the service's own OTEL environment belongs to AgentCore's ADOT
# pipeline (the turn's spans).
CLI_TELEMETRY_ENV = {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "none",
    "OTEL_TRACES_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4318",
    "OTEL_EXPORTER_OTLP_HEADERS": "",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS": "",
    "OTEL_METRIC_EXPORT_INTERVAL": "10000",
}


def _clip(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    return text if len(text) <= MAX_TOOL_TEXT else text[:MAX_TOOL_TEXT] + "…"


def _tool_result_text(content: Any) -> str:
    if isinstance(content, list):
        parts = [c.get("text", "") for c in content if isinstance(c, dict)]
        return _clip("".join(parts))
    return _clip(content if content is not None else "")


class ClaudeDriver:
    agent_kind = "claude-code"

    def __init__(self, workspace: Path, client_factory: Callable[[ClaudeAgentOptions], Any] = ClaudeSDKClient):
        self.workspace = workspace
        self._client_factory = client_factory
        self._turns: dict[str, _Turn] = {}
        self.default_model = os.environ.get("BOTMUX_CLAUDE_MODEL", "global.anthropic.claude-sonnet-5-5")
        # Unset: Bedrock with the runtime's role. Set: the customer's
        # Anthropic-compatible backend through the local key-injecting proxy.
        self.model_backend = ModelBackend.from_env()
        if self.model_backend is not None and self.model_backend.kind != "anthropic":
            raise ValueError(f"Claude Code needs an Anthropic-compatible backend, not {self.model_backend.kind}")

    def cli_version(self) -> str:
        return os.environ.get("BOTMUX_CLAUDE_CLI_VERSION", "bundled")

    def _options(self, req: TurnRequest) -> ClaudeAgentOptions:
        # On AgentCore Instances the container's root has no capabilities and
        # writes the volume through the supplementary group AgentCore adds to
        # PID 1, so the CLI runs as the same identity (IS_SANDBOX=1 in the
        # image) instead of switching users.
        project = self.workspace / "project"
        project.mkdir(parents=True, exist_ok=True)
        config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
        if config_dir:
            Path(config_dir).mkdir(parents=True, exist_ok=True)
        env: dict[str, str] = dict(CLI_TELEMETRY_ENV)
        # The in-container `botmux` shim addresses the turn it runs in.
        env["BOTMUX_TURN_ID"] = req.turn_id
        # session_state_changed frames ("running" / "idle") tell whether the
        # CLI still owes a response after a result (type-ahead, see _converse).
        env["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"] = "1"
        if self.model_backend is not None:
            # The real key never reaches the CLI (or anything it runs): the
            # proxy on 127.0.0.1 replaces this placeholder.
            env["CLAUDE_CODE_USE_BEDROCK"] = "0"
            env["ANTHROPIC_BASE_URL"] = self.model_backend.local_url
            env["ANTHROPIC_API_KEY"] = PLACEHOLDER_KEY
        # opentelemetry-instrument puts ADOT's sitecustomize on PYTHONPATH for
        # the service; without this every Python program Claude runs (the shim,
        # the user's code, tests) would be auto-instrumented too.
        env["PYTHONPATH"] = ""
        user_id = req.caller.get("unionId") or req.caller.get("openId")
        if isinstance(user_id, str):
            # Coding Agent Insights groups the CLI's native usage by user.
            attrs = [f"user.id={user_id}", "service.name=claude-code"]
            email = req.caller.get("email")
            if isinstance(email, str):
                attrs.append(f"user.email={email}")
            env["OTEL_RESOURCE_ATTRIBUTES"] = ",".join(attrs)
        effort = req.reasoning_effort if req.reasoning_effort in EFFORTS else None
        return ClaudeAgentOptions(
            model=req.model or self.default_model,
            permission_mode="bypassPermissions",
            system_prompt={"type": "preset", "preset": "claude_code", "append": REMOTE_DELIVERY_NOTE},
            mcp_servers=self._mcp_servers(),
            cwd=str(project),
            resume=req.resume_thread_id,
            env=env,
            effort=effort,
            setting_sources=["user", "project"],
            add_dirs=[str(p.parent) for p in req.attachments[:1]],
        )

    def _mcp_servers(self) -> dict:
        """The Gateway (Registry tools) through a SigV4 stdio proxy."""
        url = os.environ.get("BOTMUX_GATEWAY_URL")
        if not url:
            return {}
        return {
            "agentcore": {
                "type": "stdio",
                # mcp-proxy-for-aws minus tools' outputSchema, which Gateway
                # results (text only) can never satisfy.
                "command": "/usr/local/bin/mcp-proxy-lenient",
                "args": [url, "--service", "bedrock-agentcore", "--region", os.environ.get("AWS_REGION", "")],
                # Keep the service's ADOT auto-instrumentation out of the proxy.
                "env": {"PYTHONPATH": "", "OTEL_SDK_DISABLED": "true"},
            },
        }

    def _prompt(self, req: TurnRequest) -> str:
        # The provider already rewrote botmux's <attachments> paths to the
        # files the service materialized under /mnt/workspace/.botmux.
        return req.prompt

    async def _sync_skills(self, emit: Emit) -> None:
        config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
        if config_dir:
            await sync_registry_skills(Path(config_dir), self.workspace, emit)

    # ── control of the running turn (Web terminal: type-ahead and stop) ──
    async def inject(self, turn_id: str, text: str) -> bool:
        """Queue a user message into the running turn; False once it is ending."""
        turn = self._turns.get(turn_id)
        if turn is None or turn.finishing:
            return False
        turn.injected += 1
        await turn.client.query(text)
        return True

    async def interrupt(self, turn_id: str) -> bool:
        turn = self._turns.get(turn_id)
        if turn is None or turn.finishing:
            return False
        turn.interrupted = True
        await turn.client.interrupt()
        return True

    async def run(self, req: TurnRequest, emit: Emit) -> None:
        await self._sync_skills(emit)
        client = self._client_factory(self._options(req))
        turn = _Turn(client)
        self._turns[req.turn_id] = turn
        try:
            await client.connect()
            await client.query(self._prompt(req))
            await self._converse(req, turn, emit)
        finally:
            turn.finishing = True
            self._turns.pop(req.turn_id, None)
            try:
                await client.disconnect()
            except Exception as e:  # noqa: BLE001 - the turn is over; a stuck CLI must not fail it
                log.warning("turn %s: CLI disconnect failed: %s", req.turn_id, type(e).__name__, exc_info=True)

    async def _converse(self, req: TurnRequest, turn: "_Turn", emit: Emit) -> None:
        """Read responses until the turn is over, then emit one final/failure.

        Without type-ahead one response (ending in a ResultMessage) is the
        turn. A message typed in the Web terminal mid-turn is either folded
        into the running response or answered as a further response; the CLI's
        session state ("idle": no response owed) tells which, so after a result
        the next response is read only while the CLI is still running.
        """
        acc = _UsageAccumulator(req.model or self.default_model)
        last: Optional[ResultMessage] = None
        while True:
            got_result = seen = False
            responses = turn.client.receive_response()
            try:
                while True:
                    # Only the first frame of a follow-up response is bounded.
                    timeout = IDLE_WAIT_S if last is not None and not seen else None
                    try:
                        msg = await asyncio.wait_for(responses.__anext__(), timeout=timeout)
                    except (StopAsyncIteration, asyncio.TimeoutError):
                        break
                    seen = True
                    if isinstance(msg, SystemMessage) and msg.subtype == "session_state_changed":
                        turn.state = msg.data.get("state")
                        if last is not None and not got_result and turn.state == "idle":
                            break  # the queued input was folded into the last response
                        continue
                    if isinstance(msg, ResultMessage):
                        got_result = True
                        last = msg
                        acc.add(msg)
                        if msg.session_id:
                            emit({"type": "thread", "threadId": msg.session_id})
                        continue
                    self._emit_message(msg, emit)
            finally:
                try:
                    await responses.aclose()
                except Exception as e:  # noqa: BLE001 - closing the stream must not mask the turn's outcome
                    log.warning("turn %s: closing the response stream failed: %s",
                                req.turn_id, type(e).__name__, exc_info=True)
            if not got_result or turn.interrupted or turn.injected == 0 or turn.state == "idle":
                break
        turn.finishing = True
        if last is None:
            raise RuntimeError("Claude Code ended the turn without a result")
        turn_usage = acc.usage()
        context = await self._context_usage(turn.client)
        if context is not None:
            turn_usage["context"] = context
        if turn.interrupted:
            emit({"type": "failure", "code": "interrupted", "message": "the turn was interrupted",
                  "status": "cancelled", "retryable": False, "usage": turn_usage})
        elif last.is_error:
            emit({"type": "failure", "code": f"claude_{last.subtype}",
                  "message": _clip(last.result or "; ".join(map(str, last.errors or [])) or last.subtype),
                  "status": "failed", "retryable": False, "usage": turn_usage})
        else:
            emit({"type": "final", "content": last.result or "", "usage": turn_usage})

    @staticmethod
    async def _context_usage(client: Any) -> Optional[dict[str, Any]]:
        """The CLI's own `/context` numbers; None when unavailable (never estimated)."""
        try:
            usage = await asyncio.wait_for(client.get_context_usage(), timeout=CONTEXT_USAGE_TIMEOUT_S)
        except Exception as e:  # noqa: BLE001 - context usage is optional
            print(f"context usage unavailable: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
            return None
        used, window, percent = usage.get("totalTokens"), usage.get("maxTokens"), usage.get("percentage")
        if not isinstance(used, int) or used < 0:
            return None
        context: dict[str, Any] = {"usedTokens": used}
        if isinstance(window, int) and window > 0:
            context["windowTokens"] = window
        if isinstance(percent, (int, float)) and 0 <= percent <= 100:
            context["percentUsed"] = round(float(percent), 1)
        return context

    @staticmethod
    def _emit_message(msg: Any, emit: Emit) -> None:
        if isinstance(msg, SystemMessage):
            if msg.subtype == "init" and isinstance(msg.data.get("session_id"), str):
                emit({"type": "thread", "threadId": msg.data["session_id"]})
        elif isinstance(msg, AssistantMessage):
            for block in msg.content:
                if isinstance(block, TextBlock) and block.text:
                    emit({"type": "progress", "text": block.text})
                elif isinstance(block, ToolUseBlock):
                    emit({"type": "tool", "toolUseId": block.id, "name": block.name,
                          "input": _clip(block.input)})
        elif isinstance(msg, UserMessage) and isinstance(msg.content, list):
            for block in msg.content:
                if isinstance(block, ToolResultBlock):
                    emit({"type": "tool_result", "toolUseId": block.tool_use_id,
                          "isError": bool(block.is_error), "output": _tool_result_text(block.content)})


class _Turn:
    def __init__(self, client: Any):
        self.client = client
        self.injected = 0
        self.interrupted = False
        self.finishing = False
        self.state: Optional[str] = None


class _UsageAccumulator:
    """Sums the turn's responses (one per ResultMessage)."""

    def __init__(self, default_model: str):
        self.default_model = default_model
        self.input = self.output = self.cache_read = self.cache_create = 0
        self.model: Optional[str] = None
        self.cost: Optional[float] = None

    def add(self, msg: ResultMessage) -> None:
        usage = msg.usage or {}
        self.cache_read += int(usage.get("cache_read_input_tokens", 0))
        self.cache_create += int(usage.get("cache_creation_input_tokens", 0))
        self.input += int(usage.get("input_tokens", 0)) + int(usage.get("cache_read_input_tokens", 0)) \
            + int(usage.get("cache_creation_input_tokens", 0))
        self.output += int(usage.get("output_tokens", 0))
        if isinstance(msg.model_usage, dict) and msg.model_usage:
            self.model = next(iter(msg.model_usage))
        if msg.total_cost_usd is not None:
            self.cost = msg.total_cost_usd

    def usage(self) -> dict[str, Any]:
        return {"in": self.input, "out": self.output, "cacheReadTokens": self.cache_read,
                "cacheCreateTokens": self.cache_create, "model": self.model or self.default_model,
                "costUsd": self.cost}
