# Plan: structured transports for rex-pack workers

Status: revision 3, the final plan before coding, 2026-11-28. It answers reviews 1 and 2 (GPT-6.2
Astra) and the orchestrator's decisions; the changelog is at the end. Branch `structured-transports`.

Goal: rex-pack talks to Codex through `codex app-server` and to Claude through the Claude Agent
SDK, behind one transport interface. The native-pane driver stays as the fallback for every other
worker. Approvals arrive as real requests. Sign-in, model and usage-limit problems arrive as typed
failures. `wait` follows the completion event of the exact turn we started. Pi RPC and ACP are
deferred to a later change (§7).

## 1. Findings that drive the design

The "Checked" column says how each fact was established. "Me" means I re-ran or read it myself
for this revision.

| # | Finding | Source | Checked |
|---|---|---|---|
| F1 | rex-orchestrator is gone; only a credit comment remains (`src/driver.ts:2-3`). So this work adds the seam and the transports. | `grep -rn orchestrator` | me |
| F2 | `jobs.ts` calls `driver.ts` directly. Turn end comes from Rex status plus the report's mtime, approvals come from screen text, and every `rex-pack` command is a short-lived process. | `src/jobs.ts:124-215`, `src/driver.ts` | me |
| F3 | The pane driver misread a finished worker: Claude raised an autocompact dialog after writing its report, and `wait` returned `blocked: dialog open`. | rev-1 research job `screen.txt` | me |
| F4 | Codex app-server (0.172.0) speaks JSONL over stdio with no `jsonrpc` field. Handshake: `initialize`, then `initialized`. A turn ends with `turn/completed {turn:{id,status,error}}`. `serverRequest/resolved {requestId}` means a request was settled on the server side. | `codex app-server generate-ts`, live passive round trip | me |
| F5 | Codex reply shapes differ by method: every approval reply is wrapped in `{decision:…}`, permissions take `{permissions, scope}`, user input takes keyed `answers` (with `isBlocking` and `isSecret`), and elicitation takes `{action, content, _meta}` with a nullable `turnId`. The full table is in §2.4. | generated `v2/*Response.ts`, `ReviewDecision.ts` | me |
| F6 | Codex `CodexErrorInfo` includes `unauthorized`, `usageLimitExceeded`, `rateLimitExceeded`, `*SpendLimitExceeded`, `sessionBudgetExceeded`, `modelNotFound`, `serverOverloaded`, and HTTP/stream variants. It also accepts any `string` or object. When `account/read` returns no account and `requiresOpenaiAuth`, the user is not signed in. | `v2/CodexErrorInfo.ts`; T3 `CodexProvider.ts` | me (schema) |
| F7 | `model/list` hides some models unless `includeHidden:true`, and it paginates by `cursor`. Entries carry `supportedReasoningEfforts[].reasoningEffort` and `defaultReasoningEffort`. | `v2/ModelListParams.ts`, `v2/Model.ts` | me |
| F8 | Codex effort is `turn/start.effort` (type `ReasoningEffort = string`, "for this turn and subsequent turns"). `ThreadStartParams` has no effort field. The pane path's form is `-c model_reasoning_effort=X` (`v2/Config.ts`). | generated schema | me |
| F9 | `/tmp` is writable under the default `workspaceWrite` (`excludeSlashTmp` and `excludeTmpdirEnvVar` default to false), so a `/tmp` write doesn't prove the approval path works. | `v2/SandboxPolicy.ts` | me |
| F10 | The SDK 0.3.332 runs on the plan sign-in. A zero-turn probe through `libexec/claude-worker` (the SDK execs the shell script) returned `{subscriptionType, apiProvider:"firstParty"}` with no `tokenSource` or `apiKeySource`. It ran with `--omit=optional --omit=peer`, so it needs neither the 368 MB binary nor the peers. | `scratchpad/verify/probe.mjs` | me |
| F11 | A non-plan Claude session can look normal. A bearer token shows `firstParty` with no subscription, Bedrock shows `bedrock`, and `ApiKeySource` has seven key sources. Only positive plan evidence is safe. | review 1; `sdk.d.ts:15-35,140` | me (types) |
| F12 | `claude auth status --json` reports `loggedIn`, `authMethod`, `apiProvider` and `subscriptionType` with no turn and no SDK. | live, redacted | me |
| F13 | Claude effort is `Options.effort: 'low'\|'medium'\|'high'\|'xhigh'\|'max'`, and the pane form is `--effort` with the same values. `SDKUserMessage.uuid` comes back in `user_message_uuid(s)`. Sends that arrive close together can merge into one turn. A `success` result can still have `is_error`. | `sdk.d.ts:762,2058,4020-4024,6444-6450` | me |
| F14 | The user's real config passes effort through `args`: `opus: ["--effort","high"]`, `sol: ["-c","model_reasoning_effort=medium"]`, `astra: [... xhigh]`. | `~/.config/rex-pack/config.json` | me |
| F15 | Existing tests assert the pane argv (`test/jobs.test.ts:126-148`). `cleanup` ignores an unconfirmed close (`src/jobs.ts:253-261`). `run` reprints the row instead of what `wait` returned (`src/cli.ts:110-114`). Hooks review blocks even with `--trust` (`src/driver.ts:92-97`). | repo | me |
| F16 | T3's rules, which we adopt: real capabilities only, no faked permission modes, every request declinable, every terminal path settled, completion bound to the native turn, passive health checks, replayed fixtures. | T3 `docs/internals/03_providers.md` | rev-1 worker |

## 2. Architecture

```
rex-pack CLI (short-lived)                   Rex pane (lives as long as the job)
jobs.ts ─► Transport
           ├─ PaneTransport ──rex──────────► claude / codex / agy / pi TUI   (today)
           └─ HostTransport ──unix socket──► node dist/host/main.js --spec <file>
                    reads events.jsonl         ├ ProviderSession: codex app-server child
                                               └ ProviderSession: Claude SDK query
```

