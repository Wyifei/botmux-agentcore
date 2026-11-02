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
import os
import sys
import time
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

STATE = json.loads((Path(__file__).parent / "state.json").read_text())
# SPIKE_RUNTIME selects the runtimeArn<suffix> entry in state.json (default: Main).
RUNTIME_ARN = STATE["runtimeArn" + os.environ.get("SPIKE_RUNTIME", "Main")]
# Timed calls (hello, start_turn, stop) run without SDK retries: they measure
# cold-start latency, which a silent retry would distort.
client = boto3.client(
    "bedrock-agentcore",
    region_name=STATE["region"],
    config=Config(read_timeout=900, connect_timeout=30, retries={"max_attempts": 0}),
)
# Polling is idempotent and only needs to be reliable: SDK retries on.
poll_client = boto3.client(
    "bedrock-agentcore",
    region_name=STATE["region"],
    config=Config(read_timeout=120, connect_timeout=30, retries={"mode": "standard", "max_attempts": 4}),
)
POLL_ATTEMPTS = 5


def call(session_id: str, payload: dict, api=None) -> tuple[dict, float]:
    started = time.monotonic()
    resp = (api or client).invoke_agent_runtime(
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
    parser = argparse.ArgumentParser()
    parser.add_argument("op", choices=["hello", "turn", "status", "stop"])
    parser.add_argument("session")
    parser.add_argument("turn_id", nargs="?")
    parser.add_argument("prompt", nargs="?")
    parser.add_argument("--expect-existing", action="store_true")
    parser.add_argument("--resume")
    parser.add_argument("--botmux-session", default="spike-botmux-1")
    args = parser.parse_args()

    if args.op == "stop":
        started = time.monotonic()
        client.stop_runtime_session(agentRuntimeArn=RUNTIME_ARN, runtimeSessionId=args.session,
                                    qualifier="DEFAULT")
        print(f"stop: {time.monotonic() - started:.1f}s")
        return
    if args.op == "hello":
        body, dt = call(args.session, {"op": "hello", "botmuxSessionId": args.botmux_session,
                                    "expectExisting": args.expect_existing})
        print(f"hello: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
        return
    if args.op == "status":
        body, dt = call(args.session, {"op": "status"})
        print(f"status: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
        return

    body, dt = call(args.session, {"op": "start_turn", "turnId": args.turn_id, "prompt": args.prompt,
                                "resumeThreadId": args.resume})
    print(f"start_turn: {dt:.1f}s {json.dumps(body, ensure_ascii=False)}")
    if not body.get("ok"):
        sys.exit(1)
    since, began = 0, time.monotonic()
    while True:
        body = poll(args.session, args.turn_id, since)
        for e in body.get("events", []):
            since = e["seq"]
            rest = {k: v for k, v in e.items() if k not in ("seq", "ts", "type")}
            print(f"  [{e['seq']}] {e['type']} {json.dumps(rest, ensure_ascii=False)[:300]}")
        if body.get("done"):
            break
        time.sleep(2)
    print(f"turn total: {time.monotonic() - began:.1f}s")


def poll(session_id: str, turn_id: str, since: int) -> dict:
    """One poll, retried with backoff on transient errors (bounded)."""
    for attempt in range(1, POLL_ATTEMPTS + 1):
        try:
            body, _ = call(session_id, {"op": "poll", "turnId": turn_id, "sinceSeq": since}, api=poll_client)
            return body
        except (ClientError, BotoCoreError) as e:
            if attempt == POLL_ATTEMPTS:
                raise
            print(f"  poll failed ({type(e).__name__}), retry {attempt}/{POLL_ATTEMPTS - 1}", file=sys.stderr)
            time.sleep(min(2 ** attempt, 20))
    raise AssertionError("unreachable")


if __name__ == "__main__":
    main()
