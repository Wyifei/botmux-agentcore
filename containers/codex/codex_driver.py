"""Codex turn driver: one `codex exec --json` process per turn.

The first turn of a conversation runs `codex exec`, later turns
`codex exec resume <thread_id>`; Codex keeps its sessions under
CODEX_HOME=/mnt/workspace/.codex, on the session's volume. The JSONL events
Codex prints are mapped to the container's turn events (see
docs/extending.md §3.2).

Facts this relies on (checked against codex-cli 0.166.0, docs/extending.md):
- the `amazon-bedrock` model provider signs with the default AWS credentials
  and calls the OpenAI-compatible Responses API on bedrock-mantle;
- `turn.completed.usage` is the conversation's running total, not the turn's,
  so the turn's usage is the difference from the previous turn's total;
- SIGINT ends the process without a turn.completed / turn.failed event;
- Codex reports no context-window usage, so `context` is never filled.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import signal
import sys
from pathlib import Path
from typing import Any, Optional

from botmux_container import Emit, TurnRequest
from botmux_container.model_proxy import PLACEHOLDER_KEY, ModelBackend
from botmux_container.skills import sync_registry_skills

try:
    from opentelemetry import trace
    from opentelemetry.trace import Status, StatusCode
except ImportError:  # running without OpenTelemetry (local unit tests)
    trace = None

log = logging.getLogger("botmux_container.codex")

MAX_TOOL_TEXT = 4000
# Codex gives MCP servers only a small fixed environment plus what the config
# lists. The Gateway proxy signs with the runtime's AWS credentials, so these
# are forwarded by name (values never go into config.toml).
MCP_FORWARD_ENV = [
    "AWS_REGION", "AWS_DEFAULT_REGION",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    "AWS_EC2_METADATA_SERVICE_ENDPOINT",
]
MAX_LINE_BYTES = 16 * 1024 * 1024
STDERR_TAIL_LINES = 20
# The model can come from the user (botmux /model) and the thread id from
# stored state; both reach the Codex command line as argv elements (no shell)
# and must look like plain identifiers, never like options.
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,199}$")
THREAD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,127}$")
# Codex accepts these model_reasoning_effort values; botmux's "max" maps to the top one.
EFFORTS = {"low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"}

# Same content as the Claude Code container's note; Codex takes it as
# developer_instructions (config.toml), not as a file in the repository.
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
    "The tools of the `agentcore` MCP server whose names start with `registry___` search "
    "the approved skill and MCP catalog."
)


def _clip(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    return text if len(text) <= MAX_TOOL_TEXT else text[:MAX_TOOL_TEXT] + "…"


def _toml(value: Any) -> str:
    """TOML literal for a string, number, boolean or list (JSON escapes are valid TOML)."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(_toml(v) for v in value) + "]"
    return json.dumps(str(value), ensure_ascii=False)


PROXY_KEY_ENV = "BOTMUX_MODEL_PROXY_KEY"


