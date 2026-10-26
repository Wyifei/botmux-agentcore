"""S3: on-demand AgentCore Evaluation of one spike session.

    .venv/bin/python infra/spike/evaluate.py <sessionId> [evaluatorId ...]
"""
import json
import sys
import time
from pathlib import Path

import boto3

STATE = json.loads((Path(__file__).parent / "state.json").read_text())
R = STATE["region"]
logs = boto3.client("logs", region_name=R)
dp = boto3.client("bedrock-agentcore", region_name=R)


def query(group: str, session_id: str) -> list[dict]:
    q = ("fields @timestamp, @message | filter ispresent(scope.name) and ispresent(attributes.session.id)"
         f' | filter attributes.session.id = "{session_id}" | sort @timestamp asc | limit 1000')
    now = int(time.time())
    qid = logs.start_query(logGroupName=group, startTime=now - 6 * 3600, endTime=now, queryString=q)["queryId"]
    while (res := logs.get_query_results(queryId=qid))["status"] not in ("Complete", "Failed", "Cancelled"):
        time.sleep(1)
    return [json.loads(f["value"]) for row in res["results"] for f in row
            if f["field"] == "@message" and f["value"].strip().startswith("{")]


def main() -> None:
    session_id = sys.argv[1]
    evaluators = sys.argv[2:] or ["Builtin.Helpfulness", "Builtin.GoalSuccessRate", "Builtin.ToolSelectionAccuracy"]
    group = f"/aws/bedrock-agentcore/runtimes/{STATE['runtimeIdMain']}-DEFAULT"
    spans = query(group, session_id) + query("aws/spans", session_id)
    print(f"spans: {len(spans)}")
    for evaluator in evaluators:
        resp = dp.evaluate(evaluatorId=evaluator, evaluationInput={"sessionSpans": spans})
        for r in resp["evaluationResults"]:
            ctx = r.get("context", {}).get("spanContext", {})
            where = ctx.get("spanId") or ctx.get("traceId") or ctx.get("sessionId")
            if "errorCode" in r:
                print(f"{evaluator} [{where}] ERROR {r['errorCode']}: {r.get('errorMessage', '')[:200]}")
            else:
                print(f"{evaluator} [{where}] {r.get('value')} {r.get('label')} — {r.get('explanation', '')[:160]}")


if __name__ == "__main__":
    main()
