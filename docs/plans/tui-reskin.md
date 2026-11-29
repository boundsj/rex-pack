# Plan: structured worker pane reskin

Status: implementation plan, 2026-11-28. Repo: `rex-pack` (TypeScript, Node >=26, Zod 4).

Goal: replace the raw `[started]` / `[completed]` tool-event dump in the structured worker pane (`src/host/host.ts`, `src/host/render.ts`, `src/host/hoststate.ts`) with a scannable, aligned TUI: a header card, wrapped agent narration, one completed line per action with plain verbs, timings, diff/test counts and exit codes, prominent yellow approval boxes with unchanged input semantics, an in-place live footer with spinner and progress bar, and a finish card. Job states, CLI output, brief/report contracts, and approval/security policy do not change.

---

## 1. Event and `HostSpec` additions

**No new `LogEvent` or `SessionEvent` type is added.** All new data rides as optional fields on the existing `tool` event and `HostSpec`, so old `events.jsonl` logs and `spec.json` files continue to parse unchanged.

### 1.1 `tool` event schema (`src/host/session.ts` and `src/host/protocol.ts`)

Define the shared Zod fragments in `src/host/session.ts` (matching how `Failure` and `RequestDraft` are shared today) and spread them into `LogEvent`'s `tool` member in `src/host/protocol.ts`:

```ts
// src/host/session.ts
export const ToolKind = z.enum(["read", "edit", "run", "search", "test", "web", "agent", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const ToolLines = z.strictObject({
  added: z.int().nonnegative(),
  removed: z.int().nonnegative(),
});
export type ToolLines = z.infer<typeof ToolLines>;

export const ToolTests = z.strictObject({
  passed: z.int().nonnegative().exactOptional(),
  failed: z.int().nonnegative().exactOptional(),
  skipped: z.int().nonnegative().exactOptional(),
  total: z.int().nonnegative().exactOptional(),
});
export type ToolTests = z.infer<typeof ToolTests>;

export const ToolProgress = z.strictObject({
  current: z.int().nonnegative(),
  total: z.int().positive().exactOptional(),
  label: z.string().exactOptional(),
});
export type ToolProgress = z.infer<typeof ToolProgress>;

export const ToolStatus = z.enum(["started", "progress", "completed", "failed"]);
export type ToolStatus = z.infer<typeof ToolStatus>;

export const ToolFields = {
  id: z.string(),
  status: ToolStatus,
  title: z.string(),
  kind: ToolKind.exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  exitCode: z.int().exactOptional(),
  durationMs: z.int().nonnegative().exactOptional(),
  lines: ToolLines.exactOptional(),
  tests: ToolTests.exactOptional(),
  progress: ToolProgress.exactOptional(),
} as const;
```

In `src/host/session.ts`, the `tool` member of `SessionEvent` becomes:

```ts
| ({ type: "tool"; nativeTurnId: string } & z.infer<z.ZodObject<typeof ToolFields>>)
```

In `src/host/protocol.ts`, the `tool` member of `LogEvent` becomes:

```ts
event.extend({
  type: z.literal("tool"),
  nativeTurnId: z.string(),
  ...ToolFields,
})
```

Rules:
- `"progress"` is additive to `ToolStatus`: providers or tools with structured progress (e.g. ACP `tool_call_update` with `in_progress`, or batched test runners) emit `status: "progress"` without creating a duplicate action or emitting a permanent line. Existing logs with `"started" | "completed" | "failed"` parse identically.
- Raw command stdout/stderr, file contents, and secret values are **never** written to `events.jsonl`. Providers parse `lines` and `tests` in memory and emit only those counts.
- URLs placed in `title` (`web` tools) must be redacted to `origin + pathname` (no userinfo, query string, or fragment).

### 1.2 Duration calculation

1. If the finished `tool` event (`completed` or `failed`) carries a provider-reported `durationMs` (e.g. Codex `commandExecution.durationMs`, `mcpToolCall.durationMs`, `dynamicToolCall.durationMs`, Claude `GlobOutput.durationMs`), use it.
2. Otherwise, the view-state reducer computes `Math.max(0, Date.parse(finished.at) - Date.parse(started.at))` from the `at` timestamps of the matching `id`'s `started` and finished `LogEvent`s.
3. `EventLog.append(...)` in `src/host/eventlog.ts` changes return type from `void` to `LogEvent` (returning the parsed `record` it just appended), so live `host.ts` and offline replay pass the exact same timestamped `LogEvent` into `reduceEvent`.
4. While an action is in progress, the live footer displays `Math.max(0, nowMs - action.startedAtMs)` on the spinner tick.

### 1.3 Header metadata (`HostSpec` + `hoststate.ts`)

Current `HostSpec` already has `provider`, `model`, `effort`, `approvals`, and `workdir`, but lacks worker name (`sol` vs `codex`), custom `--label`, and non-worktree git branch. Smallest backwards-compatible change:

- Add three `.exactOptional()` fields to `HostSpec` in `src/host/protocol.ts` (using `.exactOptional()`, not `.default()`, so existing `HostSpec` strict round-trip tests in `test/transport.test.ts` stay untouched):
  ```ts
  worker: z.string().min(1).exactOptional(),
  label: z.string().min(1).exactOptional(),
  branch: z.string().min(1).exactOptional(),
  ```
