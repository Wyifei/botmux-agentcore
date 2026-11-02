"""The `/invocations` op dispatcher shared by every agent container.

Ops (see docs/container-api.md): hello, start_turn, poll, cancel_turn, status,
tool_result, and for the provider's Web terminal inject_input / interrupt_turn.
A turn runs as a background asyncio task; its events go to the per-turn
EventLog on the session workspace, and the provider pulls them with `poll`.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional, Protocol

from .eventlog import TURN_ID_RE, EventLog
from .repo import TokenFetcher, ensure_cloned, git_read_provider
from .tools import ToolBridge

log = logging.getLogger("botmux_container")

SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
ATTACHMENT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
MAX_INJECT_CHARS = 8000
INTERRUPT_GRACE_S = 10

Emit = Callable[[dict[str, Any]], None]


@dataclass
class TurnRequest:
    turn_id: str
    prompt: str
    resume_thread_id: Optional[str] = None
    model: Optional[str] = None
    reasoning_effort: Optional[str] = None
    attachments: list[Path] = field(default_factory=list)
    caller: dict[str, Any] = field(default_factory=dict)
    runtime_session_id: Optional[str] = None


class TurnDriver(Protocol):
    agent_kind: str

    def cli_version(self) -> str: ...

    async def run(self, req: TurnRequest, emit: Emit) -> None:
        """Run one turn. Must emit exactly one `final` or raise."""

    async def inject(self, turn_id: str, text: str) -> bool:
        """Queue a user message into the running turn; False if it no longer accepts input."""

    async def interrupt(self, turn_id: str) -> bool:
        """Stop the running turn cleanly (it then ends with a cancelled failure)."""


class OpError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class Service:
    def __init__(
        self,
        workspace: Path,
        driver: TurnDriver,
        on_task_start: Callable[["TurnRequest"], Any] = lambda _req: None,
        on_task_end: Callable[[Any, Optional[dict[str, Any]]], None] = lambda _token, _terminal: None,
    ):
        self.workspace = workspace
        self.driver = driver
        self.boot_id = uuid.uuid4().hex
        self._on_task_start = on_task_start
        self._on_task_end = on_task_end
        self._tasks: dict[str, asyncio.Task] = {}
        self._emitters: dict[str, Emit] = {}
        # Token fetcher of the latest invocation: the workload access token it
        # wraps is minted per invocation, and polls keep it fresh during a turn.
        self._fetch_token: Optional[TokenFetcher] = None
        self.tools = ToolBridge(self._emitters.get, local={"git_credential": self._git_credential})

    # ── paths ────────────────────────────────────────────────────────────
    @property
    def _meta_dir(self) -> Path:
        return self.workspace / ".botmux"

    @property
    def _marker(self) -> Path:
        return self._meta_dir / "session.json"

    @property
    def _turns_root(self) -> Path:
        return self._meta_dir / "turns"

    @property
    def _thread_file(self) -> Path:
        return self._meta_dir / "thread.json"

    # ── dispatch ─────────────────────────────────────────────────────────
    async def handle(
        self,
        payload: Any,
        runtime_session_id: Optional[str] = None,
        fetch_token: Optional[TokenFetcher] = None,
    ) -> dict[str, Any]:
        if not isinstance(payload, dict) or not isinstance(payload.get("op"), str):
            return _error("bad_request", "payload must be an object with a string `op`")
        op = payload["op"]
        handler: Optional[Callable[..., Awaitable[dict[str, Any]]]] = {
            "hello": self._hello,
            "start_turn": self._start_turn,
            "poll": self._poll,
            "cancel_turn": self._cancel_turn,
            "status": self._status,
            "tool_result": self._tool_result,
            "inject_input": self._inject_input,
            "interrupt_turn": self._interrupt_turn,
        }.get(op)
        if handler is None:
            return _error("unsupported_op", f"unsupported op: {op}")
        if fetch_token is not None:
            self._fetch_token = fetch_token
        try:
            result = await handler(payload, {"runtime_session_id": runtime_session_id, "fetch_token": fetch_token})
        except OpError as e:
            return _error(e.code, e.message)
        except Exception as e:  # noqa: BLE001 - the caller needs a structured error, not a 500
            # The full exception is in the runtime log; the response says only what kind it was.
            log.exception("op %s failed", op)
            return _error("internal_error", f"op {op} failed ({type(e).__name__}); see the runtime log")
        return {"ok": True, "bootId": self.boot_id, **result}

    async def api_key(self, provider_name: str) -> str:
        """An API key from AgentCore Identity, with the latest invocation's
        workload access token (the model proxy's backend key)."""
        if self._fetch_token is None:
            raise RuntimeError("no workload access token yet")
        return await self._fetch_token(provider_name)

    async def _git_credential(self, body: dict[str, Any]) -> dict[str, Any]:
        """Read-only GitHub token for the git credential helper (bin/git-credential-botmux)."""
        if body.get("protocol") != "https" or body.get("host") != "github.com":
            return {"outcome": "rejected", "code": "unsupported_host", "message": "only https://github.com is served"}
        if self._fetch_token is None:
            return {"outcome": "rejected", "code": "no_token", "message": "no workload access token yet"}
        try:
            token = await self._fetch_token(git_read_provider())
        except Exception as e:  # noqa: BLE001 - git just sees no credential
            log.warning("git credential fetch failed: %s: %s", type(e).__name__, e)
            return {"outcome": "failed", "code": "token_fetch_failed", "message": f"token fetch failed ({type(e).__name__})"}
        return {"outcome": "completed", "username": "x-access-token", "password": token}

    # ── ops ──────────────────────────────────────────────────────────────
    async def _hello(self, p: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        botmux_session_id = p.get("botmuxSessionId")
        if not isinstance(botmux_session_id, str) or not SESSION_ID_RE.match(botmux_session_id):
            raise OpError("bad_request", "botmuxSessionId is required")
        expect_existing = p.get("expectExisting") is True
        workspace_state = self._check_marker(botmux_session_id, expect_existing)
        result = {
            "agentKind": self.driver.agent_kind,
            "cliVersion": self.driver.cli_version(),
            "workspace": workspace_state,
        }
        if workspace_state != "lost" and p.get("repository") is not None:
            # Never clone into a volume that is not this session's.
            result["repository"] = await ensure_cloned(self.workspace / "project", p["repository"], ctx["fetch_token"])
        return result

    def _check_marker(self, botmux_session_id: str, expect_existing: bool) -> str:
        if self._marker.exists():
            try:
                recorded = json.loads(self._marker.read_text(encoding="utf-8")).get("botmuxSessionId")
            except ValueError:
                recorded = None
            return "matched" if recorded == botmux_session_id else "lost"
        if expect_existing:
            # A resume found an empty volume: never adopt it as the old session.
            return "lost"
        self._meta_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._marker.with_suffix(".tmp")
        tmp.write_text(json.dumps({"botmuxSessionId": botmux_session_id, "createdAt": time.time()}), encoding="utf-8")
        tmp.replace(self._marker)
        return "created"

    async def _start_turn(self, p: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        runtime_session_id = ctx["runtime_session_id"]
        turn_id = p.get("turnId")
        prompt = p.get("prompt")
        if not isinstance(turn_id, str) or not TURN_ID_RE.match(turn_id):
            raise OpError("bad_request", "turnId is invalid")
        if not isinstance(prompt, str) or not prompt:
            raise OpError("bad_request", "prompt is required")
        if not self._marker.exists():
            raise OpError("workspace_not_initialized", "call hello before start_turn")
        # Validate everything before any state is written, so a rejected
        # request never leaves a turn directory without a running task.
        attachments = _decode_attachments(p.get("attachments"))
        elog = EventLog(self._turns_root, turn_id)
        if elog.exists():
            # Idempotent re-submission (provider retry after a lost response).
            return {"accepted": True, "duplicate": True}
        active = self._active_turn_id()
        if active is not None:
            raise OpError("busy", f"turn {active} is still running")
        self._turns_root.mkdir(parents=True, exist_ok=True)
        elog.create()
        req = TurnRequest(
            turn_id=turn_id,
            prompt=prompt,
            resume_thread_id=_opt_str(p.get("resumeThreadId")),
            model=_opt_str(p.get("model")),
            reasoning_effort=_opt_str(p.get("reasoningEffort")),
            attachments=self._write_attachments(turn_id, attachments),
            caller=p.get("caller") if isinstance(p.get("caller"), dict) else {},
            runtime_session_id=runtime_session_id,
        )
        self._tasks[turn_id] = asyncio.create_task(self._run_turn(req, elog))
        return {"accepted": True, "duplicate": False}

    def _write_attachments(self, turn_id: str, attachments: list[tuple[str, bytes]]) -> list[Path]:
        if not attachments:
            return []
        target = self._meta_dir / "attachments" / turn_id
        target.mkdir(parents=True, exist_ok=True)
        out: list[Path] = []
        for name, blob in attachments:
            path = target / name
            path.write_bytes(blob)
            out.append(path)
        return out

    async def _run_turn(self, req: TurnRequest, elog: EventLog) -> None:
        # Runs inside the turn's own task, so context set here (e.g. OTel
        # baggage) scopes to this turn only.
        token = self._on_task_start(req)
        finished = False
        terminal: Optional[dict[str, Any]] = None

        def emit(event: dict[str, Any]) -> None:
            nonlocal finished, terminal
            if finished:
                return
            if event.get("type") == "thread" and isinstance(event.get("threadId"), str):
                self._thread_file.write_text(json.dumps({"threadId": event["threadId"]}), encoding="utf-8")
            elog.append(event)
            if event.get("type") in ("final", "failure"):
                finished = True
                terminal = event

        self._emitters[req.turn_id] = emit
        try:
            await self.driver.run(req, emit)
            if not finished:
                emit({"type": "failure", "code": "no_final", "message": "driver ended without a final event",
                      "status": "failed", "retryable": False})
        except asyncio.CancelledError:
            emit({"type": "failure", "code": "cancelled", "message": "turn cancelled",
                  "status": "cancelled", "retryable": False})
        except Exception as e:  # noqa: BLE001 - every driver failure must reach the poller
            # Shown to the user in chat: no exception text (it can carry ARNs,
            # paths or command lines); operators find it by turn id in the log.
            log.exception("turn %s failed", req.turn_id)
            emit({"type": "failure", "code": "driver_error",
                  "message": f"the agent failed ({type(e).__name__}); see the runtime log for turn {req.turn_id}",
                  "status": "failed", "retryable": False})
        finally:
            self._emitters.pop(req.turn_id, None)
            elog.mark_done()
            self._tasks.pop(req.turn_id, None)
            self._on_task_end(token, terminal)

    async def _poll(self, p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        turn_id = p.get("turnId")
        since = p.get("sinceSeq", 0)
        if not isinstance(turn_id, str) or not TURN_ID_RE.match(turn_id):
            raise OpError("bad_request", "turnId is invalid")
        if not isinstance(since, int) or since < 0:
            raise OpError("bad_request", "sinceSeq must be a non-negative integer")
        elog = EventLog(self._turns_root, turn_id)
        if not elog.exists():
            raise OpError("unknown_turn", f"turn {turn_id} does not exist")
        if not elog.is_done() and turn_id not in self._tasks:
            # The turn was running in a previous container process (instance
            # replaced or restarted). Its outcome is unknown, never success.
            elog.append({"type": "failure", "code": "instance_restarted",
                         "message": "the instance running this turn was replaced",
                         "status": "ambiguous", "retryable": False})
            elog.mark_done()
        events = elog.read_since(since)
        done = elog.is_done() and (not events or events[-1]["seq"] >= _done_seq(elog))
        return {"events": events, "done": done}

    async def _cancel_turn(self, p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        turn_id = p.get("turnId")
        task = self._tasks.get(turn_id) if isinstance(turn_id, str) else None
        if task is None:
            return {"cancelled": False}
        # A clean interrupt first (the CLI stops the step and the turn ends with
        # its own cancelled failure); cancel the task if that does not settle.
        if await self._try_interrupt(turn_id):
            with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(task), timeout=INTERRUPT_GRACE_S)
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(task), timeout=10)
        return {"cancelled": True}

    async def _inject_input(self, p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        turn_id, text = p.get("turnId"), p.get("text")
        if not isinstance(turn_id, str) or not isinstance(text, str) or not text.strip():
            raise OpError("bad_request", "turnId and a non-empty text are required")
        if len(text) > MAX_INJECT_CHARS:
            raise OpError("bad_request", f"text is longer than {MAX_INJECT_CHARS} characters")
        emit = self._emitters.get(turn_id)
        inject = getattr(self.driver, "inject", None)
        if emit is None or inject is None:
            raise OpError("not_accepting_input", f"turn {turn_id} is not running")
        if not await inject(turn_id, text):
            raise OpError("not_accepting_input", f"turn {turn_id} is ending")
        emit({"type": "progress", "text": f"↳ 用户插话：{text}"})
        return {"injected": True}

    async def _interrupt_turn(self, p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        turn_id = p.get("turnId")
        if not isinstance(turn_id, str):
            raise OpError("bad_request", "turnId is required")
        return {"interrupted": await self._try_interrupt(turn_id)}

    async def _try_interrupt(self, turn_id: str) -> bool:
        interrupt = getattr(self.driver, "interrupt", None)
        if turn_id not in self._emitters or interrupt is None:
            return False
        try:
            return bool(await interrupt(turn_id))
        except Exception:  # noqa: BLE001 - the caller falls back to cancelling
            log.exception("interrupt of turn %s failed", turn_id)
            return False

    async def _status(self, _p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        thread_id = None
        if self._thread_file.exists():
            try:
                thread_id = json.loads(self._thread_file.read_text(encoding="utf-8")).get("threadId")
            except ValueError:
                thread_id = None
        return {"activeTurnId": self._active_turn_id(), "lastThreadId": thread_id}

    async def _tool_result(self, p: dict[str, Any], _ctx: dict[str, Any]) -> dict[str, Any]:
        turn_id, operation_id = p.get("turnId"), p.get("operationId")
        if not isinstance(turn_id, str) or not isinstance(operation_id, str) or "result" not in p:
            raise OpError("bad_request", "turnId, operationId and result are required")
        return {"resolved": self.tools.resolve(turn_id, operation_id, p["result"])}

    def _active_turn_id(self) -> Optional[str]:
        for turn_id, task in self._tasks.items():
            if not task.done():
                return turn_id
        return None


def _decode_attachments(raw: Any) -> list[tuple[str, bytes]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise OpError("bad_request", "attachments must be a list")
    out: list[tuple[str, bytes]] = []
    total = 0
    for item in raw:
        name = item.get("name") if isinstance(item, dict) else None
        data = item.get("dataBase64") if isinstance(item, dict) else None
        if not isinstance(name, str) or not ATTACHMENT_NAME_RE.match(name) or name.startswith(".") \
                or not isinstance(data, str):
            raise OpError("bad_request", "attachment needs a safe name and dataBase64")
        try:
            blob = base64.b64decode(data, validate=True)
        except ValueError as e:
            raise OpError("bad_request", "attachment dataBase64 is not valid base64") from e
        total += len(blob)
        if total > MAX_ATTACHMENT_BYTES:
            raise OpError("bad_request", "attachments exceed the size limit")
        out.append((name, blob))
    return out


def _done_seq(elog: EventLog) -> int:
    try:
        return int(elog.done_path.read_text(encoding="utf-8") or 0)
    except (OSError, ValueError):
        return 0


def _opt_str(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}
