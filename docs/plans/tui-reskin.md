# Plan: structured worker pane reskin

Status: implementation plan (rev 2, review findings addressed), 2026-11-28. Repo: `rex-pack` (TypeScript, Node >=26, Zod 4).

Goal: replace the raw `[started]` / `[completed]` tool-event dump in the structured worker pane (`src/host/host.ts`, `src/host/render.ts`, `src/host/hoststate.ts`) with a scannable, aligned TUI: a header card, wrapped agent narration, one completed line per action with plain verbs, timings, measured diff/test counts and exit codes, prominent yellow approval boxes with full grant details and unchanged input controls, a single in-place live status line with spinner and progress bar, and a finish card. Job states, CLI output (`status --events` included), brief/report contracts, and approval/security policy do not change.

---

## 1. Event and `HostSpec` additions

**No new `LogEvent` or `SessionEvent` type is added, and no required enum or field changes.** All new data rides as `.exactOptional()` fields on the existing `tool` event and `HostSpec`, so old `events.jsonl` logs, `spec.json` files, and `rex-pack status --events` transcripts stay completely backwards-compatible.

### 1.1 `tool` event schema (`src/host/session.ts` and `src/host/protocol.ts`)

Define the shared optional Zod schemas in `src/host/session.ts` and spread them into `LogEvent`'s `tool` member in `src/host/protocol.ts`:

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

export const ToolOptionalFields = {
  kind: ToolKind.exactOptional(),
  summary: z.string().exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  exitCode: z.int().exactOptional(),
  durationMs: z.int().nonnegative().exactOptional(),
  lines: ToolLines.exactOptional(),
  tests: ToolTests.exactOptional(),
  progress: ToolProgress.exactOptional(),
} as const;
```

In `src/host/session.ts`, the `tool` member of `SessionEvent` keeps its exact required fields (`id`, `status: "started" | "completed" | "failed"`, `title`) plus optional metadata:

```ts
| ({
    type: "tool";
    nativeTurnId: string;
    id: string;
    status: "started" | "completed" | "failed";
    title: string;
  } & z.infer<z.ZodObject<typeof ToolOptionalFields>>)
