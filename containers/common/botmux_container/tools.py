"""Bridge between the in-container `botmux` shim and the remote-runner protocol.

The shim (bin/botmux) connects to a Unix socket, sends one JSON request and
waits for one JSON reply. The bridge appends the request to the active turn's
event log as an `outbound` or `session_tool` event; the provider turns it into
the protocol's `outbound_message` / `session_tool`, botmux executes it with its
normal routing and authorization, and the result comes back through the
`tool_result` op, which resolves the shim's pending request.

Some kinds never leave the container: `git_credential` (from the git
credential helper) is answered by a local handler.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import uuid
from typing import Any, Awaitable, Callable, Optional

log = logging.getLogger("botmux_container.tools")

SOCKET_PATH = os.environ.get("BOTMUX_TOOL_SOCKET", "/tmp/botmux-tool.sock")
RESULT_TIMEOUT_S = 180


class ToolBridge:
    def __init__(self, active_turn: Callable[[str], Optional[Callable[[dict[str, Any]], None]]],
                 socket_path: str = SOCKET_PATH,
                 local: Optional[dict[str, Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]]] = None):
        """`active_turn(turn_id)` returns the turn's emit function, or None.
        `local` maps request kinds answered inside the container to handlers."""
        self._active_turn = active_turn
        self._local = local or {}
        self.socket_path = socket_path
        self._pending: dict[tuple[str, str], asyncio.Future] = {}
        self._server: Optional[asyncio.AbstractServer] = None

    async def start(self) -> None:
        if os.path.exists(self.socket_path):
            os.unlink(self.socket_path)
        self._server = await asyncio.start_unix_server(self._serve, path=self.socket_path)
        os.chmod(self.socket_path, 0o600)

    async def stop(self) -> None:
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    def resolve(self, turn_id: str, operation_id: str, result: Any) -> bool:
        future = self._pending.get((turn_id, operation_id))
        if future is None or future.done():
            return False
        future.set_result(result)
        return True

    async def request(self, turn_id: str, kind: str, body: dict[str, Any]) -> dict[str, Any]:
        emit = self._active_turn(turn_id)
        if emit is None:
            return {"outcome": "rejected", "code": "no_active_turn", "message": f"turn {turn_id} is not running"}
        operation_id = f"{kind}-{uuid.uuid4().hex[:12]}"
        future = asyncio.get_running_loop().create_future()
        self._pending[(turn_id, operation_id)] = future
        try:
            emit({"type": kind, "operationId": operation_id, **body})
            return await asyncio.wait_for(future, timeout=RESULT_TIMEOUT_S)
        except asyncio.TimeoutError:
            return {"outcome": "unknown", "code": "result_timeout", "message": "botmux did not answer in time"}
        finally:
            self._pending.pop((turn_id, operation_id), None)

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            line = await reader.readline()
            req = json.loads(line or b"{}")
            kind = req.get("kind")
            turn_id = req.get("turnId")
            if kind in self._local and isinstance(turn_id, str) and isinstance(req.get("body"), dict):
                reply = await self._local[kind](req["body"]) if self._active_turn(turn_id) else {
                    "outcome": "rejected", "code": "no_active_turn", "message": f"turn {turn_id} is not running"}
            elif kind not in ("outbound", "session_tool") or not isinstance(turn_id, str) or not isinstance(req.get("body"), dict):
                reply = {"outcome": "rejected", "code": "bad_request", "message": "kind, turnId and body are required"}
            else:
                reply = await self.request(turn_id, kind, req["body"])
        except Exception as e:  # noqa: BLE001 - the shim must always get an answer
            log.exception("tool request failed")
            # The reply reaches the CLI (and possibly chat): class name only, details in the log.
            reply = {"outcome": "unknown", "code": "bridge_error",
                     "message": f"tool request failed ({type(e).__name__}); see the runtime log"}
        writer.write((json.dumps(reply, ensure_ascii=False) + "\n").encode())
        await writer.drain()
        writer.close()