- In `src/transports/host.ts` (`HostTransport.launch`), pass:
  - `worker: worker.name`
  - `...(job.label !== job.id ? { label: job.label } : {})`
  - `...(job.branch ? { branch: job.branch } : {})`
- In `src/host/hoststate.ts`, add `gitBranch(workdir: string): string | null`: runs `execFileSync("git", ["-C", workdir, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"] })`, falling back to `rev-parse --short HEAD` for detached HEAD, returning `null` outside git or on error.
- At host startup (`src/host/host.ts`), build `HeaderInfo` with `worker: spec.worker ?? spec.provider`, `label: spec.label`, `branch: spec.branch ?? gitBranch(spec.workdir)`.

---

## 2. Renderer design

### 2.1 Module layout and signatures

All formatting, summarization, and state reduction stay pure (zero TTY/process I/O). Only `tty.ts` and `host.ts` touch `process.stdout` / `readline`.

| File | Responsibility | Key exports |
|---|---|---|
| `src/host/tool-summary.ts` | Pure command classification, script summarization, test-count parsing, diff-line counting, URL redaction, path shortening | `redactedUrl(value)`, `shortenPath(path, workdir?, home?)`, `unwrapShellCommand(raw)`, `detectTestCommand(cmd)`, `parseTestCounts(output)`, `summarizeCommand(raw, opts?)`, `countDiffLines(diff)`, `countTextDiff(oldText, newText)` |
| `src/host/format.ts` | Display width, emoji/CJK measurement, truncation, wrapping, ANSI color, UTF-8/ASCII glyph table, box and progress-bar primitives | `RenderOptions`, `detectRenderOptions(env?, stdout?)`, `displayWidth(text)`, `truncateWidth(text, maxWidth, utf8?)`, `wrapWidth(text, maxWidth)`, `formatDuration(ms)`, `formatClock(iso)`, `renderBox(lines, opts)`, `renderProgressBar(current, total, width, utf8)` |
| `src/host/render.ts` | Pure view-state reducer and component renderers; preserves all existing public exports | Existing: `safeText`, `renderRequest(req, opts?)`, `renderQuestionPrompt`, `renderEvent`, `renderEvents`, `statusOsc`. New: `HeaderInfo`, `ViewState`, `CommitItem`, `createViewState(header)`, `reduceEvent(state, event)`, `renderCommit(item, opts)`, `renderHeader(header, opts)`, `renderTurnHeader(turn, at, opts)`, `renderNarration(text, opts)`, `renderAction(action, opts)`, `renderInProgress(action, frame, nowMs, opts, extra?)`, `renderStatusLine(state, frame, nowMs, opts)`, `renderLiveFooter(state, frame, nowMs, opts)`, `renderFinishCard(outcome, opts)`, `renderTranscript(header, events, opts?)` |
| `src/host/tty.ts` | Thin stateful TTY output manager (injectable stream + `isTTY` + `columns` for unit tests) | `PaneWriter`: `commit(text)`, `updateLive(lines)`, `pauseLive()`, `resumeLive()`, `clearLive()`, `resize(columns)`, `stop()` |
| `src/host/host.ts` | Host lifecycle, event log, `PaneWriter` + spinner timer wiring, unchanged input/approval/OSC/socket logic | `runHost(spec, factory, options?)` |

### 2.2 View-state reducer (`src/host/render.ts`)

```ts
export interface HeaderInfo {
  worker: string;
  label?: string;
  provider: string;
  model: string | null;
  effort: string | null;
  approvals: Approvals;
  workdir: string;
  branch: string | null;
}

export interface InProgressAction {
  id: string;
  kind: ToolKind;
  title: string;
  paths?: string[];
  startedAtMs: number;
  progress?: ToolProgress;
}

export interface FinishedAction {
  id: string;
  kind: ToolKind;
  title: string;
  failed: boolean;
  paths?: string[];
  exitCode?: number;
  durationMs?: number;
  lines?: ToolLines;
  tests?: ToolTests;
}

export interface FinishOutcome {
  status: "completed" | "interrupted" | "failed";
  reportSaved: boolean;
  failure?: Failure;
  durationMs: number | null;
}

export type CommitItem =
  | { kind: "header"; header: HeaderInfo }
  | { kind: "turn"; turn: number; at: string }
  | { kind: "narration"; text: string }
  | { kind: "action"; action: FinishedAction }
  | { kind: "request"; request: PendingRequest; hideQuestions?: boolean }
  | { kind: "resolved"; id: string; outcome: string; by: string }
  | { kind: "finish"; outcome: FinishOutcome }
  | { kind: "notice"; text: string };

export interface ViewState {
  header: HeaderInfo;
  headerPrinted: boolean;
  phase: "starting" | "ready" | "working" | "blocked" | "done" | "failed" | "exited";
  turn: number | null;
  turnStartedAtMs: number | null;
  actionCount: number;
  inProgress: Map<string, InProgressAction>;
  lastActionLabel: string | null;
  activeProgress: ToolProgress | null;
  pendingRequests: Map<string, PendingRequest>;
}

export function reduceEvent(
  state: ViewState,
  event: LogEvent,
): { state: ViewState; commit: CommitItem[] }
```

