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
    match = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not match:
        raise SystemExit("SKILL.md needs YAML frontmatter with name and description")
    fields = dict(re.findall(r"^(\w+):\s*(.+)$", match.group(1), re.M))
    if "name" not in fields or "description" not in fields:
        raise SystemExit("frontmatter needs name and description")
    return fields


def registry_id_from_outputs():
    """RegistryId from infra/cdk/outputs.json (one stack, whatever its name)."""
    stacks = json.loads(CDK_OUTPUTS.read_text())
    if len(stacks) != 1:
        raise SystemExit(f"{CDK_OUTPUTS} has {len(stacks)} stacks; pass --registry-id")
    return next(iter(stacks.values()))["RegistryId"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("skill_md")
    parser.add_argument("--registry-id")
    parser.add_argument("--region", default="ap-northeast-1")
    parser.add_argument("--repository")
    parser.add_argument("--path")
    parser.add_argument("--approve-record", help="only submit+approve an existing record id")
    args = parser.parse_args()
    registry_id = args.registry_id or registry_id_from_outputs()
    if args.approve_record:
        ctl = boto3.client("agent-registry-control", region_name=args.region)
        approve(ctl, registry_id, args.approve_record, Path(args.skill_md).parent.name)
        return
    text = Path(args.skill_md).read_text(encoding="utf-8")
    meta = frontmatter(text)

    definition = {}
    if args.repository:
        definition["repository"] = {"url": args.repository, "source": "github"}
        if args.path:
            definition["_meta"] = {"io.botmux/skill": {"path": args.path}}
    skill_descriptor = {"additionalData": {"skillMd": {"data": text}}}
    if definition:
        skill_descriptor.update({"data": json.dumps(definition), "dataSchemaVersion": "0.1.0"})

    ctl = boto3.client("agent-registry-control", region_name=args.region)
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
        matches += [record["recordId"] for record in page.get("registryRecords", [])
                    if record.get("name") == name and record.get("recordType") == "SKILL"
                    and record.get("status") != "DEPRECATED"]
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
