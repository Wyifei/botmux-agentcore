---
name: github-pr
description: Publish code changes in a GitHub checkout as a branch and pull request with git push and gh pr create. Use when the user asks to commit, push, open a PR, or submit changes in a repository under /mnt/workspace.
---

# Publish changes as a pull request

In this environment git and gh already have GitHub credentials (a token from
AgentCore Identity, fetched per call): `git push` and `gh` work against
`https://github.com/...` remotes without any login.

## Steps

1. **Finish and verify locally.** Build and run the tests first (for example
   `mvn -q test`, `./gradlew test`, `npm test`). Do not publish failing code
   unless the user explicitly asks for a draft.
2. **Find the base branch.** `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`
   (or the branch the user named).
3. **Create a branch** named `botmux/<short-topic>` from the base branch
   (`git switch -c botmux/<topic>`); if it already exists on the remote, add
   a numeric suffix.
4. **Commit.** Stage only the files that belong to the change (check
   `git status` first; leave build output and secrets out) and write a
   conventional commit message. One logical change per PR.
5. **Push** with `git push -u origin botmux/<topic>`.
6. **Open the pull request** with
   `gh pr create --base <base> --head botmux/<topic> --title "..." --body-file <file>`.
   The body must contain: what changed, why, how it was tested (commands and
   results), and any follow-ups.
7. **Report back** with the PR URL and a two-line summary.

## Rules

- Never push to the default branch, never force-push a branch you did not
  create, and never merge a PR unless the user explicitly asks.
- Never print, store, or ask for a GitHub token; you do not need one.
  Do not run `gh auth login` or `gh auth token`.
- Large generated or binary files need the user's confirmation first.
- If git or gh returns 401/403, tell the user the GitHub token lacks access to
  the repository (or that permission) instead of retrying.
