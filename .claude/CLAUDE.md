# Cititec notes for Claude

Cititec's fork of [WYRE-AI/itglue-mcp](https://github.com/WYRE-AI/itglue-mcp). Cititec has changed what it does, so it is **not** a mirror: our `main` carries Cititec changes on top of Wyre's. This file is Cititec-only (see `CITITEC-FORK.md`); never send it to Wyre.

## Read first: `CITITEC-FORK.md`

It decides where every change goes:

- A fix or improvement useful to everyone: branch from `upstream/main` (Wyre's), open a PR to Wyre, **and** merge the same branch into our `main` so Cititec has it straight away.
- A Cititec-only change (package names, `.npmrc`, `cititec-*.yml` workflows, this file, `CITITEC-FORK.md`): our `main` only.
- Never open a PR to Wyre from our `main`.

## Keeping up with Wyre

- `cititec-wyre-sync.yml` runs every Tuesday morning (Melbourne) and on demand. When Wyre has new commits it opens a `sync/wyre-<sha>` PR with build and test results, or an issue when the merge needs a person.
- To sync by hand: `git fetch upstream && git merge upstream/main` on a branch, never rebase. Conflicts are usually Cititec changes Wyre does not have: keep ours and take theirs where they fixed the same thing.
- Before syncing, check what Wyre changed is something Cititec wants. Track open PRs to Wyre in `STATUS.md` (below).

## How Cititec runs it

- Built by `cititec-release.yml` into a container image on GHCR. Host service name(s): `itglue`.
- On the Cititec MCP host each technician connection starts a fresh container over **stdio** (`MCP_TRANSPORT=stdio`, `AUTH_MODE=env`), with the service's API keys from an env file on the host. Cititec does not use the HTTP transport.
- The host decides which tools anyone sees, from its per-service allowlists, and every write is an approval-gated proposal unless the host lists it as a confirm tool. A tool added here does nothing until it is added there.

## Where the rest of the knowledge lives

How Cititec runs, releases and allows the MCP servers is kept in the **private** `Cititec-Pty-Ltd/Cititec` repository, not here:

- `claude/mcp-host/README.md`: the MCP host runbook. How each connection starts a container, the per-service tool allowlists (`read_tools`, `write_tools`, admin and confirm tiers), approval-gated writes, adding a server, Wyre updates, and what to do after every release.
- `claude/mcp-host/STATUS.md`: what version of each server runs on the host, what is in progress (including PRs to upstream) and what is still to do. **Every PR that changes an MCP server also updates STATUS.md**, in a PR to that repository.
- `claude/skills/cititec-mcp-servers/`: the organisation skill that tells Claude which tool answers which question.

If you cannot read that repository, ask the person rather than guessing at host details.

## Build and test

```bash
npm ci
npm run typecheck
npm run lint
npm run build
npm test               # vitest run
```

## Pull requests

- **Codex reviews every PR.** Before a PR is merged, check that the Codex review on its current head commit has finished with no unresolved findings, and that CI is green. Fix real findings; do not merge around them.
- Never rebase or force-push `main` (the **Protect main** ruleset blocks it). Bring changes in by merge.
- After a merge, `cititec-release.yml` tags a version and pushes `ghcr.io/cititec-pty-ltd/itglue-mcp`. The host does **not** pick it up by itself: it runs images pinned by digest, and a new tool stays hidden until it is added to the service's allowlist. Say so in the PR, and do the "After a release" steps in the runbook (or ask the person to).
- **This repository is public.** Keep commits, tests, PR text and comments free of client names, hostnames, user names, organisation or computer IDs and other internal details. Use made-up example values.
