# Live verification

`npm test` uses scripted fakes. The live suite uses the real Rex Server and signed-in CLIs.
It never runs in CI.

## DeepSeek Harness (dsh) structured transport · 2027-01-01

macOS `27.2.1` (`darwin-arm64`), Node `v26.15.1`, clean checkout at `164239d`
(`feat/dsh-provider`). Matching Rex CLI and server `1.1.0-preview.5` (API 77) with
`layout: "consolidated"`, `boardSetup: true`, `nativeBoard: true`, and detached pane
placement (`active` capture, `atomic` submit). DeepSeek Harness `dsh 0.3.0-rc.4`
running over `transport: "host"`.

`REX_PACK_LIVE=1 npm run test:live -- --workers dsh` passed 7/7 checks (`doctor --json`,
`rex whoami --json`, `workers --check`, `usage --json`, `run dsh`,
`result dsh closed its pane`, and `cleanup dsh`), completing job
`dsh-20270101T220952-6bd7dc` with report collection, pane closure, and cleanup.

Not covered by this run: Linux verification, Rex stable (`1.0.1`) pairing and visible
host-pane fallback, live follow-up `send` (`--session-id` resume), live `--patch`
model/effort overlay turn, live sandbox refusal / interrupt of a real `dsh` tool child,
and linked-worktree commits (which remain parent-side per `docs/protocols.md`).

## Pi native RPC transport · 2026-12-29

Linux x64, Node `v26.15.1`, commit `1129a96` (`pi-extension-dialogs`). Matching Rex CLI
and server `1.1.0-preview.4` (API 69) with `layout: "consolidated"`, `boardSetup: true`,
`nativeBoard: true`, and detached pane placement (`active` capture, `atomic` submit).
Pi `1.12.0` (`@earendil-works/pi-coding-agent`) driving the local `basalt-mistral5`
worker (`HOLODECK/Mistral-5-Nano-Preview MXFP4`, `transport: "host"`).

`REX_PACK_LIVE=1 node --experimental-strip-types --no-warnings scripts/verify-live.ts --workers basalt-mistral5`
passed 7/7 checks (`doctor --json`, `rex whoami --json`, `workers --check`,
`usage --json`, `run basalt-mistral5`, `result basalt-mistral5 closed its pane`, and
`cleanup basalt-mistral5`), running job `basalt-mistral5-20261229T085712-37ab6e` over
the structured `host` transport with report collection and cleanup. An earlier attempt
while the local model was stopped exercised the startup error path end-to-end: the job
failed cleanly on the board with `class: "model_unavailable"` and `retryable: false`.

Direct Pi `1.12.0` RPC probes (`pi --mode rpc --no-approve`) confirmed `get_state` and
`get_entries` response shapes, fire-and-forget `notify` delivery, clean exit 0 on stdin
EOF, and `classifyPiError` classification for a real missing-model stderr
(`model_unavailable`, non-retryable) and an unknown RPC command (`provider`,
non-retryable). Installed `rpc-types.d.ts`, `session-manager.d.ts`, and `pi-ai`
`types.d.ts` confirmed that the fire-and-forget editor-text wire method is
`set_editor_text` (matching `src/providers/pi.ts`) and that `SessionMessageEntry` and
`UserMessage` carry no host `commandId`.

Not covered by this run: macOS verification, Rex stable (`1.0.1`) pairing and visible
host-pane fallback, a live interactive blocking extension dialog turn
(`select`/`confirm`/`input`/`editor`), multi-backend rate-limit/auth/context-overflow
error probes, and crash recovery or detached bash child cleanup.

## Pi native RPC and Claude live check · 2026-12-28