Key transitions:
- `session.ready`: update `header.model = event.model ?? state.header.model`; emit `{ kind: "header", header }` once (`headerPrinted = true`); set `phase = "ready"`.
- `session.failed`: if `!headerPrinted`, emit `header` first; emit `{ kind: "finish", outcome: { status: "failed", reportSaved: false, failure: event.failure, durationMs: null } }`; set `phase = "failed"`.
- `turn.accepted`: set `turn = event.turn`, `turnStartedAtMs = Date.parse(event.at)`, `phase = "working"`, clear `inProgress`, `activeProgress`, reset `actionCount = 0` (per-turn count); emit `{ kind: "turn", turn: event.turn, at: event.at }`.
- `model`: update `header.model = event.model` (used for subsequent turns/metadata; top header card is never cursor-rewritten).
- `message`: if `event.text.trim().length > 0`, emit `{ kind: "narration", text: event.text }`.
- `tool`:
  - `status === "started"`: store `InProgressAction` in `inProgress` (inferring `kind`/`title` via `summarizeCommand` only when `event.kind === undefined` for legacy logs). Emit **nothing** to `commit`. Update `activeProgress` if `event.progress` is present.
  - `status === "progress"`: merge into existing `inProgress.get(event.id)` (or create if unseen), update `activeProgress`. Emit **nothing** to `commit`.
  - `status === "completed" | "failed"`: remove from `inProgress`, increment `actionCount`, compute `durationMs = event.durationMs ?? (prev ? Math.max(0, Date.parse(event.at) - prev.startedAtMs) : undefined)`, clear `activeProgress` if no remaining in-progress action has progress, update `lastActionLabel`, and emit one `{ kind: "action", action }` to `commit`.
- `request.opened`: add to `pendingRequests`, set `phase = "blocked"` if `event.request.blocking`. Emit `{ kind: "request", request }` (in `host.ts`, `updatePane()` controls when a queued request is displayed so only one request is shown at a time, preserving existing multi-request sequencing).
- `request.resolved`: delete from `pendingRequests`, restore `phase` to `"working"` if `turn !== null` and no blocking requests remain, emit `{ kind: "resolved", id, outcome, by }`.
- `turn.ended`: clear `inProgress` and `activeProgress`; compute `durationMs = turnStartedAtMs !== null ? Math.max(0, Date.parse(event.at) - turnStartedAtMs) : null`; set `phase = event.status === "completed" ? "done" : "failed"`; emit `{ kind: "finish", outcome: { status: event.status, reportSaved: event.report !== null, failure: event.failure, durationMs } }`.
- `session.exited`: set `phase = "exited"`.

### 2.3 Visual layout, verbs, color, and fallback

- **Sanitization invariant**: every untrusted provider string passes through `safeText()` **before** display-width calculation, truncation, wrapping, or ANSI color wrapping.
- **Plain verbs per `ToolKind`** (completed / in-progress):
  - `read`: `Read` / `Reading` (`📖`)
  - `edit`: `Edited` / `Editing` (`✏️`, always U+270F + U+FE0F)
  - `run`: `Ran` / `Running` (`⚡`)
  - `search`: `Searched` / `Searching` (`🔎`)
  - `test`: `Ran tests` / `Running tests` (`🧪`)
  - `web`: `Fetched` (if URL) or `Searched web` (if query) / `Fetching` or `Searching web` (`🌐`)
  - `agent`: `Delegated` / `Delegating` (`🤖`)
  - `other`: `Ran` / `Running` (`🔧`)
- **Action line layout** (one line per finished action, right-aligned metadata on the right edge of `contentWidth = Math.min(options.width, 100)`):
  - Left: `   ✅ 🔎 Searched grok binary for permission settings` (or `   ❌ 🧪 Ran tests · test/acp.test.ts · 2 failed`)
  - Right (dim timings, green `+N`, red `−M`, red `exit N`): `+12 −3  0.4s` or `exit 1  3.1s`
  - If `leftWidth + 2 + rightWidth > contentWidth`, truncate `left` with `…` so the line never wraps and right-side exit code / duration stay visible.
- **Header card**: 2 content lines inside a rounded box (`renderBox`):
  - Line 1: `🤖 <worker>[ (<label>)]  ·  <ProviderLabel>[ <model>]  ·  🧠 <effort>  ·  🛡️ <auto|ask> approvals` (omit effort segment when `effort === null`; omit model when `model === null`).
  - Line 2: `📁 <shortened workdir>[  ·  🌿 <branch>]` (omit branch segment when `branch === null`).
- **Turn header**: `\n ▶ Turn <N> · <HH:MM>` (blank line above for visual separation).
- **Agent narration**: `   💬 ` on line 1, 6-column hanging indent on wrapped continuation lines (`wrapWidth(text, contentWidth - 6)`), preserving blank-line paragraph breaks.
- **Approval box** (`renderRequest(request, options?)`):
  - Rounded yellow border (ASCII `+---+` and no color when `!utf8` / `!color`) with top title `✋ Approval needed · <id>` (or `✋ Question · <id>`).
  - Body rows: command (`⚡ <cmd>`), directory (`📁 <cwd>`), paths, reason (`💡 <reason>`), scope (`For this tool call only.` / `For the rest of this turn.`), and questions (when not hidden by `host.ts` per-question stepping).
  - Footer inside box (when shown interactively in the pane): `⌨️  y to approve  ·  n to decline` (for approvals) or `⌨️  n to decline` (for questions without structured `questions[]`). Note: containing the exact substring `y to approve` preserves existing `test/host.test.ts:307`.
  - Default `options` for `renderRequest(request)` uses `{ color: false }` so `renderEvents()` (`rex-pack status JOB --events`) and `test/render.test.ts` remain ANSI-free; the live host passes its TTY `RenderOptions` with `color: true`.
  - `renderQuestionPrompt` keeps its exact text contract (preserving `test/render.test.ts` and `test/host.test.ts`).