def render_config(*, model: str, model_region: str, gateway_url: str, region: str,
                  backend: Optional[ModelBackend] = None) -> str:
    """CODEX_HOME/config.toml. Top-level keys must come before any table.

    Without `backend` Codex calls Bedrock (bedrock-mantle) with the runtime's
    role; with it, the customer's Responses-compatible backend through the
    local key-injecting proxy (Codex only speaks the Responses API).
    """
    lines = [
        f"model_provider = {_toml('botmux-backend' if backend else 'amazon-bedrock')}",
        f"model = {_toml(model)}",
        f"developer_instructions = {_toml(REMOTE_DELIVERY_NOTE)}",
        "check_for_update_on_startup = false",
        "",
    ]
    if backend:
        lines += [
            "[model_providers.botmux-backend]",
            'name = "customer model backend (via the botmux model proxy)"',
            f"base_url = {_toml(backend.local_url)}",
            'wire_api = "responses"',
            # A placeholder the proxy replaces; the real key never reaches Codex.
            f"env_key = {_toml(PROXY_KEY_ENV)}",
        ]
    else:
        lines += ["[model_providers.amazon-bedrock.aws]", f"region = {_toml(model_region)}"]
    lines += [
        "",
        # Native metrics to the in-container collector only; log events and traces off.
        "[otel]",
        'environment = "botmux"',
        "log_user_prompt = false",
        'exporter = "none"',
        'trace_exporter = "none"',
        'metrics_exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/metrics", protocol = "binary" } }',
    ]
    if gateway_url:
        lines += [
            "",
            # The Gateway (Registry tools) through the SigV4 stdio proxy.
            "[mcp_servers.agentcore]",
            'command = "/usr/local/bin/mcp-proxy-lenient"',
            f"args = {_toml([gateway_url, '--service', 'bedrock-agentcore', '--region', region])}",
            "startup_timeout_sec = 60",
            f"env_vars = {_toml(MCP_FORWARD_ENV)}",
            "",
            "[mcp_servers.agentcore.env]",
            'PYTHONPATH = ""',
            'OTEL_SDK_DISABLED = "true"',
        ]
    return "\n".join(lines) + "\n"