```

In `src/host/protocol.ts`, the `tool` member of `LogEvent` keeps `status: z.enum(["started", "completed", "failed"])` and `title: z.string()` unchanged and spreads `...ToolOptionalFields`.

Contract rules:
- **Existing `title`, `status`, and event cadence stay unchanged** for Codex and Claude so `renderEvents()` / `rex-pack status --events` output is byte-for-byte identical before and after enrichment.
  - Do not flip `status` from `"completed"` to `"failed"` on an inferred non-zero `exitCode`; record `exitCode` in the optional field and let the pane renderer treat `status === "failed" || (exitCode !== undefined && exitCode !== 0)` as a failed action.
  - Progress updates reuse `status: "started"` with optional `progress` on the same `id` (the reducer retains the first `startedAtMs` and updates in-flight state without duplicating actions).
  - Do not emit previously ignored Codex item families (`webSearch`, `imageView`), which would add CLI rows and shift sequence numbers.
- **Allowlist-only disclosure before emission**: raw stdout/stderr, inline scripts/heredocs/comments, edit contents, arbitrary shell arguments/env assignments, search patterns, web queries, and sub-agent descriptions/prompts are **never** copied into `summary`, `paths`, or `progress.label`. Providers parse `lines`, `tests`, and `exitCode` locally in memory and emit only allowlisted metadata (see §3). URLs in any display field must pass `redactedUrl()` (`origin + pathname` or `[URL omitted]`).

### 1.2 Duration calculation

1. If a finished `tool` event (`completed` or `failed`) carries a provider-reported `durationMs`, use it.
2. Otherwise, the view-state reducer computes `Math.max(0, Date.parse(finished.at) - prev.startedAtMs)` using the **first** `started` timestamp recorded for that `id`.
3. `EventLog.append(...)` in `src/host/eventlog.ts` changes return type from `void` to `LogEvent` (returning the parsed `record` it just appended), so live `host.ts` and offline replay pass identical timestamped `LogEvent`s into `reduceEvent`.
4. While a turn is running, the live status line displays `Math.max(0, nowMs - turnStartedAtMs)` on the spinner tick.

### 1.3 Header metadata (`HostSpec` + `hoststate.ts`)

Add three `.exactOptional()` fields to `HostSpec` in `src/host/protocol.ts` (never `.default()`, preserving strict round-trip tests in `test/transport.test.ts`):

```ts
worker: z.string().min(1).exactOptional(),
label: z.string().min(1).exactOptional(),
branch: z.string().min(1).exactOptional(),
```

- `src/transports/host.ts` (`HostTransport.launch`) passes `worker: worker.name`, optional `label` when `job.label !== job.id`, and optional `branch` when `job.branch` is set.
- `src/host/hoststate.ts` adds `gitBranch(workdir: string): string | null`: runs `execFileSync("git", ["-C", workdir, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"] })`, falling back to `rev-parse --short HEAD` for detached HEAD, returning `null` outside git or on error.
- At host startup (`src/host/host.ts`), build `HeaderInfo` with `worker: spec.worker ?? spec.provider`, `label: spec.label`, `branch: spec.branch ?? gitBranch(spec.workdir)`.

---

## 2. Renderer design

### 2.1 Module layout and dependency direction

One-way dependencies (no cycles; T1 has zero imports from `format.ts` or `render.ts`). All formatting, summarization, and state reduction stay pure (zero TTY/env/home/clock I/O inside formatters; host passes explicit `RenderOptions`). Only `tty.ts` and `host.ts` touch `process.stdout` / `readline`.

| File | Responsibility | Key exports |
|---|---|---|
| `src/host/tool-summary.ts` | Pure allowlist extraction: URL redaction, safe path validation/shortening, shell wrapper unwrap, test-command detection, test-count parsing, unified diff line counting, safe command summary (no display-width truncation) | `redactedUrl(value)`, `safePath(value)`, `shortenPath(path, workdir?, home?)`, `unwrapShellCommand(raw)`, `detectTestCommand(cmd)`, `parseTestCounts(output, opts?)`, `summarizeSafeCommand(raw)`, `countDiffLines(diff)` |
| `src/host/format.ts` | Single-line normalization, display width, emoji/CJK measurement, truncation, wrapping, ANSI color, UTF-8/ASCII glyph table, box and progress-bar primitives | `RenderOptions`, `detectRenderOptions(env?, stdout?, home?)`, `singleLine(text)`, `displayWidth(text)`, `truncateWidth(text, maxWidth, utf8?)`, `wrapWidth(text, maxWidth)`, `formatDuration(ms)`, `formatClock(iso, timeZone?)`, `renderBox(lines, opts)`, `renderProgressBar(current, total, width, utf8)` |
| `src/host/render.ts` | Pure view-state reducer and pane component renderers; **preserves all existing public exports and exact output** | Existing (unchanged): `safeText`, `renderRequest`, `renderQuestionPrompt`, `renderEvent`, `renderEvents`, `statusOsc`. New: `HeaderInfo`, `ViewState`, `CommitItem`, `createViewState(header)`, `reduceEvent(state, event)`, `renderCommit(item, opts)`, `renderHeader(header, opts)`, `renderTurnHeader(turn, at, opts)`, `renderNarration(text, opts)`, `renderAction(action, opts)`, `renderRequestCard(request, opts)`, `renderLiveFooter(state, frame, nowMs, opts)`, `renderFinishCard(outcome, opts)`, `renderTranscript(header, events, opts?)` |
| `src/host/tty.ts` | Thin stateful TTY output manager (injectable stream + `isTTY` + `columns` for unit tests) | `PaneWriter`: `commit(text)`, `updateLive(lines)`, `pauseLive()`, `resumeLive()`, `clearLive()`, `resize(columns)`, `stop()` |
| `src/host/host.ts` | Host lifecycle, event log, `PaneWriter` + spinner timer, readline input ownership, unchanged approval/OSC/socket logic | `runHost(spec, factory, options?)` |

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
  kind?: ToolKind;
  summary?: string;
  legacyTitle?: string; // only set when event.kind === undefined (legacy logs)
  paths?: string[];
  startedAtMs: number;
  progress?: ToolProgress;
}

export interface FinishedAction {
  id: string;
  kind?: ToolKind;
  summary?: string;
  legacyTitle?: string;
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
  completedIds: Set<string>;
  lastActionLabel: string | null;
  responding: boolean; // transient UI flag set on text.delta, cleared on message/tool/turn.ended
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
- `turn.accepted`: set `turn = event.turn`, `turnStartedAtMs = Date.parse(event.at)`, `phase = "working"`, clear `inProgress`, `completedIds`, `responding = false`, reset `actionCount = 0`; emit `{ kind: "turn", turn: event.turn, at: event.at }`.
- `model`: update `header.model = event.model` (top header card is never cursor-rewritten).
- `message`: clear `responding = false`; if `event.text.trim().length > 0`, emit `{ kind: "narration", text: event.text }`.
- `tool`:
  - `status === "started"`: if `completedIds.has(event.id)`, ignore. If `inProgress.has(event.id)` (repeated update carrying `progress` or refined metadata), **retain the original `startedAtMs`** and merge defined optional fields (`kind`, `summary`, `paths`, `progress`). Otherwise insert new `InProgressAction` (populating `legacyTitle: event.title` only when `event.kind === undefined`). Clear `responding = false`. Emit **nothing** to `commit`.
  - `status === "completed" | "failed"`: if `completedIds.has(event.id)`, ignore duplicate terminal frame. Mark `completedIds.add(event.id)`, remove from `inProgress`, increment `actionCount`, compute `durationMs = event.durationMs ?? (prev ? Math.max(0, Date.parse(event.at) - prev.startedAtMs) : undefined)`, `failed = event.status === "failed" || (event.exitCode !== undefined && event.exitCode !== 0)`, merge `kind`/`summary`/`paths` with `prev` (falling back to `legacyTitle` only if `kind === undefined`), update `lastActionLabel`, and emit one `{ kind: "action", action }` to `commit`.
- `request.opened`: **presentation state only** — store `event.request` in `pendingRequests`; set `phase = "blocked"` only if `event.request.blocking && event.request.kind !== "elicitation"`. Emit **nothing** to `commit` (in live mode, `host.ts`'s `updatePane()` is the sole owner of request cards and per-question stepping; in offline `renderTranscript()`, non-elicitation `request.opened` events render via `renderRequestCard`).
- `request.resolved`: if `!pendingRequests.delete(event.id)` (e.g. a policy-only decision logged with no `request.opened`), do **not** change `phase` and emit **nothing**. Otherwise recompute `phase` (`"blocked"` if any remaining non-elicitation pending request is `blocking`, else `"working"` if `turn !== null`, else keep current phase) and emit `{ kind: "resolved", id, outcome, by }`.
- `turn.ended`: clear `inProgress`, `completedIds`, `responding = false`; compute `durationMs = turnStartedAtMs !== null ? Math.max(0, Date.parse(event.at) - turnStartedAtMs) : null`; set `phase = event.status === "completed" ? "done" : "failed"`; emit `{ kind: "finish", outcome: { status: event.status, reportSaved: event.report !== null, failure: event.failure, durationMs } }`.
- `session.exited`: set `phase = "exited"`.

Progress selection (derived, never stored globally): `renderLiveFooter` selects the active in-flight action as the latest entry in `inProgress` carrying `progress` (or else the latest entry in `inProgress`). When action A finishes and is deleted from `inProgress`, its progress cannot leak onto action B.

### 2.3 Visual layout, verbs, color, and fallback

- **Sanitization invariant**: every untrusted string passes through `safeText()` (for wrapped multiline fields) or `singleLine()` (for single-row fields, collapsing LF/CR/TAB to spaces) **before** display-width measurement, truncation, wrapping, or ANSI styling.
- **Plain verbs per `ToolKind`** (completed / in-progress, emoji):
  - `read`: `Read` / `Reading` (`📖`)
  - `edit`: `Edited` / `Editing` (`✏️`, U+270F + U+FE0F)
  - `run`: `Ran` / `Running` (`⚡`)
  - `search`: `Searched` / `Searching` (`🔎`)
  - `test`: `Ran tests` / `Running tests` (`🧪`)
  - `web`: `Fetched` (if `summary` starts with `http`) or `Searched web` / `Fetching` or `Searching web` (`🌐`)
  - `agent`: `Delegated` / `Delegating` (`🤖`)
  - `other`: `Ran` / `Running` (`🔧`)
  - When `action.kind !== undefined` and `action.summary === undefined`: display only the plain verb (e.g. `Ran command`, `Searched`, `Searched web`, `Delegated`) — **never** fall back to raw `event.title` on an enriched event. Only legacy events (`kind === undefined`) display `legacyTitle`.
- **Action line** (one physical row per finished action, right-aligned metadata within `contentWidth = Math.min(options.width, 100)`):
  - Left: `   ✅ 🔎 Searched in src/host` or `   ❌ 🧪 Ran tests · test/render.test.ts · 2 failed` (all passed through `singleLine`, with paths shortened via `shortenPath(..., options.workdir, options.home)`).
  - Right (dim timings, green `+N`, red `−M`, red `exit N`): `+12 −3  0.4s` or `exit 1  3.1s`.
  - If `leftWidth + 2 + rightWidth > contentWidth`, truncate `left` with `…` (or `...` in ASCII) so the line never wraps and exit code / duration stay visible.
- **Header card**: 2 content lines inside a rounded box (`renderBox`):
  - Line 1: `🤖 <worker>[ (<label>)]  ·  <ProviderLabel>[ <model>]  ·  🧠 <effort>  ·  🛡️ <auto|ask> approvals` (omit null effort/model).
  - Line 2: `📁 <shortened workdir>[  ·  🌿 <branch>]` (omit null branch).
- **Turn header**: `\n ▶ Turn <N> · <HH:MM>` (`formatClock(at, options.timeZone)`).
- **Agent narration**: `   💬 ` on line 1, 6-column hanging indent on wrapped continuation lines (`wrapWidth(text, Math.max(10, contentWidth - 6))`), preserving blank-line paragraph breaks.
- **Approval / question box — pane only (`renderRequestCard(request, options)`)**:
  - **Legacy `renderRequest(request)` and `renderQuestionPrompt(...)` remain untouched** so `renderEvents()`, `rex-pack status --events`, and existing `test/render.test.ts` contracts do not change.
  - `renderRequestCard(request, options)` draws a rounded yellow border (ASCII `+-|` and no color when `!utf8` / `!color`) with top title `✋ Approval needed · <id>` (or `✋ Question · <id>`).
  - **Full grant visibility (never truncated)**:
    - First body block wraps the **complete** sanitized `request.title` across as many inner rows as needed (critical for Codex `item/permissions/requestApproval`, where network/filesystem permissions live only in `title`, and Claude `WebFetch`, where the redacted URL lives only in `title`).
    - Subsequent body blocks wrap every present field without dropping characters: `⚡ <command>`, `📁 <cwd>`, each entry in `paths`, `💡 <reason>` (preserving line breaks), scope (`For this tool call only.` / `For the rest of this turn.`), and `questions` when present (omitted when `host.ts` passes `{ ...request, questions: [] }` before `renderQuestionPrompt`).
  - **Controls unchanged**:
    - Approvals (`request.kind !== "question"`): footer row inside box `⌨️  y to approve  ·  n [reason] to decline` (ASCII: `y to approve | n [reason] to decline`) — preserves both `y to approve` and `[reason]`.
    - Questions without structured `questions[]`: `⌨️  n [reason] to decline`.
    - Questions with structured `questions[]`: `host.ts` prints `renderRequestCard({ ...request, questions: [] }, options)` (no footer line) followed immediately by existing `renderQuestionPrompt(question, index, total)` verbatim.
- **Finish card**: rounded box with green border (`🎉 Done · report saved · <dur>` / `🎉 Done · no report · <dur>`), red border (`💥 Failed · <failure.class> · <failure.message>` plus wrapped/second line `Resets at <failure.resetAt>` when set), or yellow/dim border (`⏹ Interrupted · <dur>`).
- **Single live status line (`renderLiveFooter(state, frame, nowMs, opts): string | null`)**:
  - Returns `null` when `phase` is not `"starting"`/`"working"` or when `opts.width < MIN_LIVE_WIDTH` (`20`).
  - Otherwise returns **one** single-line string strictly truncated to `opts.width - 1` columns:
    - Starting: ` <spinner> starting <worker> · ⏱️ <elapsed>`
    - Working: ` <spinner> <statusOrActiveAction> · ⏱️ <turnElapsed> · <N> actions[ · <progressBar> [<label> ]<cur>/<tot>]`
    - `<statusOrActiveAction>` is: the selected in-flight action (`<kindEmoji> <IngVerb>[ <summary>]`, plus ` (+K)` if multiple in-flight), else `responding…` if `state.responding`, else `working[ · <lastActionLabel>]`.
    - Progress bar renders only when the selected in-flight action carries `progress`.
- **Color & fallback (`detectRenderOptions(env, stdout, home)`)**:
  - `color = Boolean(stdout?.isTTY) && !(env.NO_COLOR && env.NO_COLOR.length > 0) && env.TERM !== "dumb"`.
  - `utf8 = /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "")`.
  - `width = typeof stdout?.columns === "number" && stdout.columns > 0 ? stdout.columns : undefined` (no fake minimum floor; static renderers like `renderTranscript` default `undefined` to `80`, while TTY live footer suppresses itself when `width` is `undefined` or `< 20`).
  - `home = home ?? env.HOME`.
  - ASCII glyph substitutions when `!utf8`: box `+-|`, separator `|`, minus `-`, ellipsis `...`, turn `>`, spinner `|/-\`, progress `#-`, status `[ok]`/`[fail]`, narration `>`, approval `!`, finish `DONE`/`FAILED`, plain verbs without emoji.
  - **OSC 7501 independence**: Rex's `statusOsc` (`\x1b]7501;state=...:app=rex-pack\x1b\\`) is emitted by `host.ts` independently of `color`, `utf8`, and TTY cursor redraws (preserving existing `test/host.test.ts` behavior).

### 2.4 Width, normalization, and box alignment (`src/host/format.ts`)

Zero new dependencies. Use Node's built-in `Intl.Segmenter(undefined, { granularity: "grapheme" })`:
1. `singleLine(text)`: applies `safeText(text)` (imported or shared control-strip regex: strips C0/C1/bidi except keeps space), replaces `[\r\n\t\u0085\u2028\u2029]+` with `" "`, collapses runs of spaces, and trims.
2. `displayWidth(text)`: strips ANSI SGR (`/\x1b\[[0-9;]*m/g`), then sums grapheme widths:
   - `0`: control chars, combining marks (`/\p{Mark}/u`), standalone format chars (`/\p{Cf}/u`).
   - `2`: `/\p{Emoji_Presentation}/u`, `/\p{Extended_Pictographic}/u` + `\uFE0F` (VS16: `✏️`, `🛡️`, `⌨️`, `⏱️`), regional indicator pairs, keycap sequences, East Asian Wide / Fullwidth codepoint ranges.
   - `1`: everything else (ASCII, box drawing, braille spinner, `▶`, `·`, `−`, `…`, `▰`, `▱`).
3. `wrapWidth(text, maxWidth)`: wraps sanitized text to `<= maxWidth` columns, breaking long unbroken tokens (paths, JSON permission grants, URLs) at grapheme boundaries so **no character is ever dropped** and no line exceeds `maxWidth`.
4. `renderBox(lines, opts)`:
   - If `opts.width < 12`, emit plain wrapped lines without box borders so narrow splits never wrap borders.
   - Otherwise `boxWidth = Math.min(opts.width, 100)`, `innerWidth = boxWidth - 4`. Each line is either truncated (header/finish cards) or wrapped (approval/question cards) to `<= innerWidth` and padded with `innerWidth - displayWidth(line)` spaces. Top label is truncated to `Math.max(0, boxWidth - 6)`. Box borders never exceed `opts.width`.

### 2.5 Allowlisted command and test helpers (`src/host/tool-summary.ts`)

Pure extraction only (no display-column truncation, no ANSI, no general shell/script summarizer, no source-text differ):
1. `redactedUrl(value)`: parses `http:` / `https:` URLs and returns `url.origin + url.pathname`; returns `"[URL omitted]"` for invalid or non-web URLs.
2. `safePath(value)`: validates a string is a plausible file path (non-empty, `<= 260` chars, no control chars/CR/LF/TAB, no `://`, no `=`). Returns `undefined` otherwise.
3. `shortenPath(path, workdir?, home?)`: strips `workdir/` prefix (when inside `workdir`) or `home` -> `~`.
4. `unwrapShellCommand(raw)`: strips a single outer `(/bin/|/usr/bin/)?(ba|z|da)?sh -*c ['"]...['"]`, leading `cd <dir> && `, and leading `VAR=val ` env prefixes solely for executable/test-runner classification.
5. `detectTestCommand(raw)`: unwraps shell wrapper and matches `npm test`, `npm t`, `npm run test(:...)?`, `pnpm/yarn/bun test`, `node --test`, `npx? (vitest|jest|mocha)`, `pytest`, `python3? -m pytest`, `uv run pytest`, `cargo test`, `go test`. Extracts only allowlisted target path tokens (tokens passing `safePath` and not starting with `-`, skipping flag values like `-k <expr>` / `--test-name-pattern <expr>`).
6. `summarizeSafeCommand(raw)`:
   - If `detectTestCommand(raw)` matches: returns `{ kind: "test", paths, summary }` where `summary` is the allowlisted test target path(s) (or runner name when no target path).
   - Otherwise: extracts only the executable basename (e.g. `git`, `tsc`, `npm`, `node`, `cargo`) plus one allowlisted plain subcommand token (`/^[a-z][a-z0-9_-]{0,23}$/`) for common dev tools (`git`, `npm`, `pnpm`, `yarn`, `bun`, `cargo`, `go`, `docker`, `gh`, `rex-pack`). **Never** emits arbitrary arguments, flags, URLs, scripts, heredoc comments, or env values; returns `{ kind: "run", summary }` (with `summary: undefined` if no safe command name can be established).
7. `parseTestCounts(output, { truncated } = {})`: parses real runner output summaries (tested against captured fixtures):
   - `node --test` default spec reporter: `^\s*ℹ\s+(tests|pass|fail|skipped)\s+(\d+)` (also handles ASCII `i` fallback if present)
   - `node --test` TAP reporter: `^#\s+(tests|pass|fail|skipped)\s+(\d+)`
   - `pytest`: summary line (`(\d+) passed`, `(\d+) failed`, `(\d+) errors?`, `(\d+) skipped`)
   - `vitest` / `jest`: `Tests\s+...` summary line
   - `cargo test`: sums `test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;` **only when `!truncated`** (omits counts if output was truncated to a tail window, avoiding false partial sums).
   - Returns `ToolTests` only when at least one count is matched.
8. `countDiffLines(diff)`: counts added (`+` excluding `+++`) and removed (`-` excluding `---`) lines from a unified diff string.

### 2.6 In-place live redraw and readline input ownership (`src/host/tty.ts` and `src/host/host.ts`)

- **Non-TTY (`!stdout.isTTY`)**: `PaneWriter` is append-only; `updateLive`, `pauseLive`, `resumeLive`, `clearLive`, and `resize` are no-ops, and no spinner timer is started. Zero cursor-control ANSI escapes.
- **TTY live region (`PaneWriter`)**:
  - Tracks `liveLines: string[]` and `writtenWidths: number[]` (plus `columns: number | undefined`).
  - Suppresses live output whenever `columns === undefined || columns < 20` (erasing any active live lines first).
  - Every live line is normalized via `singleLine` and truncated to `columns - 1` so it occupies strictly 1 physical row; final line has no trailing `\n`.
  - Erase sequence for `liveLines.length > 0`: `\r\x1b[2K` followed by `liveLines.length - 1` repetitions of `\x1b[1A\r\x1b[2K`.
  - `commit(text)` and `updateLive(lines)` each write atomically in a single `stream.write(...)`.
  - **Safe `resize(newColumns)`**:
    - If `liveLines.length === 0`: just update `columns = newColumns`.
    - If `newColumns >= lastWidth` OR `writtenWidths.every((w) => w <= newColumns)`: every active live line still fits on 1 physical row, so erase `liveLines.length` rows normally and redraw (or suppress if `newColumns < 20`).
    - If `newColumns < lastWidth` AND any `w > newColumns` (terminal reflow vs clip is ambiguous): **never cursor-up into potentially permanent rows above**; clear only the current row or advance cleanly (`\r\x1b[2K\n`), reset `liveLines = []`, and redraw fresh at `newColumns` (or suppress if `< 20`). Permanent lines above the footer are never overwritten.
- **Readline input ownership & zero garbling (`src/host/host.ts`)**:
  - Single predicate: `inputOwned = () => shown !== null || input !== undefined || (terminal && rl.line.length > 0)`.
  - **Pause BEFORE the first editing key echoes**: in the prepended `keypress` listener `captureRequest(_text, key)`:
    - On any key other than `return`/`enter` and `ctrl+c`: bind `input ??= { request: shown, secret: secretInput() }` (preserving exact existing binding semantics) AND **synchronously** call `pauseLiveFooter()` (erases live footer + stops spinner timer) *before* readline inserts or echoes the first character.
  - **All pane output routes through `commitPane(text)`** (actions, messages, turns, requests, resolutions, notices, finish cards, exit lines, errors — never raw `output()` for pane text; `statusOsc` still writes directly as a zero-width OSC):
    - When `!inputOwned()`: `pane.commit(text)`.
    - When `inputOwned()` (live footer is already paused/cleared):
      - If `secretInput()` is true: write `\n` + `text` (never echo `rl.line`).
      - Else if `terminal && rl.line.length > 0`: write `\r\x1b[2K` + `text`, then call `rl.prompt(true)` to restore the user's partial line cleanly.
      - Else: write `text`.
  - **Live footer lifecycle (`syncLiveFooter()`)**:
    - Called after `updatePane()`, after `rl.on("line")` finishes (once `input = undefined`), after `ctrlC` clears `rl.line` and `input`, and on `turn.accepted` / `turn.ended`.
    - Keeps the live footer paused and spinner stopped whenever `stopping || exited || !active || inputOwned()` (including when a CLI decision or provider withdrawal changes `shown` while a partial typed line is still bound in `input`, or when a CLI `send` starts a turn while the user is typing!).
    - Resumes the live footer and `setInterval(..., 100).unref()` spinner only when `active && !stopping && !exited && !inputOwned()`.
  - **Narration streaming (`text.delta`)**: sets `viewState.responding = true` (transient flag only; never buffered or flushed as permanent narration). Logged `message` events commit the wrapped `💬` block once, matching `events.jsonl` replay identically.
  - **Shutdown & resize**: `process.stdout.on("resize", ...)` updates `renderOpts.width` and calls `pane.resize(cols)`; `shutdown()` and `showExit()` call `pane.stop()` and remove the `resize` listener.

---

## 3. Per-provider mapping tables (strict allowlist + best-effort parsing)

Edits to `src/providers/codex.ts` and `src/providers/claude.ts` stay localized to tool-event emission. **All optional metadata extraction is best-effort**: invalid, unexpected, or missing optional fields are silently omitted and must **never** throw into Codex's notification handler or Claude's stream consumer. Existing approval payload builders (`codex-requests.ts`, `claude.ts` `canUseTool`) stay intact.

### 3.1 Codex (`src/providers/codex.ts` — `emitItem` only)

Keep the exact existing `item.type` switch (`agentMessage`, `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall`; defer `webSearch`/`imageView`), exact existing `title` strings, exact existing `status` values (`started`/`completed`/`failed`), and exact unshortened `this.filePaths` map (including `move_path`) for approvals.

| Codex `item.type` | `ToolKind` | Allowlisted `summary` (for pane) | Best-effort optional fields |
|---|---|---|---|
| `commandExecution` with `commandActions` all `read` | `read` | `safePath(action.path)` | `paths` (safe paths), `durationMs`, `exitCode` |
| `commandExecution` with `commandActions` containing `search` or all `listFiles` | `search` | `in <safePath>` or `files in <safePath>` (never `action.query`) | `paths` (safe paths), `durationMs`, `exitCode` |
| `commandExecution` (other / empty `commandActions`) | `test` or `run` via `summarizeSafeCommand(item.command)` | allowlisted test target or safe executable/subcommand only (or omitted) | `paths` (safe test targets), `exitCode`, `durationMs`, `tests` (via `parseTestCounts(aggregatedOutput)` locally on completion when `kind === "test"`) |
| `fileChange` | `edit` | first safe path (plus `(+N files)` when >1) | `paths` (safe paths; `this.filePaths` retains full unshortened `[path, move_path]`), `lines` summed via `countDiffLines(c.diff)` on completion |
| `mcpToolCall` | `other` | `${server}/${tool}` | `durationMs` |
| `dynamicToolCall` | `other` | `item.tool` | `durationMs` |
| `collabAgentToolCall` | `agent` | `${item.tool}${model ? ` (${model})` : ""}` (safe model string only) | none |

### 3.2 Claude (`src/providers/claude.ts` — `receive` + `this.tools` map only)

Keep `title: block.name` and `status: block.is_error ? "failed" : "completed"` unchanged. Change `this.tools` from `Map<string, string>` to `Map<string, ClaudeToolMeta>` (`{ title: block.name, kind, summary?, paths? }`). On `user` frames, associate frame-level `frame.tool_use_result` with a `tool_result` block **only** when the frame contains a single `tool_result` block matching a tracked `tool_use_id`, `!block.is_error`, and `tool_use_result` is a non-detached object matching the expected tool output (and matching `filePath` when present). Emit `lines` **only** from measured applied changes (`gitDiff` or `structuredPatch`) when `staged !== true` — never from input `old_string`/`new_string`/`content`.

| Claude `tool_use.name` | `ToolKind` | Allowlisted `summary` (from `block.input`) | Best-effort completion fields |
|---|---|---|---|
| `Read` | `read` | `safePath(file_path)` (+ ` L<start>-<end>` if positive numeric `offset`/`limit`) | `paths: [file_path]` |
| `Edit` / `MultiEdit` / `Write` | `edit` | `safePath(file_path)` | `paths: [file_path]`, `lines` from matched `tool_use_result.gitDiff` or `structuredPatch` only when `!is_error && staged !== true` |
| `NotebookEdit` | `edit` | `safePath(notebook_path)` | `paths: [notebook_path]` |
| `Bash` | `test` or `run` via `summarizeSafeCommand(input.command)` (never `input.description` or raw args) | allowlisted test target or safe executable/subcommand (or omitted) | `paths` (safe test targets), `tests` via `parseTestCounts(stdout + stderr)` when `kind === "test"`, `exitCode` parsed from error text (`Exit code (\d+)`) when `is_error` |
| `Grep` | `search` | `in <safePath(path)>` (never `input.pattern`) | `paths: path ? [path] : undefined` |
| `Glob` | `search` | `in <safePath(path)>` (never raw pattern) | `paths: path ? [path] : undefined`, `durationMs` from `GlobOutput.durationMs` if non-negative int |
| `WebFetch` | `web` | `redactedUrl(input.url)` (never credentials/query/fragment/prompt) | none |
| `WebSearch` | `web` | omitted (never `input.query`) | none |
| `Agent` / `Task` | `agent` | `subagent_type` only if `/^[a-zA-Z0-9._-]{1,40}$/` (never `description`/`prompt`) | none |
| `mcp__<server>__<tool>` | `other` | `${server}/${tool}` | none |
| Any other tool | `other` | omitted | none |

### 3.3 ACP pure helper (`src/providers/acp-tools.ts`, no edits to `src/providers/acp.ts`)

Export a pure mapper so the parallel `grok-acp` branch can integrate with one call (`hooks.emit({ type: "tool", nativeTurnId, ...mapAcpToolCall(update, prev) })`). Uses the same allowlist rules for both `title` and `summary` and imports only `session.ts` and `tool-summary.ts` (zero dependency on `render.ts`/`format.ts`).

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
  content?: ReadonlyArray<{ type: string; path?: string; diff?: string }> | null;
  progress?: { current?: unknown; total?: unknown; label?: unknown } | null;
}

export type ToolEventPayload = Omit<Extract<SessionEvent, { type: "tool" }>, "type" | "nativeTurnId">;

export function mapAcpToolCall(
  input: AcpToolCallInput,
  previous?: Partial<ToolEventPayload>,
): ToolEventPayload
```

| ACP `kind` | `ToolKind` | Allowlisted mapping details |
|---|---|---|
| `read` | `read` | `paths` from `safePath` over `locations` / `rawInput.path`/`file_path`; `summary`: first safe path |
| `edit` | `edit` | `paths` from `safePath` over `locations` / `content[].path` / `rawInput`; `summary`: first safe path; `lines` summed from `countDiffLines(c.diff)` when unified `diff` is present on completion |
| `delete` | `edit` | `paths` from `safePath` over `locations`/`rawInput`; `summary`: `Deleted <path>` (or omitted) |
| `move` | `edit` | `paths` from `safePath` over `locations`/`rawInput`; `summary`: `Moved <from> -> <to>` (from validated paths only) |
| `execute` | `test` or `run` | Pass `rawInput.command` through `summarizeSafeCommand` (never raw command args/output); extract numeric `exitCode` (`exitCode ?? exit_code`), `durationMs` (`durationMs ?? duration_ms`), and `tests` via `parseTestCounts` when `kind === "test"` |
| `search` | `search` | `paths` from `safePath` over `locations`/`rawInput.path`; `summary`: `in <path>` (never `query`/`pattern`) |
| `fetch` | `web` | `summary`: `redactedUrl(rawInput.url)` when present (never unredacted URL or raw title/prompt) |
| `think` / `switch_mode` / `other` / unknown | `other` | `summary`: `"Thinking"` / `"Switching mode"` / omitted (never untrusted raw args) |

Status & sparse-update rules:
- `"pending"` / `"in_progress"` / omitted -> `"started"` (merges `kind`, `summary`, `paths`, `lines`, `progress` from `previous` so sparse `tool_call_update` frames preserve earlier metadata).
- `"completed"` -> `"completed"` (never flipped to `"failed"` on `exitCode`).
- `"failed"` -> `"failed"`.
- `progress`: accepted only when `current` is a non-negative integer (optional positive integer `total`; `label` allowlisted to short plain stage token `/^[a-zA-Z0-9 ._-]{1,32}$/`).
- Required `title`: set to safe `summary ?? kind ?? "tool"`.

---

## 4. Build tasks and file ownership

**Rules for coding agents**:
- Edit only the files your task owns in the table below.
- Verify with `npm run typecheck` and your task's test files via `node --test --experimental-strip-types test/<f>.test.ts`.
- Do not edit `src/providers/acp.ts` (not in this checkout). Do not commit.

**Order and parallelism**:
```
T1 ──┬──► T2 ──► T4
     └──► T3
```
- **Stage 1**: `T1` alone (freezes contracts, allowlist helpers, and pure ACP mapper; builds and tests independently).
- **Stage 2**: `T2` and `T3` run in **parallel** (zero shared files; neither imports from the other).
- **Stage 3**: `T4` runs after `T2` (may overlap `T3`; zero shared files across all four tasks).

| Task | Owns (creates or edits) | Depends on |
|---|---|---|
| **T1** Contracts, allowlist helpers, ACP mapper | `src/host/session.ts`, `src/host/protocol.ts`, `src/host/eventlog.ts`, `src/host/tool-summary.ts` (new), `src/providers/acp-tools.ts` (new), `test/tool-summary.test.ts` (new), `test/acp-tools.test.ts` (new), `test/transport.test.ts` | none |
| **T2** Pure formatter, width/emoji engine, view-state reducer, renderer | `src/host/format.ts` (new), `src/host/render.ts`, `test/format.test.ts` (new), `test/render.test.ts`, `test/fixtures/tui/sample-events.jsonl` (new) | T1 |
| **T3** Codex & Claude provider tool enrichment | `src/providers/codex.ts`, `src/providers/claude.ts`, `test/fake-codex.ts`, `test/codex.test.ts`, `test/claude.test.ts` | T1 |
| **T4** TTY live writer, host wiring, header metadata | `src/host/tty.ts` (new), `src/host/hoststate.ts`, `src/host/host.ts`, `src/host/fake.ts`, `src/transports/host.ts`, `test/tty.test.ts` (new), `test/host.test.ts`, `test/cli.test.ts` | T1, T2 |

Task scope summaries:
- **T1**: Add §1 optional schemas to `session.ts`/`protocol.ts`, return `LogEvent` from `EventLog.append`, build `tool-summary.ts` (§2.5) and `acp-tools.ts` (§3.3) with zero imports from `render.ts`/`format.ts`, plus unit and backwards-compat schema tests.
- **T2**: Build `format.ts` (§2.4) and reskinned pane renderers in `render.ts` (§2.2–2.3) while keeping `safeText`, `renderRequest`, `renderQuestionPrompt`, `renderEvent`, `renderEvents`, and `statusOsc` byte-for-byte unchanged. Add `test/fixtures/tui/sample-events.jsonl`.
- **T3**: Update `CodexSession.emitItem` (§3.1) and `ClaudeSession.receive` (§3.2) using `tool-summary.ts` with best-effort parsing, strict allowlists, and unchanged `title`/`status`/cadence/approval payloads.
- **T4**: Build `PaneWriter` (`tty.ts`, §2.6), add `gitBranch` (`hoststate.ts`), pass optional `worker`/`label`/`branch` in `HostTransport.launch`, wire `ViewState` + `PaneWriter` + single-owner request display + first-key readline ownership + spinner timer + transient `responding` flag + finish cards into `host.ts`, add optional `tools` to `fake.ts`, and verify PTY/resize/CLI transcript tests.

---

## 5. Acceptance checks

### Per-task checks

- **T1**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tool-summary.test.ts` — URL redaction, `safePath` rejection of credentials/newlines/URLs, `shortenPath`, shell wrapper unwrapping, `detectTestCommand`, `summarizeSafeCommand` allowlist (never leaks arbitrary args/env/scripts/URLs), `parseTestCounts` on real captured output samples for Node 26 spec (`ℹ tests`/`ℹ pass`/`ℹ fail`/`ℹ skipped`), TAP (`# tests/...`), `pytest`, `vitest`/`jest`, and `cargo test` (including omitting counts when `truncated: true`), `countDiffLines`.
  - `node --test --experimental-strip-types test/acp-tools.test.ts` — every ACP kind, sparse `tool_call_update` merging with `previous` keeping `status: "started"`, `exitCode` without flipping `"completed"` to `"failed"`, URL redaction, sentinel leak checks (no raw command args/queries/patterns/secrets in `title`, `summary`, `paths`, or `progress.label`).
  - `node --test --experimental-strip-types test/transport.test.ts` — old `tool` events without optional fields parse; enriched `tool` events parse; unknown `status: "progress"` is rejected; `HostSpec` round-trips with and without `worker`/`label`/`branch`.
- **T2**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/format.test.ts` — `singleLine` collapses LF/CR/TAB and strips control chars; `displayWidth` for ASCII, VS16 emoji (`✏️`, `🛡️`, `⌨️`, `⏱️`), default emoji, CJK/fullwidth, combining marks, ANSI-stripped width; `truncateWidth` never splits graphemes; `wrapWidth` preserves paragraphs and breaks long tokens without dropping characters; `renderBox` right-border alignment at widths 80, 50, 32, 20, and plain fallback at 12 cols; `detectRenderOptions` with `NO_COLOR=1`, `TERM=dumb`, `LC_ALL=C`, UTF-8 locales, and unknown/narrow `columns`.
  - `node --test --experimental-strip-types test/render.test.ts` — all existing tests pass unchanged; exact `renderEvents()` transcript equality before vs after adding optional fields on a command, Claude tool, and approval; `reduceEvent` (retaining first `startedAtMs` on repeated `started` updates, ignoring duplicate terminal frames per `(turn, id)`, derived progress from selected in-flight action without leaking across actions, policy-only `request.resolved` with no `request.opened` leaving `phase` unchanged, nonblocking question not setting `phase = "blocked"`, `request.opened` not emitting duplicate commits); `renderRequestCard` wrapping a Codex `permission` grant with a long path at the end of `title` at narrow width, Claude `WebFetch` approval with no `command`, and preserving `n [reason] to decline` + `y to approve`; action lines (plain verbs, never falling back to raw `title` on enriched events, `+N −M`, test counts, `exit N`); finish cards; legacy `tool` events; full replay of `test/fixtures/tui/sample-events.jsonl`.
- **T3**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/codex.test.ts` — all existing tests pass; new `"tools"` scenario verifies `commandExecution` (`read`/`search`/`test`/`run`, `exitCode`, `durationMs`, `tests`), `fileChange` (`paths`, `lines`, moved file `move_path` preserved for approval), `mcpToolCall`, `collabAgentToolCall`, malformed optional metrics do not fail/close the session, sentinel values stay out of `summary`/`paths`, and `renderEvents()` matches baseline byte-for-byte.
  - `node --test --experimental-strip-types test/claude.test.ts` — all existing tests pass; new tests cover `Read`, `Edit`/`Write` (measured `gitDiff`/`structuredPatch` only; no `lines` on `staged: true`, `is_error: true`, or multi-`tool_result` frames), `Bash` (allowlisted test/command summary, test count parsing, error `exitCode`), `Grep`, `Glob`, `WebFetch` (redacted URL), `WebSearch`, `Agent`/`Task`, `mcp__*`, malformed optional payloads do not fail stream, sentinel values in Bash description/args/scripts, Grep pattern, WebSearch query, WebFetch query/prompt, and Agent description stay absent from serialized events, and `renderEvents()` matches baseline byte-for-byte.
- **T4**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tty.test.ts` — `PaneWriter` single-line erase/redraw, `commit()` preserving live line below, `pauseLive()`/`resumeLive()`, safe `resize()` shrinking a 1-line and 2-line footer without overwriting a permanent line above, suppression when `columns` is unknown or `< 20`, LF/TAB normalized to 1 physical row, non-TTY append-only mode with zero cursor escapes.
  - `node --test --experimental-strip-types test/host.test.ts` — all existing tests pass (including PTY secret-question redaction, `y to approve`, `statusOsc` preserved under `NO_COLOR`/non-TTY, `Press Enter to close`); new tests cover: header card + finish card + single completed line per tool; two open requests displayed sequentially (single owner), nonblocking question, and policy-only resolution; interruption after `text.delta` producing permanent narration identical to `renderTranscript` replay; PTY test (with explicit `TIOCSWINSZ`) typing a partial plain/secret answer, injecting a spinner tick, tool completion, and request withdrawal before Enter, verifying zero footer bleed into the typed line, preserved decision binding, and sentinel/secret absence from `events.jsonl`, pane bytes, and `screen.txt`.
  - `node --test --experimental-strip-types test/cli.test.ts` — all existing tests pass; exact `status --events` transcript comparison before and after tool enrichment for a command, Claude-style tool, and approval.

### Overall verification (after T1–T4 merge)

1. `npm run typecheck`
2. Full test run: `npm test` (plus individual suite runs for all 11 suites listed in §4–5).
3. **Manual visual check** (render `test/fixtures/tui/sample-events.jsonl` at 80 cols color/UTF-8, 42 cols narrow, 12 cols ultra-narrow, and 80 cols ASCII/`NO_COLOR`) confirming vertical box border alignment with emoji, full wrapped approval grant titles without truncation, zero non-ASCII/SGR bytes in ASCII/no-color mode, single action lines, and finish card at end.

---

## Review responses

- **B1** (resolved): Added pane-only `renderRequestCard` that wraps the full sanitized `request.title` and all grant fields without truncation even at narrow widths, preserves `n [reason] to decline` and `y to approve`, leaves `renderQuestionPrompt` verbatim, and adds tests for long-path permission grants and `WebFetch` approvals.
- **B2** (resolved): Defined strict per-provider/per-tool allowlists applied before event emission (omitting Bash descriptions/args/scripts, Grep/Glob patterns, WebSearch queries, Agent descriptions/prompts, raw outputs, and edit contents), added `safePath` and sentinel leak tests against serialized events, pane, and `screen.txt`, and kept existing approval payload paths intact.
- **B3** (resolved): Kept `ToolStatus` (`"started" | "completed" | "failed"`), existing `title`/`status` values, and Codex event cadence unchanged (deferring `webSearch`/`imageView`), moved pane text to optional `summary`, reused `status: "started"` for progress updates, preserved legacy `renderRequest`/`renderEvents` untouched, and added exact CLI transcript equality tests.
- **B4** (resolved): Introduced `inputOwned()` gating across all pane commits via `commitPane()`, synchronous footer pause in the prepended `keypress` listener before echo, retention of pause across request changes/withdrawals or CLI-started turns until the bound line finishes, preserved secret-aware `echo` and decision binding, and added the PTY race test.
- **S1** (resolved): Made `host.ts` (`updatePane()` + `promptQuestion()`) the sole owner of live request display, restricted `reduceEvent` on `request.opened` to presentation state, handled policy-only `request.resolved` as a no-op on phase/output, and added tests for two open requests, nonblocking questions, and policy-only decisions.
- **S2** (resolved): Replaced `streamingText` buffering/flushing with a transient `responding` boolean, committing permanent narration strictly from logged `message` events so live output matches replay, with an interruption-after-delta test.
- **S3** (resolved): Added `singleLine()` LF/TAB normalization, removed the fake 20-column minimum floor (suppressing live lines when width is unknown or `< 20` and using unboxed fallback below 12 cols), specified safe `resize()` fallback that never cursor-ups past guaranteed single-row live lines into permanent rows, kept `statusOsc` independent of color/TTY, and added `TIOCSWINSZ` + shrink-preservation tests.
- **S4** (resolved): Made all optional provider enrichment best-effort (never throwing into Codex RPC or Claude stream), preserved unshortened Codex `this.filePaths` (with `move_path`), guarded Claude `tool_use_result` association to single matching non-detached results, emitted Claude `lines` only from measured applied `gitDiff`/`structuredPatch` when `!staged && !is_error`, and added tests for malformed metrics, moved files, and staged/failed edits.
- **S5** (resolved): Added Node 26 default spec summary (`ℹ tests`/`ℹ pass`/`ℹ fail`/`ℹ skipped`) alongside TAP in `parseTestCounts`, guarded multi-suite summing (`cargo test`) against truncated tails by omitting counts when `truncated` is true, and required real captured runner samples in tests.
- **S6** (resolved): Separated extraction/allowlisting (T1, zero imports from `render.ts`/`format.ts`) from display-width truncation and terminal sanitization (T2), passed width/color/UTF-8/home/clock explicitly via `RenderOptions` from the host, making T1–T4 independently buildable and testable with disjoint files.
- **N1** (resolved): Simplified to a single live status line (`renderLiveFooter`), derived displayed progress from the selected in-flight action (removing `activeProgress`), retained first `startedAtMs` on repeated `started` updates, ignored duplicate terminal frames per `(turn, id)`, and deferred general shell/script summarization, `countTextDiff`, and unfixtured test-runner parsers.
