"""Sync approved SKILL records from AWS Agent Registry into Claude Code.

Claude Code only loads skills from fixed directories
(`$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md` for user skills). Reading a record
through the Registry MCP tool only puts its text into the conversation, so the
service installs approved records as real skills before each turn. Every turn
starts a fresh CLI process, so a newly approved skill is live from the next
turn on.

Only records this sync installed are ever replaced or removed (tracked in
`.botmux/registry-skills.json`); hand-made skills in the same directory are
left alone.
"""
from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("botmux_container.skills")

SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
MAX_SKILL_MD_BYTES = 256 * 1024


def _approved_skill_records(client: Any, registry_id: str) -> list[dict[str, Any]]:
    ids: list[str] = []
    token = None
    while True:
        kwargs = {"registryId": registry_id, "maxResults": 100,
                  "filters": [{"name": "recordType", "values": ["SKILL"]}]}
        if token:
            kwargs["nextToken"] = token
        page = client.list_discoverable_registry_records(**kwargs)
        ids += [r["recordId"] for r in page.get("registryRecords", [])]
        token = page.get("nextToken")
        if not token:
            break
    records: list[dict[str, Any]] = []
    for i in range(0, len(ids), 100):
        out = client.batch_get_discoverable_registry_record(
            entries=[{"registryId": registry_id, "recordIds": ids[i:i + 100]}])
        records += out.get("registryRecords", [])
    return records


def _skill_md(record: dict[str, Any]) -> str | None:
    descriptor = (record.get("descriptors") or {}).get("agentSkillsDefinition") or {}
    text = ((descriptor.get("additionalData") or {}).get("skillMd") or {}).get("data")
    if not isinstance(text, str) or not text.startswith("---") or len(text.encode()) > MAX_SKILL_MD_BYTES:
        return None
    return text


def sync_skills(config_dir: Path, workspace_meta: Path, registry_id: str,
                client_factory: Callable[[], Any]) -> dict[str, Any]:
    """Returns {"installed": [...], "removed": [...], "skipped": [...]}; never raises."""
    summary: dict[str, Any] = {"installed": [], "removed": [], "skipped": []}
    if not registry_id:
        return summary
    try:
        records = _approved_skill_records(client_factory(), registry_id)
    except Exception as e:  # noqa: BLE001 - a registry outage must not block the turn
        log.warning("registry skill sync skipped: %s", e)
        summary["error"] = f"{type(e).__name__}: {e}"[:300]
        return summary

    skills_dir = config_dir / "skills"
    state_file = workspace_meta / "registry-skills.json"
    try:
        previous = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous = {}
    current: dict[str, str] = {}
    for record in records:
        name, text = record.get("name"), _skill_md(record)
        if not isinstance(name, str) or not SKILL_NAME_RE.match(name) or text is None:
            summary["skipped"].append(record.get("recordId"))
            continue
        target = skills_dir / name / "SKILL.md"
        if name not in previous and target.exists():
            # A skill of the same name that this sync did not create.
            summary["skipped"].append(name)
            continue
        current[name] = record.get("recordVersion", "")
        if not target.exists() or target.read_text(encoding="utf-8") != text:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
            summary["installed"].append(name)
    for name in set(previous) - set(current):
        target = skills_dir / name / "SKILL.md"
        if target.exists():
            target.unlink()
            try:
                target.parent.rmdir()
            except OSError:
                pass  # the skill directory holds other files; keep them
        summary["removed"].append(name)
    workspace_meta.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(current, indent=2), encoding="utf-8")
    return summary


async def sync_registry_skills(config_dir: Path, workspace: Path, emit: Callable[[dict[str, Any]], None]) -> None:
    """Install approved Registry skills under `config_dir/skills` before a turn
    and report changes as a progress line. Used by every driver."""
    import asyncio
    import os
    import sys

    import boto3

    registry_id = os.environ.get("BOTMUX_REGISTRY_ID", "")
    if not registry_id:
        return
    summary = await asyncio.to_thread(
        sync_skills, config_dir, workspace / ".botmux", registry_id,
        lambda: boto3.client("agent-registry", region_name=os.environ.get("AWS_REGION")),
    )
    if summary.get("error"):
        print(f"registry skill sync failed: {summary['error']}", file=sys.stderr, flush=True)
    changes = [f"+{n}" for n in summary["installed"]] + [f"-{n}" for n in summary["removed"]]
    if changes:
        emit({"type": "progress", "text": f"📚 Registry skills: {' '.join(changes)}"})
