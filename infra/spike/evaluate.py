"""S3: on-demand AgentCore Evaluation of one spike session.

    .venv/bin/python infra/spike/evaluate.py <sessionId> [evaluatorId ...]
"""
import json
import sys
import time
from pathlib import Path

import boto3

STATE = json.loads((Path(__file__).parent / "state.json").read_text())
REGION = STATE["region"]
logs_client = boto3.client("logs", region_name=REGION)
agentcore_client = boto3.client("bedrock-agentcore", region_name=REGION)


def query(group: str, session_id: str) -> list[dict]:
    query_string = ("fields @timestamp, @message | filter ispresent(scope.name) and ispresent(attributes.session.id)"
         f' | filter attributes.session.id = "{session_id}" | sort @timestamp asc | limit 1000')
    now = int(time.time())
    query_id = logs_client.start_query(logGroupName=group, startTime=now - 6 * 3600, endTime=now,
                                       queryString=query_string)["queryId"]
    while (res := logs_client.get_query_results(queryId=query_id))["status"] not in ("Complete", "Failed", "Cancelled"):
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
        resp = agentcore_client.evaluate(evaluatorId=evaluator, evaluationInput={"sessionSpans": spans})
        for result in resp["evaluationResults"]:
            ctx = result.get("context", {}).get("spanContext", {})
            where = ctx.get("spanId") or ctx.get("traceId") or ctx.get("sessionId")
            if "errorCode" in result:
                print(f"{evaluator} [{where}] ERROR {result['errorCode']}: {result.get('errorMessage', '')[:200]}")
            else:
                print(f"{evaluator} [{where}] {result.get('value')} {result.get('label')} — {result.get('explanation', '')[:160]}")


if __name__ == "__main__":
    main()