- **Finish card**: rounded box with green border (`🎉 Done · report saved · <dur>` or `🎉 Done · no report · <dur>`), red border (`💥 Failed · <failure.class> · <failure.message>` plus optional second line `Resets at <failure.resetAt>` when `resetAt` is set), or yellow/dim border (`⏹ Interrupted · <dur>`).
- **Live footer** (`renderLiveFooter`, 0–2 lines, each strictly truncated to `options.width - 1` columns):
  - Optional line 1 (when `inProgress.size > 0`): `   <spinner>  <kindEmoji> <IngVerb> <title> …   <elapsed>` (with ` (+N)` if multiple tools run concurrently).
  - Line 2 (status bar): ` <spinner> working · ⏱️ <turnElapsed> · <N> actions[ · <progressBar> <progress.label> <cur>/<tot> | · <lastAction>]` (or `starting <worker> · ⏱️ <elapsed>` before `session.ready`).
- **Color**: green success (`✅`, `+N`, Done card), red failure (`❌`, `−M`, `exit N`, `N failed`, Failed card), yellow approvals (`renderRequest` box), cyan spinner/turn header, dim timings/paths/separators.
- **Fallback detection (`detectRenderOptions`)**:
  - `color = Boolean(stdout.isTTY) && !(env.NO_COLOR && env.NO_COLOR.length > 0) && env.TERM !== "dumb"`.
  - `utf8 = /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "")`.
  - `width = Math.max(20, stdout.columns ?? 80)`.
  - ASCII glyph substitutions: box `+-|`, separator `|`, minus `-`, ellipsis `...`, turn `>`, spinner `|/-\`, progress `#-`, status `[ok]`/`[fail]`, narration `>`, approval `!`, finish `DONE`/`FAILED`, plain verbs without emoji (avoiding `[read] Read` duplication).

### 2.4 Width and emoji measurement (`src/host/format.ts`)

Zero new dependencies. Use Node's built-in `Intl.Segmenter(undefined, { granularity: "grapheme" })`:
1. Strip ANSI SGR (`/\x1b\[[0-9;]*m/g`) before measuring.
2. Measure each grapheme cluster:
   - `0`: control characters, combining marks (`/\p{Mark}/u`), format chars (`/\p{Cf}/u`) when standalone.
   - `2`:
     - clusters containing `/\p{Emoji_Presentation}/u`
     - clusters containing `/\p{Extended_Pictographic}/u` and `\uFE0F` (VS16, e.g. `✏️`, `🛡️`, `⌨️`, `⏱️`)
     - regional indicator pairs (`/\p{Regional_Indicator}{2}/u`) and keycap sequences (`/[#*0-9]\uFE0F?\u20E3/`)
     - East Asian Wide / Fullwidth codepoints (compact range check covering Hangul Jamo, CJK Radicals/Ideographs/Compatibility, Hiragana/Katakana, Fullwidth Forms, Supplemental CJK).
   - `1`: everything else (ASCII, box drawing, braille spinner, `▶`, `·`, `−`, `…`, `▰`, `▱`).
3. Standardize all emoji constants in `format.ts` so text-default pictographs always include `\uFE0F` (`✏️`, `🛡️`, `⌨️`, `⏱️`) for consistent 2-cell width across modern terminals.
4. `renderBox`: `boxWidth = Math.max(20, Math.min(options.width - 2, 100))`, `innerWidth = boxWidth - 4`. Every body line is truncated (header/finish cards) or wrapped (approval reason/command) to `<= innerWidth`, then right-padded with `innerWidth - displayWidth(line)` spaces. Top title is truncated to `boxWidth - 6`. Box borders **never** wrap, even at 20–40 columns.

### 2.5 Shell command summarization and test parsing (`src/host/tool-summary.ts`)

1. **Unwrap shell wrappers**: strip single outer `(/bin/|/usr/bin/)?(ba|z|da)?sh -*c ['"]...['"]`, leading `cd <dir> && `, and leading `VAR=val ` prefixes when classifying.
2. **Test detection (`detectTestCommand`)**: match `npm test`, `npm t`, `npm run test(:...)?`, `pnpm/yarn/bun test`, `node --test`, `npx? (vitest|jest|mocha)`, `pytest`, `python3? -m pytest`, `uv run pytest`, `cargo test`, `go test`. Extract target file/package arguments (filtering out flags like `--experimental-strip-types`, `-v`, `-k ...`) into `paths` and a concise target string (e.g. `test/acp.test.ts`).
3. **Test count parsing (`parseTestCounts`)** over the last 16 KiB of combined stdout+stderr:
   - `node --test`: `# tests (\d+)`, `# pass (\d+)`, `# fail (\d+)`, `# skipped (\d+)`
   - `pytest`: summary line counts (`(\d+) passed`, `(\d+) failed`, `(\d+) errors?`, `(\d+) skipped`)
   - `cargo test`: sum across every `test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;` line
   - `go test -v`: count `--- PASS:`, `--- FAIL:`, `--- SKIP:` lines
   - `vitest` / `jest`: `Tests\s+...` summary line
   - Returns `ToolTests` only when at least one count is matched.
