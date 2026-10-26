"""Phase 0 spike client: drive the container API on AgentCore and time it.

    .venv/bin/python infra/spike/invoke.py hello <sessionId> [--expect-existing]
    .venv/bin/python infra/spike/invoke.py turn <sessionId> <turnId> "<prompt>" [--resume <threadId>]
    .venv/bin/python infra/spike/invoke.py status <sessionId>
    .venv/bin/python infra/spike/invoke.py stop <sessionId>

<sessionId> is the AgentCore runtimeSessionId (>= 33 chars). Every call prints
its wall-clock latency, which is what S1 (cold start) measures.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import boto3
from botocore.config import Config

STATE = json.loads((Path(__file__).parent / "state.json").read_text())
# SPIKE_RUNTIME selects the runtimeArn<suffix> entry in state.json (default: Main).
RUNTIME_ARN = STATE["runtimeArn" + __import__("os").environ.get("SPIKE_RUNTIME", "Main")]
client = boto3.client(
    "bedrock-agentcore",
    region_name=STATE["region"],
    config=Config(read_timeout=900, connect_timeout=30, retries={"max_attempts": 0}),
)


def call(session_id: str, payload: dict) -> tuple[dict, float]:
    started = time.monotonic()
    resp = client.invoke_agent_runtime(
        agentRuntimeArn=RUNTIME_ARN,
        runtimeSessionId=session_id,
        qualifier="DEFAULT",
        contentType="application/json",
        accept="application/json",
        payload=json.dumps(payload).encode(),
    )
    body = json.loads(resp["response"].read())
    return body, time.monotonic() - started


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("op", choices=["hello", "turn", "status", "stop"])
    ap.add_argument("session")
    ap.add_argument("turn_id", nargs="?")
    ap.add_argument("prompt", nargs="?")
    ap.add_argument("--expect-existing", action="store_true")
    ap.add_argument("--resume")
    ap.add_argument("--botmux-session", default="spike-botmux-1")
    a = ap.parse_args()

    if a.op == "stop":
        started = time.monotonic()
        client.stop_runtime_session(agentRuntimeArn=RUNTIME_ARN, runtimeSessionId=a.session,
                                    qualifier="DEFAULT")
        print(f"stop: {time.monotonic() - started:.1f}s")
        return
    if a.op == "hello":
        body, dt = call(a.session, {"op": "hello", "botmuxSessionId": a.botmux_session,
                                    "expectExisting": a.expect_existing})
        print(f"hello: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
        return
    if a.op == "status":
        body, dt = call(a.session, {"op": "status"})
        print(f"status: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
        return

    body, dt = call(a.session, {"op": "start_turn", "turnId": a.turn_id, "prompt": a.prompt,
                                "resumeThreadId": a.resume})
    print(f"start_turn: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
    if not body.get("ok"):
        sys.exit(1)
    since, began = 0, time.monotonic()
    while True:
        body, _ = call(a.session, {"op": "poll", "turnId": a.turn_id, "sinceSeq": since})
        for e in body.get("events", []):
            since = e["seq"]
            rest = {k: v for k, v in e.items() if k not in ("seq", "ts", "type")}
            print(f"  [{e['seq']}] {e['type']} {json.dumps(rest, ensure_ascii=False)[:300]}")
        if body.get("done"):
            break
        time.sleep(2)
    print(f"turn total: {time.monotonic() - began:.1f}s")


if __name__ == "__main__":
    main()
