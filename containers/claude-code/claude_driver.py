"""Claude Code turn driver built on the Python Claude Agent SDK.

The SDK runs the bundled Claude Code CLI as a subprocess; the OpenInference
instrumentation (activated by ADOT at startup) turns each `query()` into an
AGENT span with TOOL children, which AgentCore Evaluations reads.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

import boto3
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
    query,
)

from botmux_container import Emit, TurnRequest
from botmux_container.skills import sync_skills

MAX_TOOL_TEXT = 4000
EFFORTS = {"low", "medium", "high", "xhigh", "max"}

# botmux's prompt is written for a CLI running beside the daemon: it asks the
# model to reply through the `botmux send` CLI. Here there is no daemon and no
# such CLI; the final answer of each turn is delivered to the chat by the
# remote-runner protocol. Without this note the model retries `botmux send`
# (exit 127) and talks about it instead of answering.
REMOTE_DELIVERY_NOTE = (
    "You are running remotely as a botmux Remote Runner agent on Amazon Bedrock AgentCore. "
    "Your final response for each turn is delivered to the user's chat automatically, so do not "
    "send it with `botmux send`. A remote `botmux` command is available for everything else: "
    "`botmux send` for progress updates or images (`--images`, up to 4) and @mentions, "
    "`botmux history`, `botmux quoted <om_id>`, `botmux bots list`, `botmux skill ...` and "
    "`botmux schedule ...`. Other botmux commands (ask, handoff, workflow, rename) are not "
    "available remotely. "
    "Files under /mnt/workspace (your working directory is /mnt/workspace/project) are kept "
    "on a persistent volume across turns and instance restarts; anything outside it may not be. "
    "git has read-only GitHub credentials: `git clone/fetch/pull https://github.com/<owner>/<repo>` "
    "work directly (clone extra repositories under /mnt/workspace; use https URLs, not "
    "git@github.com:), but `git push` always fails. Never look for or print the token. "
    "To change GitHub (branches, commits, pull requests, issues) use the `agentcore` MCP tools "
    "whose names start with `github___`. Tools starting with `registry___` search the approved "
    "skill and MCP catalog."
)

# The CLI's native telemetry goes to the in-container collector only. These are
# set on the CLI subprocess, never on the service: the service's own OTEL
# environment belongs to AgentCore's ADOT pipeline (spans for Evaluations).
CLI_TELEMETRY_ENV = {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_TRACES_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4318",
    "OTEL_EXPORTER_OTLP_HEADERS": "",
    "OTEL_EXPORTER_OTLP_LOGS_HEADERS": "",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS": "",
    "OTEL_METRIC_EXPORT_INTERVAL": "10000",
    "OTEL_LOGS_EXPORT_INTERVAL": "5000",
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

    def __init__(self, workspace: Path):
        self.workspace = workspace
        self.default_model = os.environ.get("BOTMUX_CLAUDE_MODEL", "global.anthropic.claude-sonnet-5-5")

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
        """The Gateway (GitHub + Registry tools) through a SigV4 stdio proxy."""
        url = os.environ.get("BOTMUX_GATEWAY_URL")
        if not url:
            return {}
        return {
            "agentcore": {
                "type": "stdio",
                # mcp-proxy-for-aws minus GitHub's outputSchema, which Gateway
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
        registry_id = os.environ.get("BOTMUX_REGISTRY_ID", "")
        if not config_dir or not registry_id:
            return
        summary = await asyncio.to_thread(
            sync_skills, Path(config_dir), self.workspace / ".botmux", registry_id,
            lambda: boto3.client("agent-registry", region_name=os.environ.get("AWS_REGION")),
        )
        if summary.get("error"):
            print(f"registry skill sync failed: {summary['error']}", file=sys.stderr, flush=True)
        changes = [f"+{n}" for n in summary["installed"]] + [f"-{n}" for n in summary["removed"]]
        if changes:
            emit({"type": "progress", "text": f"📚 Registry skills: {' '.join(changes)}"})

    async def run(self, req: TurnRequest, emit: Emit) -> None:
        await self._sync_skills(emit)
        async for msg in query(prompt=self._prompt(req), options=self._options(req)):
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
            elif isinstance(msg, ResultMessage):
                usage = msg.usage or {}
                model = next(iter(msg.model_usage), None) if isinstance(msg.model_usage, dict) else None
                turn_usage = {
                    "in": int(usage.get("input_tokens", 0)) + int(usage.get("cache_read_input_tokens", 0))
                          + int(usage.get("cache_creation_input_tokens", 0)),
                    "out": int(usage.get("output_tokens", 0)),
                    "cacheReadTokens": int(usage.get("cache_read_input_tokens", 0)),
                    "cacheCreateTokens": int(usage.get("cache_creation_input_tokens", 0)),
                    "model": model or req.model or self.default_model,
                    "costUsd": msg.total_cost_usd,
                }
                if msg.session_id:
                    emit({"type": "thread", "threadId": msg.session_id})
                if msg.is_error:
                    emit({"type": "failure", "code": f"claude_{msg.subtype}",
                          "message": _clip(msg.result or "; ".join(map(str, msg.errors or [])) or msg.subtype),
                          "status": "failed", "retryable": False, "usage": turn_usage})
                else:
                    emit({"type": "final", "content": msg.result or "", "usage": turn_usage})
                return
