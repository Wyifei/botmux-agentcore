"""Run a shell command inside a spike session (InvokeAgentRuntimeCommand).

    .venv/bin/python infra/spike/exec.py <sessionId> "<command>"
"""
import json
import sys
from pathlib import Path

import boto3

STATE = json.loads((Path(__file__).parent / "state.json").read_text())
# SPIKE_RUNTIME selects the runtimeArn<suffix> entry in state.json (default: Main).
RUNTIME_ARN = STATE["runtimeArn" + __import__("os").environ.get("SPIKE_RUNTIME", "Main")]
c = boto3.client("bedrock-agentcore", region_name=STATE["region"])
resp = c.invoke_agent_runtime_command(
    agentRuntimeArn=RUNTIME_ARN, runtimeSessionId=sys.argv[1], qualifier="DEFAULT",
    contentType="application/json", accept="application/vnd.amazon.eventstream",
    body={"command": sys.argv[2], "timeout": 60})
for event in resp["stream"]:
    chunk = event.get("chunk") or {}
    for key in ("contentDelta", "contentStart", "contentStop"):
        part = chunk.get(key)
        if part:
            if key == "contentDelta":
                sys.stdout.write(part.get("stdout", "") or "")
                sys.stderr.write(part.get("stderr", "") or "")
            elif key == "contentStop":
                print(f"\n[exit {part.get('exitCode')} {part.get('status', '')}]")
    if not chunk:
        print(event)
