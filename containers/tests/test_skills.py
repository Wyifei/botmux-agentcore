import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container.skills import sync_skills  # noqa: E402

MD = "---\nname: {n}\ndescription: d\n---\n# {n} v{v}\n"


class FakeRegistry:
    def __init__(self, records):
        self.records = records

    def list_discoverable_registry_records(self, **_kw):
        return {"registryRecords": [{"recordId": r["recordId"]} for r in self.records]}

    def batch_get_discoverable_registry_record(self, entries):
        ids = set(entries[0]["recordIds"])
        return {"registryRecords": [r for r in self.records if r["recordId"] in ids]}


def rec(rid, name, version="1"):
    return {"recordId": rid, "name": name, "recordVersion": version,
            "descriptors": {"agentSkillsDefinition": {"additionalData": {"skillMd": {"data": MD.format(n=name, v=version)}}}}}


def run(tmp_path, records):
    return sync_skills(tmp_path / "claude", tmp_path / "meta", "reg", lambda: FakeRegistry(records))


def test_installs_updates_and_removes_only_its_own_skills(tmp_path):
    own = tmp_path / "claude" / "skills" / "handmade" / "SKILL.md"
    own.parent.mkdir(parents=True)
    own.write_text("mine")

    first = run(tmp_path, [rec("a", "pr-flow"), rec("b", "handmade")])
    assert first["installed"] == ["pr-flow"] and first["skipped"] == ["handmade"]
    assert "v1" in (tmp_path / "claude" / "skills" / "pr-flow" / "SKILL.md").read_text()

    second = run(tmp_path, [rec("a", "pr-flow", "2")])
    assert second["installed"] == ["pr-flow"]
    assert "v2" in (tmp_path / "claude" / "skills" / "pr-flow" / "SKILL.md").read_text()

    third = run(tmp_path, [])
    assert third["removed"] == ["pr-flow"]
    assert not (tmp_path / "claude" / "skills" / "pr-flow").exists()
    assert own.read_text() == "mine"
    assert json.loads((tmp_path / "meta" / "registry-skills.json").read_text()) == {}


def test_unsafe_names_and_missing_markdown_are_skipped(tmp_path):
    bad = rec("x", "../escape")
    empty = {"recordId": "y", "name": "empty", "descriptors": {}}
    out = run(tmp_path, [bad, empty])
    assert out["installed"] == [] and set(out["skipped"]) == {"x", "y"}
    assert not (tmp_path / "escape").exists()


def test_registry_errors_never_raise(tmp_path):
    class Broken:
        def list_discoverable_registry_records(self, **_kw):
            raise RuntimeError("AccessDenied")

    out = sync_skills(tmp_path / "c", tmp_path / "m", "reg", Broken)
    assert "AccessDenied" in out["error"] and out["installed"] == []