class UsageStore:
    """Per-thread running totals, so each turn reports only its own usage."""

    FIELDS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens")

    def __init__(self, path: Path):
        self.path = path

    def _load(self) -> Optional[dict[str, Any]]:
        """Stored totals: {} when there are none yet, None when the file exists
        but cannot be read or parsed (the previous totals are then unknown)."""
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            log.warning("codex usage totals %s unreadable (%s)", self.path, type(e).__name__)
            return None
        if not isinstance(data, dict):
            log.warning("codex usage totals %s malformed (not an object)", self.path)
            return None
        return data

    def _save(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        tmp.replace(self.path)

    def turn_usage(self, thread_id: Optional[str], totals: dict[str, Any]) -> Optional[dict[str, int]]:
        """This turn's usage, or None when it cannot be known."""
        current = {k: int(totals.get(k) or 0) for k in self.FIELDS}
        data = self._load()
        if thread_id and data is None:
            # Without the previous total, reporting `current` would pass the
            # conversation's total off as this turn's. Report nothing instead,
            # and start over so the next turn is right again.
            self._save({thread_id: current})
            return None
        data = data or {}
        previous = data.get(thread_id, {}) if thread_id else {}
        delta = {k: current[k] - int(previous.get(k, 0)) for k in self.FIELDS}
        if any(v < 0 for v in delta.values()):
            delta = current  # totals were reset (new thread under the same id): take them as-is
        if thread_id:
            data[thread_id] = current
            self._save(data)
        return delta


class _Spans:
    """OpenInference-style AGENT / TOOL spans (no instrumentor exists for Codex).

    They sit under the turn's root span; token totals for the console come
    from the CLIENT span that turn_trace adds from the final event's usage.
    """

    def __init__(self, prompt: str, model: str):
        self.tracer = trace.get_tracer("botmux_container.codex") if trace else None
        self.tools: dict[str, Any] = {}
        self.agent = None
        if self.tracer:
            self.agent = self.tracer.start_span("Codex.exec", attributes={
                "openinference.span.kind": "AGENT", "input.value": prompt[:MAX_TOOL_TEXT],
                "llm.model_name": model, "gen_ai.request.model": model,
            })

    def _ctx(self):
        return trace.set_span_in_context(self.agent)

    def tool_start(self, tool_id: str, name: str, tool_input: str) -> None:
        if self.agent and tool_id not in self.tools:
            self.tools[tool_id] = self.tracer.start_span(name, context=self._ctx(), attributes={
                "openinference.span.kind": "TOOL", "tool.name": name, "input.value": tool_input,
            })

    def tool_end(self, tool_id: str, output: str, is_error: bool) -> None:
        span = self.tools.pop(tool_id, None)
        if span:
            span.set_attribute("output.value", output)
            if is_error:
                span.set_status(Status(StatusCode.ERROR))
            span.end()

    def end(self, output: str, usage: Optional[dict[str, int]], error: Optional[str]) -> None:
        for tool_id in list(self.tools):
            self.tool_end(tool_id, "", True)
        if not self.agent:
            return
        self.agent.set_attribute("output.value", output[:MAX_TOOL_TEXT])
        if usage:
            self.agent.set_attributes({
                "gen_ai.usage.input_tokens": usage["input_tokens"],
                "gen_ai.usage.output_tokens": usage["output_tokens"],
                "llm.token_count.prompt": usage["input_tokens"],
                "llm.token_count.completion": usage["output_tokens"],
                "llm.token_count.prompt_details.cache_read": usage["cached_input_tokens"],
                "llm.token_count.prompt_details.cache_write": usage["cache_write_input_tokens"],
            })
        self.agent.set_status(Status(StatusCode.ERROR, error[:500]) if error else Status(StatusCode.OK))
        self.agent.end()


class EventMapper:
    """Codex JSONL events → container turn events, plus the turn's outcome."""

    def __init__(self, emit: Emit, spans: Optional[_Spans] = None):
        self.emit = emit
        self.spans = spans
        self.thread_id: Optional[str] = None
        self.last_message = ""
        self.totals: Optional[dict[str, Any]] = None
        self.failed: Optional[str] = None
        self.last_error: Optional[str] = None
        self.started: set[str] = set()

    def feed(self, event: dict[str, Any]) -> None:
        kind = event.get("type")
        if kind == "thread.started" and isinstance(event.get("thread_id"), str):
            self.thread_id = event["thread_id"]
            self.emit({"type": "thread", "threadId": self.thread_id})
        elif kind == "item.started":
            self._tool_started(event.get("item") or {})
        elif kind == "item.completed":
            self._item_completed(event.get("item") or {})
        elif kind == "turn.completed":
            self.totals = event.get("usage") or {}
        elif kind == "turn.failed":
            self.failed = str((event.get("error") or {}).get("message") or "the turn failed")
        elif kind == "error":
            self.last_error = str(event.get("message") or "")

    @staticmethod
    def _tool(item: dict[str, Any]) -> Optional[tuple[str, str]]:
        t = item.get("type")
        if t == "command_execution":
            return "shell", _clip(item.get("command", ""))
        if t == "mcp_tool_call":
            return f"mcp__{item.get('server')}__{item.get('tool')}", _clip(item.get("arguments") or {})
        if t == "file_change":
            return "apply_patch", _clip(item.get("changes") or [])
        if t == "web_search":
            return "web_search", _clip(item.get("query", ""))
        return None

    def _tool_started(self, item: dict[str, Any]) -> None:
        tool = self._tool(item)
        item_id = str(item.get("id", ""))
        if tool is None or item_id in self.started:
            return
        self.started.add(item_id)
        name, tool_input = tool
        self.emit({"type": "tool", "toolUseId": item_id, "name": name, "input": tool_input})
        if self.spans:
            self.spans.tool_start(item_id, name, tool_input)

    def _item_completed(self, item: dict[str, Any]) -> None:
        t = item.get("type")
        if t == "agent_message":
            text = str(item.get("text") or "")
            if text:
                self.last_message = text
                self.emit({"type": "progress", "text": text})
            return
        tool = self._tool(item)
        if tool is None:
            return  # reasoning, todo_list, warnings: not shown on the card
        self._tool_started(item)  # a tool may arrive only as completed
        item_id = str(item.get("id", ""))
        if t == "command_execution":
            output = str(item.get("aggregated_output") or "")
            is_error = item.get("status") == "failed" or item.get("exit_code") not in (0, None)
        elif t == "mcp_tool_call":
            result = item.get("result") or {}
            parts = [c.get("text", "") for c in result.get("content") or [] if isinstance(c, dict)]
            error = item.get("error")
            output = str(error) if error else "".join(parts)
            is_error = bool(error) or item.get("status") == "failed"
        elif t == "file_change":
            output = ", ".join(f"{c.get('kind', '?')} {c.get('path', '?')}" for c in item.get("changes") or [])
            is_error = item.get("status") == "failed"
        else:
            output, is_error = "", item.get("status") == "failed"
        self.emit({"type": "tool_result", "toolUseId": item_id, "isError": bool(is_error), "output": _clip(output)})
        if self.spans:
            self.spans.tool_end(item_id, _clip(output), bool(is_error))


class CodexDriver:
    agent_kind = "codex"

    def __init__(self, workspace: Path, codex_bin: Optional[str] = None):
        self.workspace = workspace
        self.codex_bin = codex_bin or os.environ.get("BOTMUX_CODEX_BIN", "codex")
        self.home = Path(os.environ.get("CODEX_HOME", str(workspace / ".codex")))
        self.default_model = os.environ.get("BOTMUX_CODEX_MODEL", "openai.gpt-6.1-sol")
        self.model_region = os.environ.get("BOTMUX_CODEX_MODEL_REGION", "us-east-1")
        self.usage = UsageStore(workspace / ".botmux" / "codex-usage.json")
        self.model_backend = ModelBackend.from_env()
        if self.model_backend is not None and self.model_backend.kind != "openai-responses":
            raise ValueError(f"Codex needs a Responses-compatible backend (openai-responses), not {self.model_backend.kind}")
        self._turns: dict[str, dict[str, Any]] = {}

    def cli_version(self) -> str:
        return os.environ.get("BOTMUX_CODEX_CLI_VERSION", "bundled")

    def write_config(self, model: str) -> None:
        self.home.mkdir(parents=True, exist_ok=True)
        (self.home / "config.toml").write_text(render_config(
            model=model, model_region=self.model_region,
            gateway_url=os.environ.get("BOTMUX_GATEWAY_URL", ""), region=os.environ.get("AWS_REGION", ""),
            backend=self.model_backend,
        ), encoding="utf-8")

    def command(self, req: TurnRequest, project: Path, model: str) -> list[str]:
        if not MODEL_RE.match(model):
            raise ValueError("model name is not a plain identifier")
        if req.resume_thread_id is not None and not THREAD_ID_RE.match(req.resume_thread_id):
            raise ValueError("thread id is not a plain identifier")
        cmd = [self.codex_bin, "exec", "--json", "--skip-git-repo-check",
               # Unattended: no approval prompts; the AgentCore instance is the sandbox.
               "--dangerously-bypass-approvals-and-sandbox", "-C", str(project), "-m", model]
        effort = EFFORTS.get(req.reasoning_effort or "")
        if effort:
            cmd += ["-c", f"model_reasoning_effort={_toml(effort)}"]
        if req.resume_thread_id:
            cmd += ["resume", req.resume_thread_id]
        return cmd + ["-"]  # the prompt comes on stdin (no argv length limit)

    def _env(self, req: TurnRequest) -> dict[str, str]:
        env = dict(os.environ)
        # opentelemetry-instrument's sitecustomize must not reach the programs Codex runs.
        env["PYTHONPATH"] = ""
        for key in [k for k in env if k.startswith("OTEL_")]:
            env.pop(key)
        env["CODEX_HOME"] = str(self.home)
        env["BOTMUX_TURN_ID"] = req.turn_id  # the in-container `botmux` command addresses this turn
        if self.model_backend is not None:
            env[PROXY_KEY_ENV] = PLACEHOLDER_KEY
        return env

    async def interrupt(self, turn_id: str) -> bool:
        turn = self._turns.get(turn_id)
        if turn is None or turn["proc"].returncode is not None:
            return False
        turn["interrupted"] = True
        turn["proc"].send_signal(signal.SIGINT)
        return True

    async def run(self, req: TurnRequest, emit: Emit) -> None:
        await sync_registry_skills(self.home, self.workspace, emit)
        project = self.workspace / "project"
        project.mkdir(parents=True, exist_ok=True)
        model = req.model or self.default_model
        self.write_config(model)
        spans = _Spans(req.prompt, model) if trace else None
        mapper = EventMapper(emit, spans)
        mapper.thread_id = req.resume_thread_id
        # argv list, no shell: the executable is fixed by the image and every
        # variable element is validated in command().
        proc = await asyncio.create_subprocess_exec(
            *self.command(req, project, model), cwd=str(project), env=self._env(req),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=MAX_LINE_BYTES,
        )
        turn = {"proc": proc, "interrupted": False}
        self._turns[req.turn_id] = turn
        stderr_tail: list[str] = []
        try:
            proc.stdin.write(req.prompt.encode())
            await proc.stdin.drain()
            proc.stdin.close()
            stderr_task = asyncio.create_task(_tail(proc.stderr, stderr_tail))
            skipped = 0
            async for raw in proc.stdout:
                try:
                    event = json.loads(raw)
                except ValueError:
                    # `codex exec --json` prints one event per line; anything
                    # else is not part of the protocol. Counted and sampled.
                    if skipped == 0:
                        log.warning("codex printed a non-JSON line: %s", raw[:200].decode(errors="replace").rstrip())
                    skipped += 1
                    continue
                if isinstance(event, dict):
                    mapper.feed(event)
            if skipped:
                log.warning("codex printed %d non-JSON line(s) in turn %s", skipped, req.turn_id)
            returncode = await proc.wait()
            await stderr_task
        except asyncio.CancelledError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            raise
        finally:
            self._turns.pop(req.turn_id, None)
        self._finish(mapper, spans, emit, returncode, turn["interrupted"], stderr_tail, model)

    def _finish(self, mapper: EventMapper, spans: Optional[_Spans], emit: Emit, returncode: int,
                interrupted: bool, stderr_tail: list[str], model: str) -> None:
        usage = self.usage.turn_usage(mapper.thread_id, mapper.totals) if mapper.totals is not None else None
        turn_usage = None
        if usage is not None:
            turn_usage = {"in": usage["input_tokens"], "out": usage["output_tokens"],
                          "cacheReadTokens": usage["cached_input_tokens"],
                          "cacheCreateTokens": usage["cache_write_input_tokens"], "model": model}
        if mapper.totals is not None and not interrupted:
            if spans:
                spans.end(mapper.last_message, usage, None)
            emit({"type": "final", "content": mapper.last_message, "usage": turn_usage})
            return
        if interrupted:
            code, status, message = "interrupted", "cancelled", "the turn was interrupted"
        elif mapper.failed:
            code, status, message = "codex_turn_failed", "failed", mapper.failed
        else:
            # Codex's stderr is already in the runtime log ([codex] lines); it
            # can hold paths and command lines, so it is not shown in chat.
            log.warning("codex exited with code %s without finishing the turn; last stderr: %s",
                        returncode, " | ".join(stderr_tail[-3:]) or "-")
            code, status, message = "codex_exited", "failed", \
                f"codex exited with code {returncode} before finishing the turn; see the runtime log"
        if spans:
            spans.end(mapper.last_message, usage, message)
        failure = {"type": "failure", "code": code, "message": _clip(message), "status": status, "retryable": False}
        if turn_usage:
            failure["usage"] = turn_usage
        emit(failure)


async def _tail(stream: asyncio.StreamReader, lines: list[str]) -> None:
    """Keep the last lines for the failure message and copy all of them to the
    container's stderr (the runtime log), where MCP startup errors show up."""
    async for raw in stream:
        text = raw.decode(errors="replace").rstrip()
        if text and not text.startswith("Reading additional input"):
            print(f"[codex] {text}", file=sys.stderr, flush=True)
            lines.append(text)
            del lines[:-STDERR_TAIL_LINES]