4. **Multi-line & long script summary**:
   - If provider supplied a description (e.g. Claude `BashInput.description`), sanitize, collapse whitespace, and truncate to 60 cols (still running `detectTestCommand` for `kind: "test"` and `paths`).
   - Heredoc / `-e` / `-c` multi-line scripts (`python3 - <<'EOF'`, `node -e`, `sh <<EOF`): use first non-shebang `# ...` / `// ...` comment if concise, else `<interpreter> script (<N> lines)` (e.g. `node script (14 lines)`).
   - Multi-line command sequences: first meaningful command line (skipping `set -e...`, blank/comment lines, `cd ...`) plus ` (+N lines)`.
   - Single-line commands: if `classifyReadSearch` is enabled and no pipes/redirects, classify `rg`/`grep` -> `search`, `cat`/`head`/`tail`/`sed -n` on one file -> `read`; otherwise `run` with the unwrapped command truncated to 60 cols.

### 2.6 In-place live redraw and input safety (`src/host/tty.ts` and `src/host/host.ts`)

- **Non-TTY (`!process.stdout.isTTY`)**: `PaneWriter` is append-only; `updateLive`, `pauseLive`, `resumeLive`, and `clearLive` are no-ops, and no spinner timer is started. Piped tests and redirected logs receive clean permanent lines with zero cursor-control ANSI escapes.
- **TTY live region**:
  - `PaneWriter` tracks `liveLineCount` (0, 1, or 2). Each live line is written truncated to `columns - 1` so it never auto-wraps onto a second physical row. The final live line has no trailing `\n`.
  - Erase sequence for `liveLineCount > 0`: `\r\x1b[2K` followed by `liveLineCount - 1` repetitions of `\x1b[1A\r\x1b[2K`.
  - `commit(text)`: in a single atomic `stream.write(...)`, emit erase sequence, write `text` (ending with `\n`), then re-emit current live lines if active and not paused.
  - `updateLive(lines)`: in a single `stream.write(...)`, emit erase sequence and write `lines.join("\n")`.
- **Zero garbling during user input**:
  1. **Approval or question displayed (`shown !== null`)**: `updatePane()` calls `pane.pauseLive()` and stops the spinner timer *before* printing the approval box or `renderQuestionPrompt()`. Readline owns the input line below the box with zero background redraws. If an asynchronous `notice` commits while `shown !== null`: if `secretInput()` is true, write `\n` + committed text without echoing `rl.line`; if not secret and `rl.line` is non-empty, clear line, write text, and let `rl.prompt(true)` restore the user's partial input. When `shown` returns to `null` and a turn is active, call `pane.resumeLive()` and restart the spinner timer.
  2. **Idle between turns (`!active && !shown && open`)**: on `turn.ended`, flush any uncommitted `text.delta` buffer as a narration block, commit the finish card, call `pane.clearLive()`, and stop the spinner timer. The finish card stays at the bottom and idle follow-up typing or `/exit` is never interrupted.
  3. **User types during an active turn**: in `captureRequest` (`keypress` listener), if `rl.line` becomes non-empty while `active && !shown`, call `pane.pauseLive()`; on `rl.on("line")` or `ctrlC`, call `pane.resumeLive()` if still working.
  4. **Streaming narration (`text.delta`)**: buffer `text.delta` in a transient `streamingText` string (never logged); live status line shows `responding…` while non-empty; on `message`, clear `streamingText` and commit the wrapped `💬` block. If `turn.ended` arrives with non-empty `streamingText` (e.g. interrupted mid-stream), flush it as a narration block before the finish card.
  5. **Resize & shutdown**: `process.stdout.on("resize", ...)` updates `options.width` and calls `pane.resize(cols)`; spinner timer uses `setInterval(..., 100).unref()`; `shutdown()` and `showExit()` call `pane.stop()` first, clearing the live footer and removing the `resize` listener.

---

## 3. Per-provider mapping tables

Edits to `src/providers/codex.ts` and `src/providers/claude.ts` stay strictly localized to tool-event emission so parallel provider branches merge cleanly.

### 3.1 Codex (`src/providers/codex.ts` — `emitItem` only)

