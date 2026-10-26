"""Publish a SKILL.md as an approved AWS Agent Registry SKILL record.

    .venv/bin/python infra/registry/publish_skill.py examples/skills/<name>/SKILL.md \
        [--registry-id <id>] [--region ap-northeast-1] [--repository https://github.com/o/r --path skills/x]

The record's name comes from the SKILL.md frontmatter. `--repository/--path`
record where the full skill bundle (scripts/, references/) lives; the
container sync fetches it from there. Re-running creates a new revision.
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
    rec = ctl.create_registry_record(
        registryId=registry_id,
        name=meta["name"],
        description=meta["description"][:1000],
        recordType="SKILL",
        descriptors={"agentSkillsDefinition": skill_descriptor},
        recordVersion=time.strftime("%Y%m%d.%H%M%S"),
    )
    approve(ctl, registry_id, rec["recordArn"].rsplit("/", 1)[1], meta["name"])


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
