# Live verification

`npm test` uses scripted fakes, so it runs anywhere. `npm run test:live` checks the same paths
against the real Rex Server and the CLIs signed in on your machine. It never runs in CI.

## Run it

```sh
REX_PACK_LIVE=1 npm run test:live -- --http-mcp --update-dry-run
REX_PACK_LIVE=1 npm run test:live -- --workers claude,codex
```

Without `REX_PACK_LIVE=1` the script prints these instructions and exits 0. It builds `dist/`
first, works only inside a fresh `mkdtemp` folder, and never edits tracked files.

| Flag | Checks |
|---|---|
| (always) | `rex whoami --json` (inside Rex), `workers --check`, `usage --json` validated with `UsageReportSchema` |
| `--update-dry-run` | `update --local --dry-run --json` returns a dry-run plan |
| `--http-mcp` | `mcp --http` with a `0600` token file: 401 without a token, real SDK client, `help` equals `SKILL.md`, `workers`, `usage`, clean exit on `SIGTERM` |
| `--workers a,b` | `run -w <worker> --trust` in a temp folder: exit 0, `Model:` line, `LIVE_OK` written, pane closed, `cleanup --done` |

`--workers` starts real turns and uses each worker's quota. Every check's output is scanned
with `redactSecrets` and fails if it holds anything credential-shaped.

## Read the receipt

Each run writes `.agent-artifacts/reduce-reuse-recycle/live-verify.json` (git-ignored):

```json
{
  "timestamp": "2026-12-06T06:31:22.412Z",
  "gitSha": "5de891c...",
  "flags": { "httpMcp": true, "updateDryRun": true, "workers": [] },
  "passed": 11,
  "failed": 0,
  "checks": [{ "name": "mcp help matches SKILL.md", "ok": true, "ms": 8, "detail": "ok" }]
}
```

The script exits 1 if any check failed. Paste the `passed`/`failed` line, or the failing
checks, into the PR's testing section.

## Agent-driven runs

An agent running inside a Rex pane can run the suite itself: run the command above, read the
receipt, and report `gitSha`, the pass count, and any failing `detail`. Pick `--workers` from the
workers `workers --check` reports as `signed_in`.