macOS arm64, Node v26.15.1, clean checkout at `37fe33b` (PR #104). Matching Rex CLI and
server 1.1.0-preview.4 (API 69) with `layout: consolidated` (`boardSetup: true`,
`nativeBoard: true`, active capture, atomic submit, detached placement). Ran
`REX_PACK_LIVE=1 npm run test:live -- --workers pi-inkling,claude` from a placed parent
pane: 10 passed, 0 failed (`doctor`, `rex whoami`, `workers --check`, `usage`, plus
`run`, `result` pane closure, and `cleanup` for both workers). Both `pi-inkling` (Pi
`1.6.0`, structured native RPC) and `claude` ran on `transport: "host"`, produced
reports, closed their panes, and cleaned up cleanly.

Not covered in this run: `pi.transport: pane` fallback, `pi` on PATH (tested via the
`pi-inkling` alias), stable Rex 1.0.1, `--http-mcp`, `--update-dry-run`, and the full
compatibility matrix.

## Board opt-in and live replies · 2026-12-25

macOS arm64, isolated Unix sockets and private config directories. Matching CLI and
server 1.0.1 (API 31) saved the layout preference without modifying Rex. Matching
1.1.0-preview.4 (API 69) installed the plugin alongside existing settings and in an
empty configuration. A second opt-in left one registration. Doctor reported the
board available only on preview. Mixed versions and remote configuration writes
were not tested.

With matching preview CLI and server on the test Mac, three signed-in structured
workers (Claude, AGY and Codex) shared a native board. The tester confirmed that
a conversational reply reached the running Codex turn as steering and appeared
in its saved report. Codex produced ordinary text, so this did not verify a
structured question from a signed-in provider.

The repeat test used the native board over a remote Rex connection to a Mac running
the same preview. Selecting Purple sent a steer to Codex, which saved the choice in
its report. For these explicitly targeted CLI launches, `rex-pack ls --all` alone
advanced all three structured jobs from running at event sequence 4 to done at
sequences 14, 14 and 15. A direct SQLite read confirmed persistence before cleanup.

## Single-pane board · 2026-12-24

macOS arm64, isolated 1.1.0-preview.4 CLI and server (API 69), private Unix socket,
scripted Codex app-server. From a single terminal in Rex.app 1.0.1, a relay forwarded
keys to the Lua block and displayed its VT output. Five structured jobs shared one board.
The question accepted a label, the command review reached the provider as a denial, and
a follow-up produced another report. All workers stayed detached. A PTY regression test
also checked rejection of a stale sequence. No signed-in turns or native preview GUI tested.

## Native board · 2026-12-23

macOS arm64, isolated Unix sockets and state, scripted Codex app-server, structured
host transport. Matching CLI and server 1.1.0-preview.4 (API 69) advertised the
Lua block. Four launches shared a board and a detached service. We verified keyboard
navigation, terminal reveal and hide, denial from the worker terminal, report rendering
and a follow-up from the board. A local terminal relay displayed the preview block
in Rex.app 1.0.1. Matching stable CLI and server 1.0.1 (API 31) with consolidated
enabled and no plugin opened a single visible worker alongside the parent.
A stable CLI could query a sample block on the preview server. These checks do not
cover a full mixed-version launch, a native preview GUI, signed-in turns, remote
servers, crash recovery, or the final 1.1.0 release.

## Earlier terminal viewer prototype · 2026-12-22

macOS arm64, local Rex CLI 1.0.1 API 31 and server 1.0.1 API 31. In the worker-console
worktree, four structured Codex hosts used a local scripted app-server. The first launch
opened a console and three parallel launches reused it. Session inventory showed all four
workers detached. Enter showed the pending request. Reveal and hide preserved the terminal.
Quitting the viewer left the four blocks running. Reopening showed the current turn state.
A denial in the revealed worker reached the scripted provider and the console showed the
saved report. Demo cleanup removed the blocks. The placement probe also confirmed process
continuity and survival after the last window closed in a scratch session.

This is a demo receipt. Signed-in detached turns, preview Rex, remote servers, disconnects
and takeover during a reveal still need verification before release.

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

Board setup also reads `session.describe_block`. When that schema advertises method
keys, setup installs the method-key plugin. When the keys member is absent, it
installs the keys-table plugin. An inconclusive describe reply leaves setup
unavailable unless the board is already loaded. Preview.5 live verification was not
run for this change.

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
