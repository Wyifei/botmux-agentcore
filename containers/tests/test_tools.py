import asyncio
import base64
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "common"))

from botmux_container.tools import ToolBridge  # noqa: E402

SHIM = ROOT / "common" / "bin" / "botmux"


async def run_shim(socket_path, *args, turn_id="om_1", stdin=None):
    # Test harness: runs this repo's own shim with the test interpreter and
    # test-chosen arguments (argv list, no shell).
    proc = await asyncio.create_subprocess_exec(
        sys.executable, str(SHIM), *args,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env={**os.environ, "BOTMUX_TOOL_SOCKET": socket_path, "BOTMUX_TURN_ID": turn_id},
    )
    out, err = await proc.communicate(stdin)
    return proc.returncode, out.decode(), err.decode()


def with_bridge(scenario):
    async def main():
        events = []
        sock = os.path.join(tempfile.mkdtemp(), "t.sock")
        bridge = ToolBridge({"om_1": events.append}.get, socket_path=sock)
        await bridge.start()
        try:
            return await scenario(bridge, sock, events)
        finally:
            await bridge.stop()
    return asyncio.run(main())


def answer(bridge, events, result, kind):
    async def responder():
        while not events:
            await asyncio.sleep(0.01)
        assert events[-1]["type"] == kind
        bridge.resolve("om_1", events[-1]["operationId"], result)
    return asyncio.ensure_future(responder())


def test_send_with_image_round_trip(tmp_path):
    img = tmp_path / "Chart 1.png"
    img.write_bytes(b"\x89PNG data")

    async def scenario(bridge, sock, events):
        task = answer(bridge, events, {"outcome": "delivered", "messageId": "om_x"}, "outbound")
        code, out, _ = await run_shim(sock, "send", "进度 50%", "--images", str(img), "--mention", "requester")
        await task
        return code, out, events

    code, out, events = with_bridge(scenario)
    assert code == 0 and "om_x" in out
    msg = events[0]["message"]
    assert msg["content"] == "进度 50%" and msg["responseKind"] == "progress" and msg["mention"] == "requester"
    assert msg["images"][0]["name"] == "1-Chart_1.png"
    assert base64.b64decode(msg["images"][0]["dataBase64"]) == b"\x89PNG data"


def test_history_prints_stdout_and_exit_code():
    async def scenario(bridge, sock, events):
        task = answer(bridge, events, {"outcome": "completed", "exitCode": 0, "stdout": "msg list\n", "stderr": ""}, "session_tool")
        code, out, _ = await run_shim(sock, "history", "--limit", "5", "--scope", "thread")
        await task
        return code, out, events

    code, out, events = with_bridge(scenario)
    assert code == 0 and out == "msg list\n"
    assert events[0]["request"] == {"tool": "history", "limit": 5, "scope": "thread"}


def test_rejection_is_a_nonzero_exit():
    async def scenario(bridge, sock, events):
        task = answer(bridge, events, {"outcome": "rejected", "code": "not_authorized", "message": "no"}, "session_tool")
        code, _, err = await run_shim(sock, "schedule", "remove", "abcd1234")
        await task
        return code, err, events

    code, err, events = with_bridge(scenario)
    assert code == 1 and "not_authorized" in err
    assert events[0]["request"] == {"tool": "schedule.remove", "taskId": "abcd1234"}


def test_unknown_turn_is_rejected_without_emitting():
    async def scenario(bridge, sock, events):
        return (await run_shim(sock, "send", "hi", turn_id="om_other")), events

    (code, _, err), events = with_bridge(scenario)
    assert code == 1 and "no_active_turn" in err and events == []


HELPER = ROOT / "common" / "bin" / "git-credential-botmux"


async def run_helper(socket_path, stdin, turn_id="om_1"):
    # Test harness: runs this repo's git credential helper (argv list, no shell).
    proc = await asyncio.create_subprocess_exec(
        sys.executable, str(HELPER), "get",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env={**os.environ, "BOTMUX_TOOL_SOCKET": socket_path, "BOTMUX_TURN_ID": turn_id},
    )
    out, err = await proc.communicate(stdin.encode())
    return proc.returncode, out.decode(), err.decode()


def test_git_credential_helper_is_answered_locally_and_only_during_a_turn():
    async def main():
        events, asked = [], []
        sock = os.path.join(tempfile.mkdtemp(), "t.sock")

        async def credential(body):
            asked.append(body)
            return {"outcome": "completed", "username": "x-access-token", "password": "ro-token"}

        bridge = ToolBridge({"om_1": events.append}.get, socket_path=sock, local={"git_credential": credential})
        await bridge.start()
        try:
            ok = await run_helper(sock, "protocol=https\nhost=github.com\npath=o/r.git\n")
            other_turn = await run_helper(sock, "protocol=https\nhost=github.com\n", turn_id="om_2")
        finally:
            await bridge.stop()
        return ok, other_turn, events, asked

    ok, other_turn, events, asked = asyncio.run(main())
    assert ok[1] == "username=x-access-token\npassword=ro-token\n"
    assert asked == [{"protocol": "https", "host": "github.com"}]
    assert events == [], "credentials must never enter the turn's event log"
    assert other_turn[1] == "" and "no_active_turn" in other_turn[2]


def test_bridge_errors_reach_the_cli_as_class_names_only(caplog):
    def broken_emit(_event):
        raise RuntimeError("AccessDenied on arn:aws:bedrock-agentcore:region:123:runtime/x")

    async def main():
        sock = os.path.join(tempfile.mkdtemp(), "t.sock")
        bridge = ToolBridge({"om_1": broken_emit}.get, socket_path=sock)
        await bridge.start()
        try:
            return await run_shim(sock, "send", "hi")
        finally:
            await bridge.stop()

    code, out, err = asyncio.run(main())
    assert code != 0
    assert "RuntimeError" in out + err
    assert "AccessDenied" not in out + err and "arn:" not in out + err
    assert "AccessDenied" in caplog.text