All optional fields from Codex 0.172.0 `v2/ThreadItem.ts` (`commandActions`, `aggregatedOutput`, `exitCode`, `durationMs`, `diff`, `action`) are parsed with `.nullish()` / optional Zod schemas so minimal fixtures (such as `test/fake-codex.ts`'s `changes: [{ path }]` without `diff`) never fail validation.

| Codex `item.type` | Event / `ToolKind` | `title` | Extra fields populated |
|---|---|---|---|
| `agentMessage` (completed) | `message` (unchanged) | n/a | `text` |
| `commandExecution` with `commandActions` all `read` | `tool` / `read` | `action.path` | `paths: [action.path]`, `durationMs`, `exitCode` |
| `commandExecution` with `commandActions` containing `search` or all `listFiles` | `tool` / `search` | query + path (or `files in <path>`) | `paths` (if present), `durationMs`, `exitCode` |
| `commandExecution` (other / `unknown` / empty `commandActions`) | `tool` / `test` or `run` via `summarizeCommand(item.command, { output: item.aggregatedOutput })` | summarized command / test target | `paths`, `exitCode`, `durationMs`, `tests` (when `kind === "test"` on completion); status `"failed"` if `item.status` is `"failed"`/`"declined"` or non-zero `exitCode` |
| `fileChange` | `tool` / `edit` | first path (plus ` (+N files)` when >1) | `paths` (existing `this.filePaths` map preserved), `lines` summed via `countDiffLines(c.diff)` on completion |
| `webSearch` | `tool` / `web` | `openPage`/`findInPage` -> `redactedUrl(action.url)` (with pattern); else `item.query` | none |
| `mcpToolCall` | `tool` / `other` | `${item.server}/${item.tool}` | `durationMs` |
| `collabAgentToolCall` | `tool` / `agent` | `${item.tool}${item.model ? ` (${item.model})` : ""}` | none |
| `dynamicToolCall` | `tool` / `other` | `item.tool` | `durationMs` |
| `imageView` | `tool` / `read` | `item.path` | `paths: [item.path]` |
| Other internal items (`reasoning`, `plan`, etc.) | ignored (unchanged) | — | — |

### 3.2 Claude (`src/providers/claude.ts` — `receive` + `this.tools` map only)

Change `this.tools` from `Map<string, string>` to `Map<string, ClaudeToolMeta>` storing `{ kind, title, paths, rawCommand?, editFallbackLines? }`. On `user` `tool_result`, merge structured data from `frame.tool_use_result` (optional/unknown-typed per `sdk.d.ts`) and `block.content` text.

| Claude `tool_use.name` | `ToolKind` | `title` (from `block.input`) | Completion enrichment (`tool_result` / `tool_use_result`) |
|---|---|---|---|
| `Read` | `read` | `file_path` (with ` L<start>-<end>` if `offset`/`limit`) | `paths: [file_path]` |
| `Edit` / `MultiEdit` | `edit` | `file_path` | `paths: [file_path]`, `lines` from `tool_use_result.gitDiff` or `structuredPatch` (fallback: `countTextDiff(old_string, new_string)`) |
| `Write` | `edit` | `file_path` | `paths: [file_path]`, `lines` from `tool_use_result.gitDiff` or `structuredPatch` (fallback: `countTextDiff("", content)` on create) |
| `NotebookEdit` | `edit` | `notebook_path` | `paths: [notebook_path]` |
| `Bash` | `test` / `run` / `read` / `search` via `summarizeCommand(input.command, { description: input.description, classifyReadSearch: true })` | description or summarized command / test target | `paths`; `tests` via `parseTestCounts(stdout + stderr)` when `kind === "test"`; `exitCode` parsed from error text (`Exit code (\d+)`) when `is_error` |
| `Grep` | `search` | `"<pattern>"[ in <path>]` | `paths: path ? [path] : undefined` |
| `Glob` | `search` | `<pattern>[ in <path>]` | `paths: path ? [path] : undefined`, `durationMs` from `GlobOutput.durationMs` if numeric |
| `WebFetch` | `web` | `redactedUrl(input.url)` (never logs credentials/query/prompt) | none |
| `WebSearch` | `web` | `input.query` | none |
| `Agent` / `Task` | `agent` | `input.description \|\| input.subagent_type \|\| "sub-agent"` | none |
| `mcp__<server>__<tool>` | `other` | `${server}/${tool}` | none |
| Any other tool name | `other` | `block.name` | none |

### 3.3 ACP pure helper (`src/providers/acp-tools.ts`, no edits to `src/providers/acp.ts`)

Export a pure mapper so the parallel `grok-acp` branch can integrate with a one-line call (`hooks.emit({ type: "tool", nativeTurnId, ...mapAcpToolCall(update, prev) })`):

```ts
export type AcpToolKind =
  | "read" | "edit" | "delete" | "move" | "search"
  | "execute" | "think" | "fetch" | "switch_mode" | "other";

export interface AcpToolCallInput {
  toolCallId: string;
  title?: string | null;
  kind?: AcpToolKind | string | null;
  status?: "pending" | "in_progress" | "completed" | "failed" | string | null;
  locations?: ReadonlyArray<{ path: string; line?: number | null }> | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ReadonlyArray<{ type: string; path?: string; oldText?: string | null; newText?: string }> | null;
}

export type ToolEventPayload = Omit<Extract<SessionEvent, { type: "tool" }>, "type" | "nativeTurnId">;

export function mapAcpToolCall(
  input: AcpToolCallInput,
  previous?: Partial<ToolEventPayload>,
): ToolEventPayload
```

| ACP `kind` | `ToolKind` | Mapping details |
|---|---|---|
| `read` | `read` | `paths` from `locations` + `rawInput.path`/`file_path`; `title` from `input.title` or first path |
| `edit` | `edit` | `paths` from `locations` + `content[].path` + `rawInput`; `lines` summed from `content` items where `type === "diff"` (`countTextDiff(oldText, newText)`) |
| `delete` | `edit` | `title`: `Deleted <path>` (or `input.title` if already descriptive); `paths` from `locations`/`rawInput` |
| `move` | `edit` | `title`: `Moved <from> -> <to>` (or `input.title`); `paths` from `locations`/`rawInput` |
| `execute` | `test` or `run` | Extract command from `rawInput.command` (or `input.title`), pass through `summarizeCommand(cmd, { description: titleIfDifferent, output: rawOutputText })`; extract `exitCode` from `rawOutput.exitCode ?? rawOutput.exit_code` and `durationMs` from `rawOutput.durationMs ?? rawOutput.duration_ms` |
| `search` | `search` | `title` from `input.title` or `rawInput.query`/`pattern`; `paths` from `locations`/`rawInput.path` |
| `fetch` | `web` | Redact URLs in `rawInput.url` or `input.title` with `redactedUrl` |
| `think` | `other` | `title`: `input.title` or `"Thinking"` |
| `switch_mode` / `other` / unknown | `other` | `title`: `input.title` or `previous.title` or `"tool"` |

Status mapping:
- `"pending"` / `"in_progress"` / omitted: `"started"` when `previous` is undefined, else `"progress"` (merging `kind`, `title`, `paths`, `lines`, `progress` from `previous` so sparse ACP `tool_call_update` frames preserve earlier metadata).
- `"completed"` -> `"completed"` (upgraded to `"failed"` if numeric `exitCode` is non-zero).
- `"failed"` -> `"failed"`.

---

## 4. Build tasks and file ownership

**Rules for coding agents**:
- Edit only the files your task owns in the table below.
- Verify with `npm run typecheck` and your task's test files run individually via `node --test --experimental-strip-types test/<f>.test.ts`.
- Do not edit `src/providers/acp.ts` (belongs to another branch). Do not commit.

**Order and parallelism**:
```
T1 ──┬──► T2 ──► T4
     └──► T3
```
- **Stage 1**: `T1` alone (freezes contracts and shared helpers).
- **Stage 2**: `T2` and `T3` run in **parallel** (zero shared files).
- **Stage 3**: `T4` runs after `T2` (and may overlap `T3`; zero shared files across all four tasks).

| Task | Owns (creates or edits) | Depends on |
|---|---|---|
| **T1** Contracts, tool-summary helpers, ACP mapper | `src/host/session.ts`, `src/host/protocol.ts`, `src/host/eventlog.ts`, `src/host/tool-summary.ts` (new), `src/providers/acp-tools.ts` (new), `test/tool-summary.test.ts` (new), `test/acp-tools.test.ts` (new), `test/transport.test.ts` | none |
| **T2** Pure formatter, width/emoji engine, view-state reducer, renderer | `src/host/format.ts` (new), `src/host/render.ts`, `test/format.test.ts` (new), `test/render.test.ts`, `test/fixtures/tui/sample-events.jsonl` (new) | T1 |
| **T3** Codex & Claude provider tool enrichment | `src/providers/codex.ts`, `src/providers/claude.ts`, `test/fake-codex.ts`, `test/codex.test.ts`, `test/claude.test.ts` | T1 |
| **T4** TTY live writer, host wiring, header metadata | `src/host/tty.ts` (new), `src/host/hoststate.ts`, `src/host/host.ts`, `src/host/fake.ts`, `src/transports/host.ts`, `test/tty.test.ts` (new), `test/host.test.ts` | T1, T2 |

Task scope summaries:
- **T1**: Add §1 schemas to `session.ts`/`protocol.ts`, return `LogEvent` from `EventLog.append`, build `tool-summary.ts` (§2.5) and `acp-tools.ts` (§3.3) with full unit tests and backwards-compat schema tests in `transport.test.ts`.
- **T2**: Build `format.ts` (§2.4) and reskinned `render.ts` (§2.2–2.3), preserving `safeText`, `renderQuestionPrompt`, `statusOsc`, and plain/ANSI-free `renderEvents`. Add `test/fixtures/tui/sample-events.jsonl` covering header, narration, read/search/run/test-fail/edit/web/agent/progress/approval/usage-limit failure/done events.
- **T3**: Update `CodexSession.emitItem` (§3.1) and `ClaudeSession.receive` (§3.2) using `tool-summary.ts`. Keep diffs surgical. Add fixture scenario in `fake-codex.ts` and unit tests in `codex.test.ts` and `claude.test.ts`.
- **T4**: Build `PaneWriter` (`tty.ts`, §2.6), add `gitBranch` (`hoststate.ts`), populate optional `worker`/`label`/`branch` in `HostTransport.launch`, wire `ViewState` + `PaneWriter` + spinner timer + input pause/resume + `text.delta` buffering + finish cards into `host.ts`, add optional `tools` to `fake.ts`, and verify all existing + new pane tests in `tty.test.ts` and `host.test.ts`.

---

## 5. Acceptance checks

### Per-task checks

- **T1**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tool-summary.test.ts` — shell wrapper unwrapping (`zsh -lc`, `bash -c`, `cd &&`), test detection (`npm test`, `node --test`, `pytest`, `cargo test`, `go test`), test count parsing for all 5+ runners, multi-line heredoc/`-e` script summary, diff line counting, URL redaction, path shortening.
  - `node --test --experimental-strip-types test/acp-tools.test.ts` — every ACP kind (`read`, `edit`, `delete`, `move`, `execute`, `search`, `fetch`, `think`, `switch_mode`, `other`), sparse `tool_call_update` merging with `previous`, diff line counts from `content`, exit codes, URL redaction, `safeText` sanitization.
  - `node --test --experimental-strip-types test/transport.test.ts` — old `tool` events without optional fields still parse; enriched `tool` events (including `status: "progress"`) parse; `HostSpec` parses both with and without `worker`/`label`/`branch`.
- **T2**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/format.test.ts` — `displayWidth` for ASCII, VS16 emoji (`✏️`, `🛡️`, `⌨️`, `⏱️`), default emoji (`🤖`, `✅`, `❌`, `🔎`), CJK/fullwidth, combining marks, ANSI-stripped width; `truncateWidth` never splits graphemes; `wrapWidth` preserves paragraphs; `renderBox` right-border alignment at widths 80, 50, 32, and 20 (zero border wraps); `detectRenderOptions` with `NO_COLOR=1`, `TERM=dumb`, `LC_ALL=C`, and UTF-8 locales.
  - `node --test --experimental-strip-types test/render.test.ts` — all existing tests pass; new tests cover `reduceEvent` (started/progress/completed/failed, duration from provider vs timestamp delta, no started/completed duplicate lines), header card, narration wrapping, action lines with `+N −M` / test counts / `exit N`, yellow rounded approval box + ASCII fallback, progress bar in status line, finish cards (done with/without report, `usage_limit` with `resetAt`, interrupted), untrusted control-sequence stripping (`safeText`), legacy `tool` events without `kind`, and full replay of `test/fixtures/tui/sample-events.jsonl`.
- **T3**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/codex.test.ts` — all existing tests pass; new `"tools"` scenario verifies `commandExecution` (`read`/`search`/`test`/`run`, `exitCode`, `durationMs`, `tests`), `fileChange` (`paths`, `lines`), `webSearch` (redacted URL + query), `mcpToolCall`, `collabAgentToolCall`, and minimal fixtures without `diff`.
  - `node --test --experimental-strip-types test/claude.test.ts` — all existing tests pass; new tests cover `Read`, `Edit`/`Write` (`structuredPatch` + fallback line counts), `Bash` (description, multi-line summary, test detection + count parsing, error exit code), `Grep`, `Glob`, `WebFetch` (redacted URL, no secret/query leak), `WebSearch`, `Agent`/`Task`, `mcp__*`, and unknown tool fallback.
- **T4**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tty.test.ts` — `PaneWriter` live footer erase/redraw counts, `commit()` preserving live lines below, `pauseLive()`/`resumeLive()` suppressing redraws while typing, `resize()` reflow, `stop()` clearing live lines, non-TTY append-only mode with zero cursor escapes.
  - `node --test --experimental-strip-types test/host.test.ts` — all existing tests pass (including PTY secret-question redaction, `y to approve`, `statusOsc`, `Press Enter to close`); new tests verify header card (worker + branch), single completed line per tool (no `[started]`/`[completed]` pairs), finish card before close, and ungarbled approval/secret input in PTY mode.

### Overall verification (after T1–T4 merge)

1. `npm run typecheck`
2. Individual test suite pass:
   - `node --test --experimental-strip-types test/tool-summary.test.ts`
   - `node --test --experimental-strip-types test/acp-tools.test.ts`
   - `node --test --experimental-strip-types test/format.test.ts`
   - `node --test --experimental-strip-types test/render.test.ts`
   - `node --test --experimental-strip-types test/tty.test.ts`
   - `node --test --experimental-strip-types test/transport.test.ts`
   - `node --test --experimental-strip-types test/codex.test.ts`
   - `node --test --experimental-strip-types test/claude.test.ts`
   - `node --test --experimental-strip-types test/host.test.ts`
   - `node --test --experimental-strip-types test/integration.test.ts`
   - `node --test --experimental-strip-types test/cli.test.ts`
3. **Manual visual check** (render the fixture log across normal, narrow, and ASCII/no-color terminals):
   ```sh
   node --experimental-strip-types -e '
     import { readFileSync } from "node:fs";
     import { LogEvent } from "./src/host/protocol.ts";
     import { renderTranscript } from "./src/host/render.ts";
     const events = readFileSync("test/fixtures/tui/sample-events.jsonl", "utf8")
       .trim().split("\n").map((l) => LogEvent.parse(JSON.parse(l)));
     const header = {
       worker: "sol", provider: "codex", model: "gpt-6.2-sol",
       effort: "high", approvals: "auto", workdir: "/Users/me/Developer/rex-pack", branch: "grok-acp",
     };
     console.log("=== UTF-8 + color (80 cols) ===\n" + renderTranscript(header, events, { width: 80, color: true, utf8: true, home: "/Users/me" }));
     console.log("=== Narrow (42 cols) ===\n" + renderTranscript(header, events, { width: 42, color: false, utf8: true, home: "/Users/me" }));
     console.log("=== ASCII / NO_COLOR (80 cols) ===\n" + renderTranscript(header, events, { width: 80, color: false, utf8: false, home: "/Users/me" }));
   '
   ```
   Confirm visually: box right borders align vertically on every row (including rows with emoji), narrow mode truncates without wrapping borders, ASCII mode has zero non-ASCII bytes and zero ANSI escapes, actions appear once when finished, and the finish card appears at the end.