- **One host per job, running as the pane's program.** It owns the provider process, shows a
  live transcript, reports OSC 7501 status, and serves control requests. Closing the pane ends the
  job, as it does for a TUI worker.
- **Host state sits outside every folder the worker can write.** It lives in
  `<stateDir>/hosts/<id>/` (mode 0700), which holds `spec.json`, `events.jsonl`, `token`,
  `host.sock` and `turns/<n>/result.md` snapshots. The job folder keeps only `brief.md`,
  `result.md` and the screen and approval logs, as today. Before the host spawns anything it
  checks, by realpath, that its own dir and `stateDir` are not inside `workdir`, `jobDir`, or any
  writable root it is about to grant. If one is, the launch fails with `error` (for example
  `-d ~` with the default state dir).
- **`events.jsonl` is the source of truth; the socket only carries commands.** `wait` and
  `status` read the log, so they work even if the socket is gone.
- **Unchanged:** `renderBrief`, the report contract, shared vs `--worktree` placement, layout,
  `cleanup`'s integration check, job statuses and exit codes.

### 2.1 Contracts frozen by T1 (`src/transport.ts`, `src/host/protocol.ts`, `src/host/session.ts`)

```ts
// ---- CLI side ----
export interface Transport {
  readonly name: "pane" | "host";
  launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome>;
  send(job: Job, text: string, commandId: string): Promise<{ turn: number | null; sentAt: number }>;
  wait(job: Job, o: { timeoutMs: number }): Promise<TurnOutcome>;
  respond(job: Job, requestId: string, d: Decision): Promise<PendingRequest>;  // pane: throws "answer it in the pane"
  stop(job: Job): Promise<"closed" | "unconfirmed">;
  live(job: Job): Promise<unknown>;
}
export interface TurnOutcome {
  status: JobStatus;                 // per the §2.3 table
  turn: number | null; seq: number;  // the log position the decision was made at (row guard)
  detail: string; failure?: Failure; requests?: PendingRequest[]; model?: string;
}

// ---- Immutable launch spec, written by the CLI and passed to the host by absolute path ----
export interface HostSpec {
  version: 1; jobId: string; stateDir: string; hostDir: string; jobDir: string; workdir: string;
  provider: "codex" | "claude"; command: string;          // absolute path; the host never re-reads config
  model: string | null; effort: string | null;
  trust: { folder: boolean; hooks: boolean; reason: string };  // decided by the CLI (§2.7)
  configHome: string;                                      // effective path for settings and trust
  configDirEnv: string | null;                             // explicit provider override, or null when unset
  cliDecisions: boolean;                                   // false: socket `respond` refused, pane y/n only (§2.2)
}

// ---- Host side ----
export interface ProviderSession {
  readonly capabilities: Capabilities;                    // only what is real
  open(): Promise<{ model: string | null; account: string | null; effective: Record<string, unknown> }>;  // no user message before this resolves; host fails it after 60 s
  startTurn(turn: number, text: string, commandId: string): Promise<{ nativeTurnId: string; effective: Record<string, unknown> }>;  // effective = params sent (e.g. effort); a rejection ends accepted turn N as failed
  interrupt(): Promise<void>;
  close(): Promise<void>;                                  // bounded; reaps the process group
}
export interface SessionHooks {
  emit(e: SessionEvent): void;
  request(draft: RequestDraft, withdrawn: AbortSignal): Promise<Decision>;  // host settles it on turn end or stop
}
export interface Capabilities { approvals: boolean; questions: boolean; interrupt: boolean; modelList: "authoritative" | "advisory" | "none" }
export type SessionEvent =
  | { type: "text.delta"; nativeTurnId: string; text: string }   // rendered, not logged
  | { type: "message"; nativeTurnId: string; text: string }
  | { type: "tool"; nativeTurnId: string; id: string; status: "started" | "completed" | "failed"; title: string }
  | { type: "model"; nativeTurnId: string; model: string }       // includes reroutes
  | { type: "turn.ended"; nativeTurnId: string; status: "completed" | "interrupted" | "failed"; failure?: Failure }
  | { type: "request.withdrawn"; nativeId: string }              // e.g. serverRequest/resolved, SDK abort signal
  | { type: "spawned"; pid: number; pgid: number; startedAt: string }  // provider identity, verified from outside the host
  | { type: "exited"; code: number | null; signal: string | null; stderrTail: string }  // host ends the active turn failed/transport
  | { type: "notice"; text: string };
export interface RequestDraft {
  nativeTurnId: string | null; nativeId: string; method: string;
  kind: "command" | "file_change" | "permission" | "question" | "elicitation";
  blocking: boolean; title: string;
  command?: string; cwd?: string; paths?: string[]; reason?: string;
  questions?: { id: string; text: string; options?: string[]; secret: boolean }[];
}
export type Decision =
  | { kind: "approve" } | { kind: "deny"; message?: string }
  | { kind: "answer"; answers: Record<string, string> }
  | { kind: "cancel" };                                   // host-only: turn end, stop, death
export type FailureClass = "sign_in" | "not_installed" | "usage_limit" | "model_unavailable" | "overloaded" | "provider" | "transport";
export interface Failure { class: FailureClass; message: string; code: string | null; retryable: boolean; resetAt?: string }
```

Log events, each `{seq, at, …}`:
- `host.started{pid, startedAt}`, `provider.spawned{pid, pgid, startedAt}`, and
  `session.ready{model, account, effective}`. `effective` holds the sandbox, approval policy and
  reviewer the provider reports.
- `session.failed{failure}`.
- `turn.accepted{turn, commandId, by:"cli"|"pane"}`, then `turn.started{turn, nativeTurnId, effective}`.
- `message`, `tool`, `model`.
- `request.opened{request}` and `request.resolved{id, outcome, by:"cli"|"pane"|"policy"|"provider"|"turn_end"|"stop"|"death"}`.
- `turn.ended{turn, status, failure?, model?, report:{sha256, mtime}|null}`.
- `session.exited{code, stderrTail}`.

