"""Publish a SKILL.md as an approved AWS Agent Registry SKILL record.

    .venv/bin/python infra/registry/publish_skill.py examples/skills/<name>/SKILL.md \
        [--registry-id <id>] [--region ap-northeast-1] [--repository https://github.com/o/r --path skills/x]

The record's name comes from the SKILL.md frontmatter. `--repository/--path`
record where the full skill bundle (scripts/, references/) lives. Re-running
updates the existing record of the same name (a new recordVersion, approved
again) instead of creating a duplicate, which the container sync would see as
two skills with one name.
"""
import argparse
import json
import re
import time
from pathlib import Path

import boto3

CDK_OUTPUTS = Path(__file__).resolve().parents[1] / "cdk" / "outputs.json"


def frontmatter(text):
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        raise SystemExit("SKILL.md needs YAML frontmatter with name and description")
    fields = dict(re.findall(r"^(\w+):\s*(.+)$", m.group(1), re.M))
    if "name" not in fields or "description" not in fields:
        raise SystemExit("frontmatter needs name and description")
    return fields


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("skill_md")
    ap.add_argument("--registry-id")
    ap.add_argument("--region", default="ap-northeast-1")
    ap.add_argument("--repository")
    ap.add_argument("--path")
    ap.add_argument("--approve-record", help="only submit+approve an existing record id")
    a = ap.parse_args()
    registry_id = a.registry_id or json.loads(CDK_OUTPUTS.read_text())["BotmuxAgentCore"]["RegistryId"]
    if a.approve_record:
        ctl = boto3.client("agent-registry-control", region_name=a.region)
        approve(ctl, registry_id, a.approve_record, Path(a.skill_md).parent.name)
        return
    text = Path(a.skill_md).read_text(encoding="utf-8")
    meta = frontmatter(text)

    definition = {}
    if a.repository:
        definition["repository"] = {"url": a.repository, "source": "github"}
        if a.path:
            definition["_meta"] = {"io.botmux/skill": {"path": a.path}}
    skill_descriptor = {"additionalData": {"skillMd": {"data": text}}}
    if definition:
        skill_descriptor.update({"data": json.dumps(definition), "dataSchemaVersion": "0.1.0"})

    ctl = boto3.client("agent-registry-control", region_name=a.region)
    fields = {
        "description": meta["description"][:1000],
        "descriptors": {"agentSkillsDefinition": skill_descriptor},
        "recordVersion": time.strftime("%Y%m%d.%H%M%S"),
    }
    existing = live_record(ctl, registry_id, meta["name"])
    if existing:
        ctl.update_registry_record(
            registryId=registry_id, recordId=existing,
            description={"optionalValue": fields["description"]},
            descriptors=optional(fields["descriptors"], depth=4),
            recordVersion=fields["recordVersion"],
        )
        record_id = existing
    else:
        rec = ctl.create_registry_record(registryId=registry_id, name=meta["name"], recordType="SKILL", **fields)
        record_id = rec["recordArn"].rsplit("/", 1)[1]
    approve(ctl, registry_id, record_id, meta["name"])


def optional(value, depth):
    """Update APIs wrap every field (down to `depth` levels) as {"optionalValue": ...}."""
    if depth == 0 or not isinstance(value, dict):
        return {"optionalValue": value}
    return {"optionalValue": {k: optional(v, depth - 1) for k, v in value.items()}}


def live_record(ctl, registry_id, name):
    """Id of the non-deprecated SKILL record with this name, if any."""
    matches, token = [], None
    while True:
        page = ctl.list_registry_records(registryId=registry_id, **({"nextToken": token} if token else {}))
        matches += [r["recordId"] for r in page.get("registryRecords", [])
                    if r.get("name") == name and r.get("recordType") == "SKILL" and r.get("status") != "DEPRECATED"]
        token = page.get("nextToken")
        if not token:
            break
    if len(matches) > 1:
        raise SystemExit(f"{len(matches)} live records named {name}: {matches}; deprecate the extras first")
    return matches[0] if matches else None


def approve(ctl, registry_id, record_id, name):
    for _ in range(30):
        status = ctl.get_registry_record(registryId=registry_id, recordId=record_id)["status"]
        if status not in ("CREATING", "UPDATING"):
            break
        time.sleep(2)
    if status == "DRAFT":
        ctl.submit_registry_record_for_approval(registryId=registry_id, recordId=record_id)
    ctl.update_registry_record_status(registryId=registry_id, recordId=record_id, status="APPROVED",
                                      statusReason="published by infra/registry/publish_skill.py")
    print(json.dumps({"recordId": record_id, "name": name, "status": "APPROVED"}))


if __name__ == "__main__":
    main()
