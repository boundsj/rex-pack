# Live verification

`npm test` uses scripted fakes. The live suite uses the real Rex Server and signed-in CLIs.
It never runs in CI.

## Rex compatibility

Use the stable channel. Newer terminal features are optional. Run `rex-pack doctor` from
any shell to check the CLI on PATH and the connected server separately. It does not start a
server or send a prompt. Use `--json` for automation. Exit 1 means the CLI or server could
not be identified. A working fallback exits 0.

rex-pack checks the methods and arguments the server advertises. It uses active-screen
capture when available. Atomic submission also requires terminal input support and
API revision 35 or later on both the CLI and server. Older connections can report input
support but reject the write. The check runs before any prompt is sent.
Otherwise it types, checks the echo and sends Enter. A false capability means unsupported.
A null capability means discovery was inconclusive. Both disable the affected optimization.
If a write might have reached the pane, rex-pack stops to avoid a duplicate prompt.

### Tested combinations

| Date (UTC) | Rex CLI (API) | Rex Server (API) | Detected by doctor (capture / submit) | Coverage |
|---|---|---|---|---|
| 2026-12-12 | 1.0.1 (31) | 1.0.1 (31) | Scrollback / type, check echo, Enter | Full, 24/24 |
| 2026-12-12 | 1.0.2-preview.3 (41) | 1.0.2-preview.3 (41) | Active / atomic | Full, 24/24 |
| 2026-12-12 | 1.0.1 (31) | 1.0.2-preview.3 (41) | Active / type, check echo, Enter | Codex pane, 7/7 |

Full runs used macOS arm64 and Node 26.14.0. Each covered the checks below with agy and
Codex in panes and Codex and Claude Opus on the structured host. These results cover the listed pairs and
workers only. The mixed run used `--workers codex` with pane transport. The table describes
the paths detected before each run. It does not trace individual worker requests. Follow-up
sends, stalls and interactive approval dialogs have automated coverage only in this matrix.

### 2026-12-13 follow-up

On macOS arm64 with Node 26.14.0, the combined pre-release checkout at `b065a65`
used the same three version and API pairs listed above. The matching preview passed
24/24. The mixed pair passed 7/7 and recorded one type, one active-screen echo check
and one Enter for the same Codex pane.

The first stable run passed HTTP, update and the agy pane. The Codex pane timed out
with the prompt still visible in the input box. Report collection failed and cleanup
succeeded. The matrix stopped with a nonzero exit. In a fresh stable session, a
targeted run of the two structured workers and the Codex pane passed 21/21, including
HTTP and update. This covers all four workers across two runs. A single uninterrupted
stable run remains to be verified on the release commit.

### 2026-12-20 Codex pane launches

On macOS arm64, Node 26.15.1 and Codex CLI 0.179.0, a focused run at `3896c16`
used the isolated matrix harness with only the Codex pane worker. Both launch logs
contained exactly one `--no-daemon`. Each worker returned its report and closed cleanly.

| Rex CLI and server | API revision on both | Capture and submit | Checks |
|---|---|---|---|
| 1.0.1 | 31 | Scrollback, type, check echo, Enter | 7/7 |
| 1.1.0-preview.1 | 57 | Active, atomic | 7/7 |

These runs did not cover mixed versions, structured workers, HTTP MCP or updates.
Automated tests cover CLIs that omit the flag or fail the help check.

## Run the compatibility matrix

Get approval for **nine real turns** before you run this command. Each full pair uses one
agy pane, one Codex pane, one structured Codex turn and one structured Claude Opus turn.
The mixed pair adds one Codex pane turn. Check plan quota and disable paid overages first.
The harness disables rex-pack retries. It cannot enforce provider billing limits.

Use a clean checkout outside `/tmp` on macOS arm64, Node 26.15.1+, `npm ci`, and signed-in
`agy`, `codex` and `claude` on PATH. The matrix uses the CLIs' default accounts under
HOME. It does not inherit API keys, alternate account directories or Rex settings.
You can start it outside Rex.

```sh
REX_PACK_LIVE=1 npm run test:live:matrix
```

Without the opt-in it skips even the build and downloads. The command takes no flags.
It builds once, downloads the official stable and preview macOS arm64 archives, and
checks both SHA-256 hashes against their release manifests before starting Rex.
Each pair gets a private socket, server state, session, parent pane, config and job store.
The harness checks the server PID, endpoint and parent identity before worker turns.

| CLI / server | Checks |
|---|---|
| Stable / stable | Full run below, including HTTP MCP and the local update dry run |
| Preview / preview | Same full run |
| Stable / preview | Codex pane only, with prompt delivery recorded |

The mixed run records Rex calls for the worker pane. On API 31/41 it requires one
typed prompt, active-screen echo evidence and one submitting Enter. It also requires
the worker report. The trace stores pane IDs and event names only. It cannot count
requests inside the provider.

Each attempt creates `.agent-artifacts/live-matrix/run-*/`. Check each pair's
`matrix.json` for status and stage, and `live.json` for the verifier receipt when
available. The matrix stops on failure, marks later pairs skipped, and removes the
test server, session, downloads and temporary state. It leaves earlier receipts intact.
A retry can spend another nine turns. Review the failure before you retry.

## Run a single pair

From a Rex pane, choose workers that `rex-pack workers --check` reports as signed in.
The full run uses four real turns and consumes quota. To reproduce the transport mix,
configure `agy` and `codex` with `transport: "pane"`, plus `codex-host` and `opus` as
aliases of `codex` and `claude` with `transport: "structured"`. Keep host state outside
worker-writable directories, including `/tmp`.

```sh
REX_PACK_LIVE=1 npm run test:live -- --http-mcp --update-dry-run --workers agy,codex,codex-host,opus
```

Without `REX_PACK_LIVE=1` the script prints instructions and exits 0. The command builds
`dist/` first. The script uses a temporary working directory and the configured job store.

| Flag | Checks |
|---|---|
| (always) | `doctor --json` with conclusive probes, `rex whoami --json` inside Rex, `workers --check`, `usage --json` validated with `UsageReportSchema` |
| `--update-dry-run` | `update --local --dry-run --json` returns a plan |
| `--http-mcp` | Server with a `0600` token file, 401 without a token, authenticated SDK client, `help` matches `SKILL.md`, `workers`, `usage`, clean exit on `SIGTERM` |
| `--workers a,b` | `run --keep --trust` in a temp folder, exit 0, `Model:` line, `LIVE_OK`, `result` closes the recorded pane, Rex confirms it is gone, `cleanup --done` |

## Read the receipt

Each single-pair run replaces `.agent-artifacts/reduce-reuse-recycle/live-verify.json` (git-ignored).
Save a copy before switching servers. Check `rex.cli`, `rex.server`, `rex.capabilities` and
`rex.pane` for the detected paths. `workerRuns` lists the transport for each successful
worker turn. A capability probe alone does not verify a worker turn.

Report the timestamp, `gitSha`, `gitDirty`, platform, Node version, flags, pass count and any
failed checks in the PR. Use a clean commit for release verification so the receipt identifies
the tested code. The script exits 1 on failure. Keep failed receipts when retrying.
Update the table only with the coverage you verified.