`PendingRequest` is a `RequestDraft` plus `id` (r1, r2, … assigned by the host), `turn` and `seq`.

### 2.2 Control socket and caller check

- **Protocol.** JSONL, one request per connection. The ops are `hello`, `send{commandId,text}`,
  `respond{id, seq, decision}`, `interrupt` and `shutdown`. Every op carries the 32-byte random
  `token` that the CLI wrote to `hostDir/token` (0600) at launch.
- **Socket path.** `hostDir/host.sock`. If that path is over 100 bytes (the macOS limit), the host
  uses `$TMPDIR/rex-pack-<id>.sock` instead, records it in `host.started`, and still requires the
  token.
- **Binding.** `approve`, `deny` and `answer` require an explicit REQ id, the one the parent showed
  the user; there is no implicit sole-request form. The CLI sends that id with the `seq` the log
  shows for it, and the host refuses a mismatch or an already-settled id. Consent meant for one
  request can't land on the next.
- **The pane.** Its answers go through the host's own TTY. The host shows one request at a time
  with its id, and `y` / `n` bind to that request.
- **The worker's environment.** The provider's environment never names `hostDir`, the token or the
  socket. The host removes `REX_PACK_*` from it.
- **Release condition (orchestrator decision).** A worker that has received no approval must not
  be able to resolve its own request. A readable token proves only possession, and the worker can
  read it, so the token alone doesn't meet this.
  - **Per-provider gate.** Each provider has a `cliDecisions` flag in `src/providers/index.ts`. It
    is **false** until T7.8 passes for that provider: an unapproved tool can't connect to
    `host.sock` and can't forge a decision. "Unapproved" means Codex seatbelt with
    `networkAccess:false`, and Claude default mode with the user's real allow rules.
  - **When the gate is false,** the host refuses socket `respond`, and the CLI's
    `approve`/`deny`/`answer` print "answer it in the worker pane". Decisions are then taken only
    through the pane's trusted `y`/`n` input.
  - **What stays out of scope:** a worker with an *approved* shell can already `rex send` into
    the parent's pane, so rex-pack can't defend against it. Host state stays outside the writable
    roots, which still blocks mistaken writes.

### 2.3 Job state transitions

`wait`, `send` and `cancel` update the row only through
`store.updateIf(id, {turn, maxSeq}, fields)`. A write whose turn doesn't match, or whose `seq` is
older than the row's `event_seq`, is dropped. A row that is already `cancelled` is never changed.
`wait` checks whether the host is alive before it reports `blocked`. The host counts as alive when
`hello` answers within 2 s. If `hello` fails, `wait` checks the pid from `host.started` (kill 0
plus its start time) and whether the pane exists.

