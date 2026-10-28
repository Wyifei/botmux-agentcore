"""Clone the session's repository into the workspace on first use.

The token is a read-only GitHub PAT held in AgentCore Identity (separate from
the Gateway's read-write PAT, because the CLI can read whatever git is given).
It is fetched with the workload access token
the runtime mints for this invocation and passed to git as a one-shot HTTP
header, so it is never written to .git/config or the environment. Writes back
to GitHub go through the Gateway's GitHub MCP target.
"""
from __future__ import annotations

import asyncio
import base64
import os
import re
import shutil
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

GITHUB_SLUG_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
BRANCH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,200}$")
CLONE_TIMEOUT_S = 180

TokenFetcher = Callable[[str], Awaitable[str]]


def git_read_provider() -> str:
    """Identity API-key provider holding the read-only PAT used by git."""
    return os.environ.get("BOTMUX_GIT_CLONE_PROVIDER", "botmux-github-readonly")


def normalize_repository(raw: Any) -> Optional[dict[str, str]]:
    """`{"url": "owner/name" | "https://github.com/owner/name(.git)", "branch"?}` → canonical form."""
    if not isinstance(raw, dict) or not isinstance(raw.get("url"), str):
        return None
    url = raw["url"].strip()
    if GITHUB_SLUG_RE.match(url):
        url = f"https://github.com/{url}.git"
    if not url.startswith("https://github.com/"):
        return None
    branch = raw.get("branch")
    if branch is not None and (not isinstance(branch, str) or not BRANCH_RE.match(branch)):
        return None
    return {"url": url, **({"branch": branch} if branch else {})}


def _redact(text: str, secret: str) -> str:
    return text.replace(secret, "***") if secret else text


async def ensure_cloned(project: Path, repository: Any, fetch_token: Optional[TokenFetcher]) -> dict[str, Any]:
    repo = normalize_repository(repository)
    if repository is None:
        return {"status": "none"}
    if repo is None:
        return {"status": "failed", "error": "unsupported repository spec (expected owner/name or a github.com https URL)"}
    if (project / ".git").exists():
        return {"status": "present", "url": repo["url"]}
    if project.exists() and any(project.iterdir()):
        return {"status": "skipped", "error": "project directory is not empty and not a git checkout"}
    if fetch_token is None:
        return {"status": "failed", "error": "no workload access token for this invocation (provider must pass runtimeUserId)"}
    try:
        token = await fetch_token(git_read_provider())
    except Exception as e:  # noqa: BLE001 - surfaced to the provider as a status
        return {"status": "failed", "error": f"could not fetch clone token: {type(e).__name__}: {e}"[:500]}

    basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    staging = project.with_name(project.name + ".clone")
    shutil.rmtree(staging, ignore_errors=True)
    args = ["git", "-c", f"http.extraHeader=Authorization: Basic {basic}", "clone", "--filter=blob:none"]
    if "branch" in repo:
        args += ["--branch", repo["branch"]]
    args += [repo["url"], str(staging)]
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
    )
    try:
        _, err = await asyncio.wait_for(proc.communicate(), timeout=CLONE_TIMEOUT_S)
    except asyncio.TimeoutError:
        proc.kill()
        shutil.rmtree(staging, ignore_errors=True)
        return {"status": "failed", "error": f"git clone timed out after {CLONE_TIMEOUT_S}s"}
    if proc.returncode != 0:
        shutil.rmtree(staging, ignore_errors=True)
        message = _redact(_redact(err.decode(errors="replace"), token), basic).strip()
        return {"status": "failed", "error": f"git clone failed: {message}"[:1000]}
    if project.exists():
        project.rmdir()
    staging.rename(project)
    return {"status": "cloned", "url": repo["url"], **({"branch": repo["branch"]} if "branch" in repo else {})}
