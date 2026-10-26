import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container.repo import ensure_cloned, normalize_repository  # noqa: E402


def run(coro):
    return asyncio.run(coro)


def test_normalize_accepts_slug_and_github_urls_only():
    assert normalize_repository({"url": "acme/app"}) == {"url": "https://github.com/acme/app.git"}
    assert normalize_repository({"url": "https://github.com/acme/app.git", "branch": "main"}) == {
        "url": "https://github.com/acme/app.git", "branch": "main"}
    assert normalize_repository({"url": "git@github.com:acme/app.git"}) is None
    assert normalize_repository({"url": "https://evil.example/acme/app"}) is None
    assert normalize_repository({"url": "acme/app", "branch": "--upload-pack=x"}) is None


def test_no_repository_requested(tmp_path):
    assert run(ensure_cloned(tmp_path / "project", None, None)) == {"status": "none"}


def test_existing_checkout_is_left_alone(tmp_path):
    project = tmp_path / "project"
    (project / ".git").mkdir(parents=True)
    assert run(ensure_cloned(project, {"url": "acme/app"}, None))["status"] == "present"


def test_non_empty_project_is_not_overwritten(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "notes.txt").write_text("keep me")
    out = run(ensure_cloned(project, {"url": "acme/app"}, None))
    assert out["status"] == "skipped"
    assert (project / "notes.txt").read_text() == "keep me"


def test_missing_workload_token_and_token_errors_are_reported(tmp_path):
    out = run(ensure_cloned(tmp_path / "project", {"url": "acme/app"}, None))
    assert out["status"] == "failed" and "runtimeUserId" in out["error"]

    async def broken(_provider):
        raise RuntimeError("AccessDenied")

    out = run(ensure_cloned(tmp_path / "project", {"url": "acme/app"}, broken))
    assert out["status"] == "failed" and "AccessDenied" in out["error"]