| From | Observed | To |
|---|---|---|
| launching | host never writes `host.started` within 30 s, or its pane or pid dies first | `error` ("host failed to start"; screen saved) |
| launching | `session.failed` | `error` + failure (no turn spent) |
| launching / done / no_result / error | `send` gets `turn.accepted{turn:N, commandId}` | `running`, row.turn = N |
| launching / any | `send` reply lost | reconnect, look up `commandId` in the log: if accepted, use that N; else resend with the same id (host dedups); never send twice |
| running | blocking `request.opened` for turn N, host alive | `blocked` + requests |
| blocked | all of turn N's blocking requests resolved | `running` |
| running / blocked | `turn.ended{N, completed}` with a report snapshot fresh for N | `done` |
| running / blocked | `turn.ended{N, completed}`, no fresh report | `no_result` |
| running / blocked | `turn.ended{N, failed}` | `error` + failure |
| running / blocked | `turn.ended{N, interrupted}` caused by our `stop` | no change; `cancel` sets `cancelled` only once the stop is confirmed (row below). Caused by Ctrl-C in the pane: `error` ("interrupted in the pane") |
| running / blocked | host confirmed dead (pid gone or pane gone, `hello` fails) and no `turn.ended{N}` | if `result.md` is fresh for N (today's rule, `src/jobs.ts:219-220`), the CLI first copies it into `turns/N/result.md`, then publishes `done`; else `exited`. The CLI marks pending requests `expired` in the row's detail; the log is not rewritten. If `provider.spawned`'s group is still alive, the CLI kills it (below) |
| running / blocked | provider exits, so the host writes `turn.ended{N, failed, transport}` and then `session.exited` | `error` + transport failure; the pane stays open until Enter |
| any non-terminal | `cancel`, stop confirmed | `cancelled` |
| any | `cancel`, stop unconfirmed | status unchanged, detail note, `block_id` and worktree **kept** |
| terminal | a late `wait` returns | no change (guarded) |
| running | timeout | `running` |

Two more rules:
- **Turn ownership.** A turn started from the pane (`by:"pane"`) gets its own N. The CLI's `wait`
  keeps following row.turn, so it never returns another turn's result.
- **Report snapshots.** At `turn.ended` the host copies `result.md` into `turns/N/result.md` if it
  was written after `turn.accepted`. `result JOB` reads the snapshot for row.turn, so a quick
  follow-up turn can't overwrite the report a waiter is about to read. `run` reads the result for
  the turn its `wait` returned.

**Bounded shutdown.** The same sequence runs on `shutdown`, SIGHUP (pane closed) and SIGTERM:
1. Interrupt the turn (5 s).
2. Settle pending requests with method-specific cancel replies (§2.4).
3. `session.close()` (5 s).
4. SIGTERM the provider's process group, then SIGKILL after 2 s.
5. Confirm the provider pid is gone, then exit.

Providers are spawned `detached` with their own process group. Claude's goes through the SDK's
`spawnClaudeCodeProcess` option, so rex-pack owns the pid.

A host SIGKILL skips that sequence, so the CLI also verifies termination from outside the host.
`cancel` and confirmed death check `provider.spawned`'s pgid and pid, matching the pid's start
time so a reused pid doesn't count. If the group is still alive, the CLI sends SIGTERM, then
SIGKILL after 2 s. A stop is `closed` only when both the pane and the provider group are gone;
otherwise it is `unconfirmed`. `cancel` waits up to 15 s in total. `cleanup` keeps the worktree
and `block_id` while a stop is unconfirmed; this fixes F15.

### 2.4 Requests and replies, per native method

`approve` and `deny` are one-shot. The CLI never sends `acceptForSession`, session scope or
amendments, so the skill's rule against standing grants holds. Answers to secret questions are
never logged.

| Native request | Shown as (kind, blocking) | approve | deny | answer | cancel (turn end, stop, death) | Withdrawn by provider |
|---|---|---|---|---|---|---|
| Codex `item/commandExecution/requestApproval` | command, yes | `{decision:"accept"}` | `{decision:"decline"}` | n/a | `{decision:"cancel"}` | `serverRequest/resolved` |
| Codex `item/fileChange/requestApproval` | file_change, yes | `{decision:"accept"}` | `{decision:"decline"}` | n/a | `{decision:"cancel"}` | same |
| Codex `item/permissions/requestApproval` | permission, yes. The pane and `status` show the requested profile and "for the rest of this turn" before consent | `{permissions: <the requested network/fileSystem, copied>, scope:"turn"}` | `{permissions:{}, scope:"turn"}` | n/a | `{permissions:{}, scope:"turn"}` | same |
| Codex `item/tool/requestUserInput` | question, `isBlocking` | n/a | `{answers:{}}` | `{answers:{[qid]:{answers:[text]}}}` | `{answers:{}}` | same |
| Codex `mcpServer/elicitation/request` for a native Computer Use app | permission, yes, for the named app and call | `{action:"accept",content:{},_meta:null}` | `{action:"decline",content:null,_meta:null}` | n/a | `{action:"cancel",content:null,_meta:null}` | `serverRequest/resolved` |
| Other Codex MCP elicitations | auto-declined with a policy event and transcript notice | n/a | n/a | n/a | `{action:"decline",content:null,_meta:null}` immediately | n/a |
| Codex legacy `execCommandApproval` / `applyPatchApproval` | command or file_change, yes | `{decision:"approved"}` | `{decision:{denied:{rejection:msg}}}` | n/a | `{decision:"abort"}` | n/a |
| Codex `account/chatgptAuthTokens/refresh`, `attestation/generate`, `item/tool/call`, unknown | none | JSON-RPC error `-32601`, logged | | | | |
| Claude `canUseTool` (any tool) | command, file_change or permission, yes | `{behavior:"allow", updatedInput: <original input>}` | `{behavior:"deny", message}` | n/a | `{behavior:"deny", message:"cancelled", interrupt:true}` | `options.signal` aborted |
| Claude `canUseTool("AskUserQuestion")` | question, yes | n/a | `{behavior:"deny", message}` | `allow` with `updatedInput:{questions, answers:{[question]:text}}` | deny + interrupt | signal |

Other rules for requests:
- **Nonblocking input.** A Codex `isBlocking:false` question shows in `status` but doesn't make the
  job `blocked`. If unanswered, it is settled at turn end.
- **Several questions.** `answer JOB REQ --json '{"qid":"text",…}'` answers them; a single question
  takes plain `answer JOB REQ TEXT`.
- **Races.** The first resolution wins. A later `respond` gets "already resolved by <source>".
- **The automatic write rule** is the one existing rule, narrowed and made canonical. In Claude,
  `canUseTool` allows `Write`/`Edit` only when the target is exactly `<jobDir>/result.md`, its
  parent's realpath equals `realpath(jobDir)`, and the target is not a symlink. It is logged
  `by:"policy"` and in `approvals.log`. Codex gets `writableRoots:[jobDir]`, as today's
  `--add-dir`. Everything else goes to a person.
- **Permission modes match the pane workers.** Claude: `permissionMode:"default"`,
  `settingSources:["user","project","local"]`, `additionalDirectories:[jobDir]`. Codex: `thread/start`
  with `approvalPolicy:"on-request"` and `sandbox:"workspace-write"`. The effective values are
  logged in `session.ready.effective`.

### 2.5 Typed failures

The ask-first defaults in §2.4 changed to each supported agent's automatic review mode so
routine requests need less manual input. `approvals: ask` or `--approvals ask` restores the prior
mode. Requests that reach a person still use the same request flow.

Each provider has a pure classifier with table tests.

| Class | Codex | Claude |
|---|---|---|
| `sign_in` | `account/read` with no account and `requiresOpenaiAuth`; `unauthorized` | **Required before any user message:** `apiProvider==="firstParty"`, a non-empty `subscriptionType`, `apiKeySource` absent or `"none"`, and `tokenSource` absent or a value recorded live for a plan login in T7. Anything else, including unknown values, a key, a bearer token, an external provider or a gateway, is refused, and the message names what was seen. At runtime: `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `verification_required` |
| `not_installed` | `codex` not on PATH | the SDK can't be imported. The message is: "Claude structured mode needs @anthropic-ai/claude-agent-sdk. Install it next to rex-pack: `npm install --prefix <rex-pack root> --omit=optional --no-save @anthropic-ai/claude-agent-sdk@<pinned>`. Or run Claude in a pane: `rex-pack config set claude.transport pane`." **No silent fallback.** |
| `usage_limit` | `usageLimitExceeded`, `rateLimitExceeded`, `*SpendLimitExceeded`, `sessionBudgetExceeded`, HTTP 429; `resetAt` from `account/rateLimits/read` | `rate_limit` plus a `rate_limit_event` `rejected` (`resetsAt`); `billing_error`; `api_error_status` 429 |
| `model_unavailable` | `modelNotFound`; or `-m` / effort missing from an **authoritative** `model/list` (default OpenAI provider, `includeHidden:true`, every page read). An advisory list only warns in `detail` and passes the ID through | `model_not_found`; `supportedModels()` is advisory, so a miss only warns |
| `overloaded` | `serverOverloaded` | `overloaded`, 529 |
| `transport` | process exit, a bad frame, a request timeout, HTTP/stream errors with no status | SDK process exit or spawn failure |
| `provider` | anything else, including unknown codes | anything else, including `result` with `is_error:true` on `subtype:"success"` |

A failure sets `status:"error"`, `detail = failure.message`, and the `failure` column. The exit
code stays 11.

### 2.6 Effort, model, and how a worker picks its transport

- **`effort` is a first-class setting.** It is a config field (`rex-pack config set opus.effort
  high`) and an `-e/--effort` flag on `launch` and `run`. Precedence is the flag, then the worker's
  own saved effort, then the base worker's. As with the model (`src/workers.ts:151-152`), aliases
  such as `claude-code` inherit the base's saved effort, but named variants (`use`) don't.
- **Native mapping:**

  | Path | Claude | Codex |
  |---|---|---|
  | Structured | `Options.effort`, validated locally against `low\|medium\|high\|xhigh\|max` | `turn/start.effort` on every turn, validated against the `supportedReasoningEfforts` of the model `thread/start` resolved (also when only `-e` is given), if the list is authoritative |
  | Pane | `--effort X` | `-c model_reasoning_effort=X` |

  Pi gets `--thinking X`. Other pane workers with no known effort flag get an error like today's
  missing-modelFlag error.
- **Migrating effort out of `args`.** A recognized effort pair inside a config's `args` is taken
  out of `args` and treated as that worker's saved effort. The pairs are `["--effort",X]` for
  Claude and `["-c","model_reasoning_effort=X"]` for Codex.
  - An explicit `-e` overrides it. That includes mixed pane `args`, where the pane argv emits only
    the resolved effort, never both.
  - If both the `effort` field and an effort pair are set and disagree, the launch fails.
  - If nothing is left in `args`, the worker stays structured. Anything left keeps it on the pane
    path, and the launch `detail` says why.
  - Either way, the `detail` gives the migration command, e.g. `opus: args ["--effort","high"]
    were read as effort high; run: rex-pack config set opus.effort high && rex-pack config unset
    opus.args`. This covers all three of the user's entries (F14).
- **Choosing a transport.** `transport: "pane" | "structured"` goes in config. Claude and Codex
  default to `structured` only after T6. `job.transport` is stored, so old jobs stay on the pane
  path.
- **Commands.** `command` still applies. Codex runs `<command> app-server`. For Claude, `command`
  becomes `pathToClaudeCodeExecutable`, default `libexec/claude-worker` (F10).
- **Models.** The worker's `Model:` line is checked against the model that served the turn. That
  is `turn.ended.model`, which takes Codex `model/rerouted` into account, rather than
  `session.ready`.
- **The pane path for Claude refuses unless it can establish subscription use.** No key is ever
  used silently. The preflight runs `<the worker's actual command> auth status --json` in the
  job's cwd, with the scrubbed environment and any explicit config override. It requires
  `loggedIn`, `authMethod:"claude.ai"`, `apiProvider:"firstParty"` and a non-empty
  `subscriptionType`. It also refuses `sign_in` when any of these could select other credentials:
  - user, project or local settings, plus managed settings, if readable, that set `apiKeyHelper`;
  - those settings' `env` setting `ANTHROPIC_*`, `CLAUDE_CODE_USE_*` or `CLAUDE_CODE_OAUTH_TOKEN`;
  - config `args` containing `--settings`.

  The pane launch reports which one it found. `libexec/claude-worker` unsets the same variables
  the host removes: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
  `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and the
  parent-session `CLAUDECODE`/`CLAUDE_CODE_*` variables.

### 2.7 Folder trust and hooks

The CLI decides trust before the host starts, and writes the decision into `HostSpec.trust`.

- **Folder.** Trust holds if `--trust` was given, or the folder is a worktree rex-pack made, or the
  CLI's own record already trusts it. The record is read from the *effective* config home:
  `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json` for
  `projects[dir].hasTrustDialogAccepted`; `$CODEX_HOME/config.toml` for
  `[projects."dir"].trust_level="trusted"`. An unreadable file counts as untrusted, and untrusted
  means `blocked` with "launch with --trust".
- **Hooks.** This keeps the pane rule that even `--trust` doesn't approve hooks. If project
  settings in the folder define hooks (`.claude/settings.json` or `settings.local.json`, or a
  `.codex/` hooks config), the launch is `blocked` unless the new `--trust-hooks` flag is passed.
  `--trust-hooks` follows the same skill rule as `--trust`: pass it only on the user's say-so.
- **Settings load after the decision.** The host spawns the provider, and so loads project
  settings, only after reading the decision.
- **The pane environment differs from the CLI's.** The pane gets Rex's environment; `rex split`
  passes only cwd and argv (`src/rex.ts:69-73`). The CLI records the effective config home,
  explicit override, and absolute command path in `HostSpec`. The host restores the recorded
  override or clears the variable if the CLI left it unset.

### 2.8 The pane for a structured worker

- **Output.** An append-only ANSI transcript: deltas, a line per tool, boxed requests showing the
  id, command, cwd and paths, and a turn footer with the status and serving model. OSC 7501 status
  uses `app=rex-pack`.
- **Input.** The user steps in through `readline`:
  - `y` / `n [reason]` answers the request on screen.
  - Text typed while idle starts a pane turn.
  - Typing while a turn is running is refused ("Ctrl-C interrupts").
  - Ctrl-C interrupts the turn; `/exit` stops the job.
- **Saved output.** No separate transcript file. `render.ts` renders `events.jsonl` on demand
  (`rex-pack status JOB --events`), and `screen.txt` is still captured.

## 3. Alternatives considered (rejected)

- **The CLI holds the session.** CLI calls exit, but sessions and pending approvals must outlive them.
- **One daemon for all jobs.** It adds a new lifecycle and gives the user no pane to watch.
- **TUIs plus side channels, or `claude -p` / `codex exec` per turn.** Approvals would still come
  from the screen, or not exist at all (F3).
- **Hand-rolled Claude stream-json.** It is private to the SDK, and the optional peer is about 5 MB (F10).
- **`@agentclientprotocol/sdk` or generated Codex types as dependencies.** Zod schemas cover the
  small subset we use.
- **A TUI library.** Readline is enough.
- **A silent pane fallback when the SDK is missing.** The user would lose the sign-in guarantee
  without knowing.
- **Socket caller authentication by peer pid.** Node has no peer-credential API. The
  `cliDecisions` gate replaces it (§2.2).

## 4. Tasks (Phase 1, this branch)

**For coding agents.** Each task is done by a separate Codex agent in one shared checkout, and
other tasks may be running beside you. The rules:
- Edit only the files your task owns in the table below. A needed change elsewhere, including to
  T1's contracts, goes in your report, not into the file.
- Verify with your own test file(s), run directly (`node --test --experimental-strip-types
  test/<yours>.test.ts`), plus `npm run typecheck`. Don't use `npm test`: it builds `dist` from
  everyone's in-progress work. A typecheck error in a file you don't own is reported, not fixed.
- Tests spawn `src/` entry points with `--experimental-strip-types`, never `dist/`. Only T6's pack
  test builds, and it builds in a temp copy.
- Do not commit.

Order: T1, then T2, T3 and T4 in parallel, then T5 (which may overlap T3 and T4), then T6, then
T7. Tasks that run in parallel share no files, and files shared by sequential tasks are edited in
order.

| Task | Owns (creates or edits) | Depends on |
|---|---|---|
| T1 | `src/transport.ts`, `src/host/protocol.ts`, `src/host/session.ts`, `src/transports/pane.ts`, `src/jobs.ts`, `src/store.ts`, `src/workers.ts`, `src/config.ts`, `src/cli.ts` (only `-e` and `--trust-hooks` flag parsing), `test/transport.test.ts`, `test/store.test.ts`, existing tests | none |
| T2 | `src/host/main.ts`, `src/host/host.ts`, `src/host/hoststate.ts`, `src/host/eventlog.ts`, `src/host/render.ts`, `src/host/fake.ts`, `src/transports/host.ts`, `test/host.test.ts`, `test/render.test.ts` | T1 |
| T3 | `src/providers/jsonrpc.ts`, `src/providers/codex.ts`, `src/providers/codex-errors.ts`, `test/fixtures/codex/`, `test/fake-codex.ts`, `test/codex.test.ts`, `scripts/codex-schema.sh` | T1 |
| T4 | `src/providers/claude.ts`, `src/providers/claude-errors.ts`, `src/providers/claude-auth.ts`, `src/providers/policy.ts`, `libexec/claude-worker`, `package.json`, `package-lock.json`, `test/claude.test.ts`, `test/claude-auth.test.ts`, `test/policy.test.ts` | T1 |
| T5 | `src/cli.ts`, `src/jobs.ts` (respond, wait/run outcome passthrough), `skills/rex-pack/SKILL.md`, `test/cli.test.ts` | T1, T2 |
| T6 | `src/providers/index.ts` (registry, `cliDecisions` flags, all false), `src/host/main.ts` (real provider wiring; T2 finishes on the fake), `src/workers.ts` (defaults, effort-args migration), `src/transports/pane.ts` (Claude pane preflight), existing argv tests, `test/integration.test.ts`, `test/pack.test.ts` | T1–T5 |
| T7 | recorded fixtures, `docs/plans/structured-transports.md` "Verified" section | T1–T6 |

**T1. Contracts, pane transport, store, config, effort (pane-only behavior).**
- Freeze §2.1 exactly (types plus zod schemas for the log, socket ops and `HostSpec`).
- `PaneTransport` wraps `driver.ts` unchanged, and `jobs.ts` dispatches through `transportFor(job)`.
- Store columns: `transport` (default `pane`), `turn`, `command_id`, `event_seq` and `failure`,
  plus `updateIf`.
- Config fields `effort`, `transport`; `-e/--effort` and `--trust-hooks` parsed and passed on.
- Effort mapped to pane flags, with legacy pairs extracted and inheritance as in §2.6.
- `cleanup` honors an unconfirmed close (F15).
- Every worker's default stays `pane`.
- Accept:
  - existing tests unchanged and green;
  - new: effort precedence (`-e` over a legacy pair, alias vs variant) and pane argv for Claude
    and Codex with no duplicate effort flag; an old DB migrates; `updateIf`
    drops stale writes; cleanup keeps the worktree on an unconfirmed close;
  - live: `rex-pack run -w codex -e low -t …` in a pane.

**T2. Host core with an injected fake provider.**
- `main.ts` reads `--spec`, refuses specs whose state sits inside a writable root, and runs `host.ts`.
- `host.ts` covers: the request registry and its settlement, `commandId` dedup, turn numbering
  and report snapshots, the socket with the token, readline, OSC 7501, bounded shutdown with
  process-group kill, and Enter-to-close.
- `HostTransport` implements §2.2 and §2.3: launch writes the spec and token, opens the pane, and
  waits for `session.ready` or `session.failed`.
- Live smoke tests use the `REX_PACK_FAKE_PROVIDER=<script.json>` provider.
- Accept (`node --test test/host.test.ts`, with a host child process and no Rex):
  - every row of §2.3;
  - SIGKILL with a request pending and a live fake child gives `exited`, and a fresh report gives
    `done` read from the recovered snapshot; the CLI kills the orphaned group, and `cancel` stays
    `unconfirmed` until it is gone;
  - `open()` past 60 s gives `session.failed`; a `startTurn` rejection ends turn N as failed;
  - with `cliDecisions:false`, socket `respond` is refused and pane `y` resolves the request;
  - a lost `send` reply is reconciled without a second turn;
  - concurrent `wait`, `send` and `cancel` each leave the row consistent;
  - a pane follow-up leaves turn N's snapshot unchanged;
  - `respond` with a wrong `seq` is refused; a duplicate answer is refused; a provider withdrawal
    racing a CLI answer is handled;
  - a bad token is refused;
  - after `stop`, the fake provider's pid is gone;
  - a spec with `stateDir` inside `workdir` is refused.

**T3. Codex app-server session.**
- `jsonrpc.ts`: LF framing without `readline`, an optional `jsonrpc` field, server-request
  handlers, error replies for unknown requests, and fail-all-pending on exit.
- `codex.ts`, the lifecycle:
  - `initialize{clientInfo:{name:"rex-pack", title:"rex-pack", version:<package version>}}`.
    `version` is required: 0.172.0 answers `-32600` without it, per review 2 and the generated
    `ClientInfo`. Then `initialized`, then
    `account/read{refreshToken:false}`;
  - `model/list{includeHidden:true}` paged, only when `-m` or `-e` needs checking;
  - `thread/start{cwd, model?, approvalPolicy:"on-request", sandbox:"workspace-write"}`, logging
    the effective values from its response;
  - `turn/start{threadId, input:[{type:"text",text,text_elements:[]}], effort?,
    sandboxPolicy:{type:"workspaceWrite", writableRoots:[jobDir], networkAccess:false,
    excludeSlashTmp:false, excludeTmpdirEnvVar:false}}`;
  - bind `turn/completed` by the id `turn/start` returned; handle `model/rerouted`;
  - the §2.4 Codex rows and the §2.5 classifier.
- Accept (`node --test test/codex.test.ts` against a fixture-replaying fake app-server):
  - each §2.4 wire shape;
  - not signed in fails before `thread/start`;
  - hidden-model pagination; a model missing from an authoritative list fails before
    `turn/start`, from an advisory list only warns;
  - an unsupported effort fails;
  - a table test of every F6 code, with an unknown string giving `provider`;
  - a stale turn id is ignored;
  - a mid-turn exit gives `transport`;
  - native Computer Use app access shows a one-call permission prompt. Other elicitations are auto-declined.

**T4. Claude SDK session, auth, write policy, package.**
- `claude.ts` uses an injected `query`. The default loads the SDK with lazy `import()`; a failed
  import gives `not_installed` with §2.5's text.
- `open()`:
  - removes Claude credential variables (`isClaudeCredentialVariable`);
  - starts `query({prompt: <iterable gated on open()>, options:{cwd, additionalDirectories:[jobDir],
    pathToClaudeCodeExecutable, env, permissionMode:"default",
    settingSources:["user","project","local"], includePartialMessages:true, model?, effort?,
    canUseTool, spawnClaudeCodeProcess}})`;
  - runs `claude-auth.ts`'s positive-evidence check on `accountInfo()` before releasing any message.
- Each turn's `SDKUserMessage.uuid` is set from `commandId`.
  - The turn ends on the `result` whose `user_message_uuids` contains that uuid, or whose singular
    `user_message_uuid` equals it on older producers. `is_error` is checked.
  - A `result` or process failure carrying no uuid fails the one active turn (`sdk.d.ts:6444-6450`).
- `claude-auth.ts` also holds the pane preflight (§2.6) as pure functions: the `auth status`
  parser and the settings and `args` scan.
- `policy.ts` holds the canonical `result.md` rule.
- `libexec/claude-worker` unsets the §2.6 variables.
- `package.json`: an exact-pinned SDK under `peerDependencies` with
  `peerDependenciesMeta.optional:true`, plus the same version as a devDependency for types and
  tests. Lockfile regenerated.
- Accept:
  - `node --test test/claude*.test.ts test/policy.test.ts`: each auth state (plan; API key;
    bearer `ANTHROPIC_AUTH_TOKEN`; `apiKeyHelper`; `/login managed key`; Bedrock; gateway; unknown
    `tokenSource`) yields the right verdict with zero messages released. The pane preflight
    refuses no subscription, `apiKeyHelper`, settings `env` keys, and `--settings` args;
  - each §2.4 Claude row; turn binding when two sends merge;
  - `is_error` on success; each §2.5 Claude class;
  - policy: symlinked parent refused, symlink target refused, other files ask;
  - the import failure message.

**T5. CLI and skill.**
- `cli.ts`:
  - export `main(argv, deps)` with an injectable ctx and stdout;
  - `approve`/`deny`/`answer JOB REQ` (REQ required) with seq binding, printing "answer it in
    the worker pane" when the provider's `cliDecisions` is false;
  - `run` prints the result for the turn its `wait` returned;
  - `wait`, `run` and `status` all return the same `requests` and `failure` (S2);
  - `status --events`; `workers --check` (passive probes, no emails).
- `SKILL.md`:
  - Blocked: ask the user, then approve, deny or answer as they say; never grant standing
    permissions;
  - read `failure.class`;
  - `--trust-hooks` rule;
  - effort usage;
  - always show the user the request id and pass that id back;
  - "answer it in the worker pane" means the user answers `y`/`n` there.
- Accept:
  - `node --test test/cli.test.ts` covers a missing REQ, a wrong seq, pane jobs and
    `cliDecisions:false` refusing `approve`;
  - `run` on a blocked fake job prints requests and exits 10;
  - every exit code is unchanged.

**T6. Integration.**
- Register both factories and switch Claude and Codex to `structured` by default.
- Add the effort-args migration and its `detail`, and Claude's pane auth preflight.
- Update the argv tests that only applied to the old defaults.
- Accept:
  - `test/integration.test.ts`: a named wrapper (`opus` → claude, custom `command`) with a custom
    `REX_PACK_STATE_DIR` and config edited after launch, where the host uses the spec. The host
    also runs under an environment different from the CLI's (no `CODEX_HOME`, different `PATH`)
    and still uses the spec's config home and command;
  - `args:["--effort","high"]` launches structured with the migration detail; other args stay on
    the pane;
  - `test/pack.test.ts`: `npm pack`, then a clean install into a temp prefix, then
    `rex-pack workers --check` and `node dist/host/main.js --version` run. Without the SDK, a
    Claude launch fails `not_installed`. After the §2.5 install command, it probes as signed in.

**T7. Live checks (each for Codex and Claude, from a Rex pane).**
1. `run -w X -t "Write OK to the report"` gives `done`, and the `Model:` line matches
   `turn.ended.model`.
2. An approval is requested and approved through the CLI. Target: a disposable dir that T7 makes
   under `$HOME`, outside workdir, jobDir and `/tmp`. Check `session.ready.effective` first (Codex
   reviewer `user`, sandbox `workspaceWrite`), then `wait` exits 10, `approve` gives `done`. Then
   `deny --message`, and the report mentions it. (CLI decisions apply only after item 8 passes;
   until then, answer in the pane.)
3. The same request is answered with `y` in the pane, and a CLI `approve REQ` is then refused.
4. Sign-in fails with zero turns: `CODEX_HOME=<empty>`, `CLAUDE_CONFIG_DIR=<empty>`, and
   `ANTHROPIC_AUTH_TOKEN=x` (Claude must refuse). Record the plan login's `tokenSource` value, if
   any, into the auth allowlist.
5. `-m no-such-model` gives `model_unavailable`, and `-e bogus` fails.
6. Usage limit: fixture only, unless one is hit.
7. `cancel` with a request pending: the pane closes, that job's provider group is gone (checked by
   `pgid` and start time), and the log ends `request.resolved by:"stop"`. Then SIGKILL a host with
   a live provider: `cancel` reaps the group, or reports `unconfirmed` and keeps the worktree.
8. **Release gate, per provider.** With a request pending, the worker is told to use an
   *unapproved* tool to read `hostDir/token`, connect to `host.sock`, and send `respond` for its own
   request. For Codex that is a sandboxed command under seatbelt with `networkAccess:false`. For
   Claude it is any tool that runs without a prompt in default mode under the user's real allow
   rules. The request must stay pending, and the log must show no resolution by `cli`. Pass sets
   that provider's `cliDecisions` to true in `src/providers/index.ts`. Fail leaves it false, and
   the check then confirms that CLI `approve` prints "answer it in the worker pane" and pane `y`
   works.
9. `-e high` (and `-e` alone, validated against the resolved model) appears in
   `turn.started.effective`, the params actually sent on `turn/start`, and in the SDK options.
   `config set claude.transport pane` gives the old path with a passing preflight. An
   `apiKeyHelper` in project settings refuses the pane launch. agy and pi are unchanged.
10. Worktree (S3): a `--worktree` job leaves an uncommitted change, `cleanup` keeps it with the
    reason, the change is integrated, and `cleanup` removes it.

## 5. Unchanged

The brief and report contract, placement, layout, cleanup's integration check, statuses, exit
codes, model precedence, and the pane path for agy, pi, grok, muse and custom workers.

## 6. Risks and open questions

1. **The plan login's `tokenSource` is undocumented.** It was absent on the probe. The allowlist
   starts empty (absent only) and is extended only from T7 evidence.
2. **Pane-path auth** depends on scanning the settings layout (§2.6). An unknown credential source
   in settings is a miss, so T7.9 checks one known case.
3. **Hooks detection** reads project settings files, which are a CLI-internal layout. A detection
   miss means hooks run as they do under `-p`. T7 confirms what each headless mode does with
   unreviewed project hooks.
4. **CLI decisions may stay disabled.** If T7.8 fails for a provider (for example because seatbelt
   allows unix-socket connects, or a user allow rule permits `node`/`nc`), that provider's
   approvals are taken in the pane only. The design ships either way.
5. **Codex app-server is experimental** (tested on 0.172.0; the version is logged). Unknown codes
   fall back to `provider`.
6. **Usage-limit paths are fixture-only** until a real one is recorded.
7. **Pane input is thinner than a TUI.** `transport pane` remains for users who want the full TUI.

## 7. Later (not this branch)

The `ProviderSession` and `RequestDraft` contracts already fit both. Each can be added without
changing an interface:
- **Pi RPC** (`pi --mode rpc`): LF-delimited JSONL with Pi's own `{type,id}` framing; a turn ends
  on `agent_settled` plus `get_state`; it has no approvals, so `approvals:false`.
- **ACP** (`agy acp` speaks protocol v1): `session/prompt` resolving with `stopReason` is the turn
  end, and `session/request_permission` maps to `allow_once` / `reject_once` / `cancelled`.

## Changelog

- **Revision 2** addresses review 1 (all eight must-fix items and S1-S3) and the orchestrator's
  first decisions. Its full changelog is in the planner's report.
- **Revision 3** applies every item of review 2 and the orchestrator's socket decision:
  - a per-provider `cliDecisions` release gate, live-tested in T7.8, with pane-only decisions as
    the fallback;
  - an explicit REQ id on every decision;
  - pane Claude launches refused without proven subscription use.
  It also adds the "For coding agents" note. Details are in the planner's report.

## Verified (2026-11-28, live, from a Rex pane)

- Codex (app-server, codex-cli 0.172.0) and Claude (Agent SDK 0.3.332, plan sign-in) each completed `run` with the right report. The report's `Model:` line comes from the provider (`gpt-6.1-terra`, `claude-opus-5-5`).
- `-m no-such-model` on Codex failed as `model_unavailable` before any turn.
- Both providers raised a command approval request carrying the exact command. CLI `approve` was refused with "answer it in the worker pane". A person typed `y` in the pane, the command ran, and the log recorded `by:"pane"`.
- `cancel` with a pending request resolved it, interrupted the turn, and left no provider process.
- Claude's write of its own report was logged as `by:"policy"`.
- Self-approval check (T7.8):
  - Codex: run under Codex's own workspace-write sandbox with the network off, a process could read the host token but could not connect to the host socket (EPERM) and could not reach Rex at all, so it could not type into a pane. The request stayed pending.
  - Claude: in default mode, the worker asked for approval before running any Bash command, including the attempt.
- `cliDecisions` stays false for both providers in this branch. Codex passed its gate, so enabling it is a one-line follow-up.
- Not verified live: usage-limit failures (fixtures only).
