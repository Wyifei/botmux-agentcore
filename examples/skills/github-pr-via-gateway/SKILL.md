---
name: github-pr-via-gateway
description: Publish code changes from a read-only checkout as a GitHub branch and pull request using the github___ MCP tools (the remote runner cannot git push). Use when the user asks to commit, push, open a PR, or submit changes in a repository under /mnt/workspace/project.
---

# Publish changes through the GitHub MCP tools

In this environment git has **read-only** GitHub credentials (clone, fetch and
pull work; `git push` always fails). All writes to GitHub go through the
AgentCore Gateway, whose read-write token never enters this machine. The tools are
named `mcp__agentcore__github___<tool>`.

## Steps

1. **Finish and verify locally.** Build and run the tests first (for example
   `mvn -q test`, `gradle test`, `npm test`). Do not publish failing code unless
   the user explicitly asks for a draft.
2. **Collect the changes.** From the repository root:
   - `git status --porcelain` for the changed paths;
   - `git rev-parse --abbrev-ref HEAD` for the base branch (usually `main` or `master`);
   - `git remote get-url origin` for `owner/repo`.
   Deleted files cannot be expressed by `push_files`; mention them in the PR
   description and ask the user how to proceed.
3. **Create a branch** with `github___create_branch` from the base branch.
   Name it `botmux/<short-topic>`; if it already exists, add a numeric suffix.
4. **Push the files in one commit** with `github___push_files`: pass every
   changed or added file with its **full new content** (read each file from
   disk; never send diffs). Write a conventional commit message.
5. **Open the pull request** with `github___create_pull_request` against the
   base branch. The body must contain: what changed, why, how it was tested
   (commands and results), and any follow-ups.
6. **Report back** with the PR URL and a two-line summary.

## Rules

- Never print, store, or ask for a GitHub token; you do not need one.
- Keep one logical change per PR. Large generated or binary files need the
  user's confirmation first.
- If a `github___` tool returns 401/403, tell the user the Gateway's GitHub
  token lacks access to the repository instead of retrying.
