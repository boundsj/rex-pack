# Plan: structured worker pane reskin

Status: implementation plan (rev 3, re-review findings addressed), 2026-11-28. Repo: `rex-pack` (TypeScript, Node >=26, Zod 4).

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
- **Fixed-vocabulary / structured-provenance disclosure before emission**: new optional `tool` fields (`summary`, `paths`, `progress.label`) never accept arbitrary strings by shape. `summary` receives only fixed runner/executable names, fixed per-tool subcommands, URL origins (`scheme://host[:port]` via `redactedUrlOrigin`, stripping userinfo/pathname/query/fragment), or structured provider path fields with known filesystem provenance; `paths` receives only dedicated structured provider path fields (never shell tokens); `progress.label` receives only a fixed vocabulary of known stage words. Raw stdout/stderr, shell arguments/options/scripts/heredocs/env assignments, unknown executables/subcommands, search patterns, web queries, URL pathnames, sub-agent descriptions/prompts/types, edit contents, and arbitrary stage labels are omitted. Providers parse `lines`, `tests`, and `exitCode` locally in memory.
- **Explicit disclosure boundary**: existing legacy `event.title` on Codex `commandExecution` (`src/providers/codex.ts:461–463`) and approval drafts in `request.opened` (`src/providers/codex-requests.ts:79–89`, `src/providers/claude.ts:319`) intentionally keep their existing payloads so CLI `status --events` stays byte-identical and humans can inspect exact commands/grants before approving. The pane renderer and `renderTranscript` **never** display raw `event.title` (including for legacy `kind === undefined` events), and secret-question answers remain excluded from pane output, `events.jsonl`, and `screen.txt`.

### 1.2 Duration calculation

1. If a finished `tool` event (`completed` or `failed`) carries a provider-reported `durationMs`, use it.
2. Otherwise, the view-state reducer computes `Math.max(0, Date.parse(finished.at) - prev.startedAtMs)` using the **first** `started` timestamp recorded for that `id`.
3. `EventLog.append(...)` in `src/host/eventlog.ts` changes return type from `void` to `LogEvent` (returning the parsed `record` it just appended), so live `host.ts` and offline replay pass identical timestamped `LogEvent`s into `reduceEvent`.
4. While starting (between `host.started` and `session.ready`/`session.failed`), the live status line displays `Math.max(0, nowMs - hostStartedAtMs)` using `host.started.at`. While a turn is running, it displays `Math.max(0, nowMs - turnStartedAtMs)` on the spinner tick.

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
| `src/host/tool-summary.ts` | Pure fixed-vocabulary extraction: URL origin redaction, structured path sanity/shortening, shell wrapper unwrap, fixed test-runner & command classification, fixed progress stage allowlist, completeness-gated test-count parsing, hunk-aware diff/patch line counting (no display-width truncation) | `redactedUrlOrigin(value)`, `safePath(value)`, `shortenPath(path, workdir?, home?)`, `unwrapShellCommand(raw)`, `detectTestCommand(cmd)`, `summarizeSafeCommand(raw)`, `safeProgressLabel(value)`, `parseTestCounts(output, opts?)`, `countDiffLines(diff)`, `countPatchLines(hunks)` |
| `src/host/format.ts` | Single-line normalization, tab-expanding multiline sanitization, display width, emoji/CJK measurement, truncation, wrapping, ANSI color, UTF-8/ASCII glyph table, box and progress-bar primitives | `RenderOptions`, `detectRenderOptions(env?, stdout?, home?)`, `singleLine(text)`, `sanitizeMultiline(text)`, `displayWidth(text)`, `truncateWidth(text, maxWidth, utf8?)`, `wrapWidth(text, maxWidth)`, `formatDuration(ms)`, `formatClock(iso, timeZone?)`, `renderBox(lines, opts)`, `renderProgressBar(current, total, width, utf8)` |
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
  paths?: string[];
  startedAtMs: number;
  progress?: ToolProgress;
}

export interface FinishedAction {
  id: string;
  kind?: ToolKind;
  summary?: string;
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
  hostStartedAtMs: number | null;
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
- `host.started`: set `hostStartedAtMs = Date.parse(event.at)` (retaining `phase = "starting"` so the starting live footer runs until `session.ready` or `session.failed`).
- `session.ready`: update `header.model = event.model ?? state.header.model`; emit `{ kind: "header", header }` once (`headerPrinted = true`); set `phase = "ready"`.
- `session.failed`: if `!headerPrinted`, emit `header` first; emit `{ kind: "finish", outcome: { status: "failed", reportSaved: false, failure: event.failure, durationMs: null } }`; set `phase = "failed"`.
- `turn.accepted`: set `turn = event.turn`, `turnStartedAtMs = Date.parse(event.at)`, `phase = "working"`, clear `inProgress`, `completedIds`, `lastActionLabel = null`, `responding = false`, reset `actionCount = 0`; emit `{ kind: "turn", turn: event.turn, at: event.at }`.
- `model`: update `header.model = event.model` (top header card is never cursor-rewritten).
- `message`: clear `responding = false`; if `event.text.trim().length > 0`, emit `{ kind: "narration", text: event.text }`.
- `tool`:
  - `status === "started"`: if `completedIds.has(event.id)`, ignore. If `inProgress.has(event.id)` (repeated update carrying `progress` or refined metadata), **retain the original `startedAtMs`** and merge defined optional fields (`kind`, `summary`, `paths`, `progress`). Otherwise insert new `InProgressAction` (never copying raw `event.title`). Clear `responding = false`. Emit **nothing** to `commit`.
  - `status === "completed" | "failed"`: if `completedIds.has(event.id)`, ignore duplicate terminal frame. Mark `completedIds.add(event.id)`, remove from `inProgress`, increment `actionCount`, compute `durationMs = event.durationMs ?? (prev ? Math.max(0, Date.parse(event.at) - prev.startedAtMs) : undefined)`, `failed = event.status === "failed" || (event.exitCode !== undefined && event.exitCode !== 0)`, merge `kind`/`summary`/`paths` with `prev` (never copying raw `event.title`), update `lastActionLabel`, and emit one `{ kind: "action", action }` to `commit`.
- `request.opened`: **presentation state only** — store `event.request` in `pendingRequests`; set `phase = "blocked"` only if `event.request.blocking && event.request.kind !== "elicitation"`. Emit **nothing** to `commit` (in live mode, `host.ts`'s `updatePane()` is the sole owner of request cards and per-question stepping; in offline `renderTranscript()`, non-elicitation `request.opened` events render via `renderRequestCard`).
- `request.resolved`: if `!pendingRequests.delete(event.id)` (e.g. a policy-only decision logged with no `request.opened`), do **not** change `phase` and emit **nothing**. Otherwise recompute `phase` (`"blocked"` if any remaining non-elicitation pending request is `blocking`, else `"working"` if `turn !== null`, else keep current phase) and emit `{ kind: "resolved", id, outcome, by }`.
- `turn.ended`: clear `inProgress`, `completedIds`, `responding = false`; compute `durationMs = turnStartedAtMs !== null ? Math.max(0, Date.parse(event.at) - turnStartedAtMs) : null`; set `phase = event.status === "completed" ? "done" : "failed"`; emit `{ kind: "finish", outcome: { status: event.status, reportSaved: event.report !== null, failure: event.failure, durationMs } }`.
- `session.exited`: set `phase = "exited"`.

Progress selection (derived, never stored globally): `renderLiveFooter` selects the active in-flight action as the latest entry in `inProgress` carrying `progress` (or else the latest entry in `inProgress`). When action A finishes and is deleted from `inProgress`, its progress cannot leak onto action B.

### 2.3 Visual layout, verbs, color, and fallback

- **Sanitization invariant**: every untrusted string passes through `sanitizeMultiline()` (applies `safeText()`, normalizes `\r\n`/`\r` to `\n`, and expands `\t` to `"  "`) for wrapped multiline fields, or `singleLine()` (collapsing LF/CR/TAB to spaces) for single-row fields, **before** display-width measurement, truncation, wrapping, or ANSI styling.
- **Width invariant**: every rendered physical line from all pane components (`renderHeader`, `renderTurnHeader`, `renderNarration`, `renderAction`, `renderRequestCard`, `renderFinishCard`, `renderLiveFooter`) strictly satisfies `displayWidth(line) <= options.width` (with `contentWidth = Math.max(1, Math.min(options.width, 100))`).
- **Plain verbs per `ToolKind`** (completed / in-progress, emoji):
  - `read`: `Read` / `Reading` (`📖`)
  - `edit`: `Edited` / `Editing` (`✏️`, U+270F + U+FE0F)
  - `run`: `Ran` / `Running` (`⚡`)
  - `search`: `Searched` / `Searching` (`🔎`)
  - `test`: `Ran tests` / `Running tests` (`🧪`)
  - `web`: `Fetched` / `Fetching` (when `summary` is a redacted origin) or `Searched web` / `Searching web` (when `summary` is omitted) (`🌐`)
  - `agent`: `Delegated` / `Delegating` (`🤖`)
  - `other`: `Ran` / `Running` (`🔧`)
  - **Generic fallback (never display raw `event.title`)**: when `action.kind === undefined` (legacy/unenriched events), display `Ran tool` / `Running tool` (`🔧` / plain text). When `action.kind !== undefined` and `action.summary === undefined`, display only the generic verb phrase (`Read file`, `Edited file`, `Ran command`, `Searched`, `Ran tests`, `Searched web`, `Delegated`, `Ran tool`). Raw `event.title` is reserved for legacy `renderEvents()` CLI transcripts.
- **Action line** (one physical row per finished action, right-aligned metadata within `contentWidth`):
  - Left (`contentWidth >= 24`): `   ✅ 🔎 Searched in src/host` or `   ❌ 🧪 Ran tests · pytest · 2 failed` (all passed through `singleLine`, with structured paths shortened via `shortenPath(..., options.workdir, options.home)`). When `contentWidth < 24`, drop the 3-column leading indent.
  - Right (dim timings, green `+N`, red `−M`, red `exit N`): `+12 −3  0.4s` or `exit 1  3.1s`.
  - Narrow-width fitting: let `minLeft = Math.min(leftWidth, 12)`. First truncate `left` down to `contentWidth - 2 - rightWidth` while `>= minLeft`. If `minLeft + 2 + rightWidth > contentWidth`, drop right-hand metrics in fixed priority order — diff lines (`+N −M`) first, then duration (`0.4s`), keeping `exit N` last; if even `exit N` cannot fit alongside `minLeft` (or `rightWidth >= contentWidth`), omit all right-hand metrics and truncate `left` strictly to `contentWidth`.
- **Header card**: 2 content lines inside a rounded box (`renderBox`):
  - Line 1: `🤖 <worker>[ (<label>)]  ·  <ProviderLabel>[ <model>]  ·  🧠 <effort>  ·  🛡️ <auto|ask> approvals` (omit null effort/model).
  - Line 2: `📁 <shortened workdir>[  ·  🌿 <branch>]` (omit null branch).
- **Turn header**: `\n ▶ Turn <N> · <HH:MM>` (`formatClock(at, options.timeZone)`), truncated to `contentWidth`.
- **Agent narration** (preserving blank-line paragraph breaks, never exceeding `contentWidth`):
  - `contentWidth >= 24`: `   💬 ` on line 1 (ASCII `  > `) with hanging indent matching prefix width (`6` UTF-8 / `4` ASCII), wrapping to `contentWidth - indent`.
  - `12 <= contentWidth < 24`: compact prefix `💬 ` (`3` cols) / `> ` (`2` cols) on line 1 with `0` hanging indent, wrapping line 1 to `contentWidth - prefixWidth` and continuation lines to `contentWidth`.
  - `contentWidth < 12`: no prefix or indent, wrapping to `contentWidth`.
- **Approval / question box — pane only (`renderRequestCard(request, opts)`)**:
  - **Legacy `renderRequest(request)` and `renderQuestionPrompt(...)` remain untouched** so `renderEvents()`, `rex-pack status --events`, and existing `test/render.test.ts` contracts do not change.
  - Signature: `renderRequestCard(request: PendingRequest, opts: RenderOptions & { questionFollows?: boolean }): string`. Always pass the **original unmodified `request`** (never mutate `questions: []`).
  - Draws a rounded yellow border (ASCII `+-|` and no color when `!utf8` / `!color`; plain unboxed wrapped lines when `opts.width < 12`) with top title `✋ Approval needed · <id>` (or `✋ Question · <id>`).
  - **Full grant visibility (never truncated, tab-expanded before measuring)**:
    - First body block wraps the **complete** `sanitizeMultiline(request.title)` across as many inner rows as needed (critical for Codex `item/permissions/requestApproval`, where network/filesystem permissions live only in `title`, and Claude `WebFetch`, where the URL lives only in `title`).
    - Subsequent body blocks wrap every present field via `sanitizeMultiline` without dropping characters: `⚡ <command>`, `📁 <cwd>`, each entry in `paths`, `💡 <reason>` (preserving line breaks), scope (`For this tool call only.` / `For the rest of this turn.`), and `questions` when present and `!opts.questionFollows`.
  - **Controls unchanged (explicit `questionFollows` option distinguishes stepped vs empty-question cards)**:
    - When `opts.questionFollows === true` (set by `host.ts` right before `promptQuestion()` when `request.kind === "question" && (request.questions?.length ?? 0) > 0`): omit inline `questions` and omit the box footer row; `host.ts` immediately prints existing `renderQuestionPrompt(question, index, total)` verbatim (preserving its `/decline` prompt).
    - When `!opts.questionFollows` and `request.kind === "question"` (including a valid Codex `item/tool/requestUserInput` with `questions: []`): footer row `⌨️  n [reason] to decline` (ASCII: `n [reason] to decline`).
    - When `!opts.questionFollows` and `request.kind !== "question"` (approvals): footer row `⌨️  y to approve  ·  n [reason] to decline` (ASCII: `y to approve | n [reason] to decline`).
- **Finish card**: rounded box with green border (`🎉 Done · report saved · <dur>` / `🎉 Done · no report · <dur>`), red border (`💥 Failed · <failure.class> · <failure.message>` plus wrapped/second line `Resets at <failure.resetAt>` when set), or yellow/dim border (`⏹ Interrupted · <dur>`).
- **Single live status line (`renderLiveFooter(state, frame, nowMs, opts): string | null`)**:
  - Returns `null` when `phase` is not `"starting"`/`"working"` or when `opts.width < MIN_LIVE_WIDTH` (`20`).
  - Otherwise returns **one** single-line string strictly truncated to `opts.width - 1` columns:
    - Starting: ` <spinner> starting <worker>[ · ⏱️ <elapsed>]` where `<elapsed>` uses `Math.max(0, nowMs - state.hostStartedAtMs)` when `state.hostStartedAtMs !== null`.
    - Working: ` <spinner> <statusOrActiveAction> · ⏱️ <turnElapsed> · <N> actions[ · <progressBar> [<label> ]<cur>/<tot>]`
    - `<statusOrActiveAction>` is: the selected in-flight action (`<kindEmoji> <IngVerb>[ <summary>]`, plus ` (+K)` if multiple in-flight), else `responding…` if `state.responding`, else `working[ · <lastActionLabel>]`.
    - Progress bar renders only when the selected in-flight action carries `progress`.
- **Color & fallback (`detectRenderOptions(env, stdout, home)`)**:
  - `color = Boolean(stdout?.isTTY) && !(env.NO_COLOR && env.NO_COLOR.length > 0) && env.TERM !== "dumb"`.
  - `utf8 = /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "")`.
  - `width = typeof stdout?.columns === "number" && stdout.columns > 0 ? stdout.columns : undefined` (no fake minimum floor; static renderers like `renderTranscript` default `undefined` to `80`, while TTY live footer suppresses itself when `width` is `undefined` or `< 20`).
  - `home = home ?? env.HOME`.
  - ASCII glyph substitutions when `!utf8`: box `+-|`, separator `|`, minus `-`, ellipsis `...`, turn `>`, spinner `|/-\`, progress `#-`, status `[ok]`/`[fail]`, narration `>`, approval `!`, finish `DONE`/`FAILED`, plain verbs without emoji. All renderer-owned chrome/decorations are strictly 7-bit ASCII when `!utf8` (and zero SGR escapes when `!color`), while sanitized user/provider content (such as Unicode paths, branch names, or grant text) is preserved verbatim.
  - **OSC 7501 independence**: Rex's `statusOsc` (`\x1b]7501;state=...:app=rex-pack\x1b\\`) is emitted by `host.ts` independently of `color`, `utf8`, and TTY cursor redraws (preserving existing `test/host.test.ts` behavior).

### 2.4 Width, normalization, and box alignment (`src/host/format.ts`)

Zero new dependencies. Use Node's built-in `Intl.Segmenter(undefined, { granularity: "grapheme" })`:
1. `singleLine(text)`: applies `safeText(text)` (imported or shared control-strip regex: strips C0/C1/bidi except keeps space), replaces `[\r\n\t\u0085\u2028\u2029]+` with `" "`, collapses runs of spaces, and trims.
2. `sanitizeMultiline(text)`: applies `safeText(text)`, normalizes `\r\n` and `\r` to `\n`, and expands `\t` to `"  "` (2 spaces) so tab characters never measure as width 0 or jump terminal tab stops.
3. `displayWidth(text)`: strips ANSI SGR (`/\x1b\[[0-9;]*m/g`), then sums grapheme widths:
   - `0`: control chars, combining marks (`/\p{Mark}/u`), standalone format chars (`/\p{Cf}/u`).
   - `2`: `/\p{Emoji_Presentation}/u`, `/\p{Extended_Pictographic}/u` + `\uFE0F` (VS16: `✏️`, `🛡️`, `⌨️`, `⏱️`), regional indicator pairs, keycap sequences, East Asian Wide / Fullwidth codepoint ranges.
   - `1`: everything else (ASCII, box drawing, braille spinner, `▶`, `·`, `−`, `…`, `▰`, `▱`).
4. `wrapWidth(text, maxWidth)`: runs `sanitizeMultiline(text)` first, then wraps each line to `<= Math.max(1, maxWidth)` columns, breaking long unbroken tokens (paths, JSON permission grants, URLs) at grapheme boundaries so **no character is ever dropped** and no line exceeds `Math.max(1, maxWidth)`.
5. `renderBox(lines, opts)`:
   - **Single fallback boundary (`opts.width < 12`)**: when `opts.width < 12` (`<= 11` columns), emit plain wrapped/truncated lines without box borders so narrow splits never wrap borders.
   - When `opts.width >= 12`: `boxWidth = Math.min(opts.width, 100)`, `innerWidth = boxWidth - 4`. Each line is either truncated (header/finish cards) or wrapped via `wrapWidth` (approval/question cards) to `<= innerWidth` and padded with `innerWidth - displayWidth(line)` spaces. Top label is truncated to `Math.max(0, boxWidth - 6)`. Every output line strictly satisfies `displayWidth(line) <= opts.width`.

### 2.5 Fixed-vocabulary command, diff, and test helpers (`src/host/tool-summary.ts`)

Pure extraction only (no display-column truncation, no ANSI, no general shell/script summarizer, no source-text differ, no shape-based acceptance of arbitrary arguments or labels):
1. `redactedUrlOrigin(value)`: parses `http:` / `https:` URLs and returns `url.origin` only (scheme + host + optional port; strips userinfo, pathname, query, and fragment); returns `undefined` for invalid or non-web URLs.
2. `safePath(value)`: basic sanity check (non-empty string, `<= 260` chars, no control chars/CR/LF/TAB, no `://`). **Applied only to dedicated structured path fields with known filesystem provenance from the provider schema** — never to arbitrary shell command tokens or free-form labels.
3. `shortenPath(path, workdir?, home?)`: strips `workdir/` prefix (when inside `workdir`) or `home` -> `~`.
4. `unwrapShellCommand(raw)`: strips a single outer `(/bin/|/usr/bin/)?(ba|z|da)?sh -*c ['"]...['"]`, leading `cd <dir> && `, and leading `VAR=val ` env prefixes solely to inspect the leading command tokens.
5. `detectTestCommand(raw)`: unwraps shell wrapper and matches only a **fixed allowlist of known test runners** (`npm test`, `npm t`, `npm run test`, `pnpm test`, `yarn test`, `bun test`, `node --test`, `vitest`, `jest`, `mocha`, `pytest`, `python -m pytest`, `python3 -m pytest`, `uv run pytest`, `cargo test`, `go test`, with optional `npx`/`pnpm exec`/`yarn` prefix for JS runners). Returns only the fixed canonical runner name (e.g. `"npm test"`, `"node --test"`, `"pytest"`, `"cargo test"`). **Never scrapes target paths or arguments from the command string.**
6. `summarizeSafeCommand(raw)`:
   - If `detectTestCommand(raw)` matches: returns `{ kind: "test", summary: runnerName }` (fixed canonical runner name; no scraped `paths` or args).
   - Otherwise: checks the executable basename against a **fixed allowlist of known dev executables** (e.g. `git`, `npm`, `pnpm`, `yarn`, `bun`, `npx`, `node`, `tsc`, `tsx`, `eslint`, `prettier`, `biome`, `vitest`, `jest`, `mocha`, `pytest`, `python`, `python3`, `uv`, `pip`, `cargo`, `rustc`, `rustfmt`, `clippy`, `go`, `make`, `cmake`, `docker`, `gh`, `rg`, `grep`, `find`, `ls`, `cat`, `head`, `tail`, `sed`, `awk`, `wc`, `diff`, `patch`, `mkdir`, `cp`, `mv`, `rm`, `touch`, `chmod`, `tar`, `zip`, `unzip`, `curl`, `wget`, `jq`, `rex-pack`). For multi-subcommand tools (`git`, `npm`, `pnpm`, `yarn`, `bun`, `cargo`, `go`, `docker`, `gh`, `rex-pack`), appends the next token **only** if it is in that tool's **fixed subcommand allowlist** (for `npm`/`pnpm`/`yarn`/`bun run`, only fixed common script names `test`/`build`/`typecheck`/`lint`/`check`/`format`/`fmt`/`dev`/`start`, otherwise just `<tool> run`). Unknown executables or unknown subcommands are omitted (`{ kind: "run" }`, `summary: undefined`). **Never** emits arbitrary arguments, option values, unknown executables/subcommands, URLs, scripts, heredocs, or env values.
7. `safeProgressLabel(value)`: checks `value` (trimmed, lowercased) against a **fixed vocabulary of known stage words** (`reading`, `searching`, `editing`, `building`, `compiling`, `testing`, `linting`, `formatting`, `installing`, `fetching`, `analyzing`, `indexing`, `running`, `checking`, `verifying`, `uploading`, `downloading`, `thinking`); returns the normalized stage word or `undefined` for any other string.
8. `parseTestCounts(output, { complete = false } = {})`: fail-closed (`complete` defaults to `false`). Parses real runner output summaries (tested against captured fixtures):
   - `node --test` default spec reporter: `^\s*ℹ\s+(tests|pass|fail|skipped)\s+(\d+)` (also handles ASCII `i` fallback if present)
   - `node --test` TAP reporter: `^#\s+(tests|pass|fail|skipped)\s+(\d+)`
   - `pytest`: final summary line (`(\d+) passed`, `(\d+) failed`, `(\d+) errors?`, `(\d+) skipped`)
   - `vitest` / `jest`: `Tests\s+...` summary line
   - `cargo test`: sums `test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;` **only when `complete === true`**; returns `undefined` whenever `complete !== true` (completeness unknown or output truncated, preventing partial multi-suite totals).
   - Returns `ToolTests` only when at least one count is matched.
9. `countDiffLines(diff)` and `countPatchLines(hunks)`:
   - `countDiffLines(diff)`: **hunk-aware** unified diff counter. Ignores everything outside `@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@` hunks (including `---`/`+++` file headers). Inside each hunk, tracks remaining `(oldRem, newRem)` lines so real content lines starting with `+` (including `+++...`) increment `added` and real lines starting with `-` (including `---...`) increment `removed`, while `\ No newline at end of file` does not decrement counts. Returns `ToolLines` **only** when at least one valid `@@` hunk was parsed and all hunks balanced cleanly; returns `undefined` on missing, empty, or malformed/truncated diffs.
   - `countPatchLines(hunks)`: counts leading `+` and `-` lines directly inside structured hunk arrays (`{ lines: string[] }[]`, preserving `+++`/`---` content lines). Returns `undefined` when `hunks.length === 0`.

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
- **Readline input ownership & buffered output (`src/host/host.ts`)**:
  - Two predicates:
    - `editingInput = () => input !== undefined || (terminal && rl.line.length > 0)` (user has any unsubmitted input; readline owns the cursor and physical rows, which may wrap across multiple rows or have a mid-line cursor).
    - `inputOwned = () => shown !== null || editingInput()` (user has unsubmitted input OR a request is currently shown).
  - **Pause BEFORE readline moves the cursor**: in the prepended `keypress` listener `captureRequest(_text, key)`:
    - On **every** keypress — including `return`/`enter` on an empty line, cursor arrows, backspace, `ctrl+c`, and normal characters — **synchronously** call `pauseLiveFooter()` (erases live footer + stops spinner timer) *before* readline echoes or moves the cursor.
    - Preserve exact existing line-binding semantics: `if (!input && key?.name !== "return" && key?.name !== "enter") input = { request: shown, secret: secretInput() }`.
  - **Buffer permanent pane output while `inputOwned()` (never call `rl.prompt(true)` or overwrite readline's rows)**:
    - All permanent pane output (actions, messages, turns, resolutions, notices, finish cards) routes through `commitPane(text)` (`statusOsc` writes directly as a zero-width OSC):
      - When `inputOwned()` is true: push `text` onto `deferredCommits: string[]` (0 bytes written to stdout; live footer stays paused).
      - When `inputOwned()` is false: flush any queued `deferredCommits` and write `pane.commit(text)`.
    - `flushDeferred()`: writes `deferredCommits.join("")` via `pane.commit(...)` and empties the queue. Called whenever `!inputOwned()` becomes true, and unconditionally before exit/shutdown notices (emitting a leading `\n` first if `terminal && (editingInput() || secretInput())`).
  - **Immediate request settlement, deferred next-request prompt (eliminates secret-input echo race)**:
    - `settle(...)` settles immediately: deletes from `pending`/`shownRequests`, logs `request.resolved`, calls `entry.resolve(decision)`, queues the resolution line via `commitPane(...)`, and clears `shown = null; answers = []` if `shown?.id === request.id` (leaving any active `input` binding untouched so `input.request` and `input.secret` remain bound to the in-progress line).
    - `updatePane()`:
      1. Always emits `statusOsc` immediately.
      2. If `editingInput()` is true: return immediately — do **not** advance `shown`, do **not** print the next pending request card or hidden-input prompt, and do **not** flush `deferredCommits` or redraw the footer.
      3. Otherwise (`!editingInput()`): if `shown === null`, call `flushDeferred()` first; then select `next = [...shownRequests.values()][0]?.visible ?? null` (only a request still pending). If `next` exists, set `shown = next; answers = []` (so `secretInput()` now reflects `next`'s echo mode!), pause the live footer, and write `next`'s card + prompt directly: for non-empty structured questions, `renderRequestCard(next, { ...renderOpts, questionFollows: true })` followed by `promptQuestion()`; otherwise `renderRequestCard(next, renderOpts)`.
    - At the end of `rl.on("line")` (after capturing `bound`, emitting `\n` if `terminal && secretInput()`, clearing `input = undefined`, checking `shown?.id !== bound.id || !shownRequests.has(bound.id)` for structured questions, and writing any immediate input-validation feedback directly while `!editingInput()`) and at the end of `ctrlC` (after discarding `rl.line` and clearing `input = undefined`): flush `deferredCommits` if `shown === null`, call `updatePane()` (publishing any next still-pending request with its own echo mode), and call `syncLiveFooter()`.
  - **Live footer lifecycle (`syncLiveFooter()`)**:
    - At startup, pass the `host.started` `LogEvent` returned by `log.append(...)` into `reduceEvent` and call `syncLiveFooter()`, so the `"starting"` footer runs immediately until `session.ready` or `session.failed`.
    - Also called after `updatePane()`, `rl.on("line")`, `ctrlC`, `session.ready`, `session.failed`, `turn.accepted`, and `turn.ended`.
    - Runs the live footer and `setInterval(..., 100).unref()` spinner **only** when `(viewState.phase === "starting" || viewState.phase === "working") && !stopping && !exited && !inputOwned()`; otherwise keeps the live footer paused/cleared and spinner stopped.
  - **Narration streaming (`text.delta`)**: sets `viewState.responding = true` (transient flag only; never buffered or flushed as permanent narration). Logged `message` events commit the wrapped `💬` block once, matching `events.jsonl` replay identically.
  - **Shutdown & resize**: `process.stdout.on("resize", ...)` updates `renderOpts.width` and calls `pane.resize(cols)`; `shutdown()` and `showExit()` flush deferred commits, call `pane.stop()`, and remove the `resize` listener.

---

## 3. Per-provider mapping tables (strict allowlist + best-effort parsing)

Edits to `src/providers/codex.ts` and `src/providers/claude.ts` stay localized to tool-event emission. **All optional metadata extraction is best-effort**: invalid, unexpected, or missing optional fields are silently omitted and must **never** throw into Codex's notification handler or Claude's stream consumer. Existing approval payload builders (`codex-requests.ts`, `claude.ts` `canUseTool`) stay intact.

### 3.1 Codex (`src/providers/codex.ts` — `emitItem` only)

Keep the exact existing `item.type` switch (`agentMessage`, `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall`; defer `webSearch`/`imageView`), exact existing `title` strings, exact existing `status` values (`started`/`completed`/`failed`), and exact unshortened `this.filePaths` map (including `move_path`) for approvals.

| Codex `item.type` | `ToolKind` | Allowlisted `summary` (for pane) | Best-effort optional fields |
|---|---|---|---|
| `commandExecution` with `commandActions` all `read` | `read` | `safePath(action.path)` | `paths` (structured `action.path`), `durationMs`, `exitCode` |
| `commandExecution` with `commandActions` containing `search` or all `listFiles` | `search` | `in <safePath>` or `files in <safePath>` (never `action.query`) | `paths` (structured `action.path`), `durationMs`, `exitCode` |
| `commandExecution` (other / empty `commandActions`) | `test` or `run` via `summarizeSafeCommand(item.command)` | fixed runner or fixed executable/subcommand only (or omitted; never scraped args) | `exitCode`, `durationMs`, `tests` via `parseTestCounts(aggregatedOutput, { complete: false })` on completion when `kind === "test"` (completeness unknown, so multi-suite `cargo test` totals are omitted) |
| `fileChange` | `edit` | first safe path (plus `(+N files)` when >1) | `paths` (structured `changes[].path`; `this.filePaths` retains full unshortened `[path, move_path]`); `lines` summed via `countDiffLines(c.diff)` **only** when `!started && item.status === "completed"` (never `failed`/`declined`) AND every entry in `item.changes` yields a valid hunk-balanced diff (otherwise omit `lines`) |
| `mcpToolCall` | `other` | `${server}/${tool}` (structured server/tool names, no arguments) | `durationMs` |
| `dynamicToolCall` | `other` | omitted (renders `Ran tool`) | `durationMs` |
| `collabAgentToolCall` | `agent` | omitted (renders `Delegated`; never emits free-form model/prompt fields) | none |

### 3.2 Claude (`src/providers/claude.ts` — `receive` + `this.tools` map only)

Keep `title: block.name` and `status: block.is_error ? "failed" : "completed"` unchanged. Change `this.tools` from `Map<string, string>` to `Map<string, ClaudeToolMeta>` (`{ title: block.name, kind, summary?, paths? }`). On `user` frames, associate frame-level `frame.tool_use_result` with a `tool_result` block **only** when the frame contains a single `tool_result` block matching a tracked `tool_use_id` and `tool_use_result` is a non-detached object matching the expected tool output (and matching `filePath` when present). Emit `lines` **only** on confirmed application (`!block.is_error && staged !== true`) from usable complete per-action diff data — numeric `gitDiff.additions`/`gitDiff.deletions` or non-empty `structuredPatch` via `countPatchLines(structuredPatch)` (omitting `lines` when `gitDiff` is absent and `structuredPatch` is empty, e.g. `FileWriteOutput` timeout, oversized `originalFile === null` update, or no-op write; never from input `old_string`/`new_string`/`content`).

| Claude `tool_use.name` | `ToolKind` | Allowlisted `summary` (from `block.input`) | Best-effort completion fields |
|---|---|---|---|
| `Read` | `read` | `safePath(file_path)` (+ ` L<start>-<end>` if positive numeric `offset`/`limit`) | `paths: [file_path]` |
| `Edit` / `MultiEdit` / `Write` | `edit` | `safePath(file_path)` | `paths: [file_path]`, `lines` from matched `tool_use_result.gitDiff` or non-empty `structuredPatch` (`countPatchLines`) only when `!is_error && staged !== true` |
| `NotebookEdit` | `edit` | `safePath(notebook_path)` | `paths: [notebook_path]` |
| `Bash` | `test` or `run` via `summarizeSafeCommand(input.command)` (never `input.description` or raw args) | fixed runner or fixed executable/subcommand only (or omitted; never scraped args) | `tests` via `parseTestCounts(stdout + stderr, { complete })` when `kind === "test"` (skipped if `interrupted`, `backgroundTaskId`, or `timedOutAfterMs` is set; `complete: true` **only** when a matched `BashOutput` has none of `persistedOutputPath`, `persistedOutputSize`, `rawOutputPath`, `interrupted`, `backgroundTaskId`, or `timedOutAfterMs`, else `complete: false`), `exitCode` parsed from error text (`Exit code (\d+)`) when `is_error` |
| `Grep` | `search` | `in <safePath(path)>` (never `input.pattern`) | `paths: path ? [path] : undefined` |
| `Glob` | `search` | `in <safePath(path)>` (never raw pattern) | `paths: path ? [path] : undefined`, `durationMs` from `GlobOutput.durationMs` if non-negative int |
| `WebFetch` | `web` | `redactedUrlOrigin(input.url)` (origin only — strips userinfo, pathname, query, fragment; omitted if invalid) | none |
| `WebSearch` | `web` | omitted (never `input.query`) | none |
| `Agent` / `Task` | `agent` | omitted (renders `Delegated`; never emits `subagent_type`, `description`, or `prompt`) | none |
| `mcp__<server>__<tool>` | `other` | `${server}/${tool}` (structured server/tool names, no arguments) | none |
| Any other tool | `other` | omitted | none |

### 3.3 ACP pure helper (`src/providers/acp-tools.ts`, no edits to `src/providers/acp.ts`)

Export a pure mapper so the parallel `grok-acp` branch can integrate with one call (`hooks.emit({ type: "tool", nativeTurnId, ...mapAcpToolCall(update, prev) })`). Uses the same fixed-vocabulary / structured-provenance rules for both `title` and `summary` and imports only `session.ts` and `tool-summary.ts` (zero dependency on `render.ts`/`format.ts`).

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
| `read` | `read` | `paths` from `safePath` over structured `locations` / `rawInput.path`/`file_path`; `summary`: first safe path |
| `edit` | `edit` | `paths` from `safePath` over structured `locations` / `content[].path` / `rawInput`; `summary`: first safe path; `lines` summed from `countDiffLines(c.diff)` **only** when `status === "completed"` AND every edit content entry yields a valid hunk-balanced diff (otherwise omit `lines`) |
| `delete` | `edit` | `paths` from `safePath` over structured `locations`/`rawInput`; `summary`: `Deleted <path>` (or omitted) |
| `move` | `edit` | `paths` from `safePath` over structured `locations`/`rawInput`; `summary`: `Moved <from> -> <to>` (from structured path fields only) |
| `execute` | `test` or `run` | Pass `rawInput.command` through `summarizeSafeCommand` (fixed runner/executable/subcommand only; never raw args/output or scraped `paths`); extract numeric `exitCode` (`exitCode ?? exit_code`), `durationMs` (`durationMs ?? duration_ms`), and `tests` via `parseTestCounts(output, { complete: rawOutput.truncated === false })` when `kind === "test"` (defaults to `complete: false`) |
| `search` | `search` | `paths` from `safePath` over structured `locations`/`rawInput.path`; `summary`: `in <path>` (never `query`/`pattern`) |
| `fetch` | `web` | `summary`: `redactedUrlOrigin(rawInput.url)` (origin only — strips pathname/query/fragment/credentials; omitted if invalid) |
| `think` / `switch_mode` / `other` / unknown | `other` | `summary`: `"Thinking"` / `"Switching mode"` / omitted (never untrusted raw args or raw `title`) |

Status & sparse-update rules:
- `"pending"` / `"in_progress"` / omitted -> `"started"` (merges `kind`, `summary`, `paths`, `lines`, `progress` from `previous` so sparse `tool_call_update` frames preserve earlier metadata).
- `"completed"` -> `"completed"` (never flipped to `"failed"` on `exitCode`).
- `"failed"` -> `"failed"`.
- `progress`: accepted only when `current` is a non-negative integer (optional positive integer `total`; `label` mapped through `safeProgressLabel` fixed stage vocabulary — arbitrary labels such as `"PRIVATE_MARKER"` are omitted).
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
- **T4**: Build `PaneWriter` (`tty.ts`, §2.6), add `gitBranch` (`hoststate.ts`), pass optional `worker`/`label`/`branch` in `HostTransport.launch`, wire `ViewState` + `PaneWriter` + starting-phase footer lifecycle + single-owner request display (`questionFollows` option) + keypress-pause / buffered permanent output / deferred next-request prompt + spinner timer + transient `responding` flag + finish cards into `host.ts`, add optional `tools` to `fake.ts`, and verify PTY/resize/CLI transcript tests.

---

## 5. Acceptance checks

### Per-task checks

- **T1**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tool-summary.test.ts` — `redactedUrlOrigin` strips userinfo/pathname/query/fragment (`https://example.com/secret/token?a=1` -> `https://example.com`); `safePath` rejects control chars/newlines/URLs; `shortenPath`; shell wrapper unwrapping; `detectTestCommand` and `summarizeSafeCommand` fixed allowlists (verifying `npm test -- --token PRIVATE_MARKER` emits `{ kind: "test", summary: "npm test" }` with no `paths` or `PRIVATE_MARKER`, and unknown executables/subcommands fall back to `{ kind: "run" }` with `summary: undefined`); `safeProgressLabel` accepts known stage words (`"building"`) and omits `"PRIVATE_MARKER"`; `parseTestCounts` on real captured output samples for Node 26 spec (`ℹ tests`/`ℹ pass`/`ℹ fail`/`ℹ skipped`), TAP (`# tests/...`), `pytest`, `vitest`/`jest`, and `cargo test` (omits `cargo test` when `complete` is omitted or `false`, sums when `complete: true`); hunk-aware `countDiffLines` and `countPatchLines` (counts real `+++`/`---` lines inside hunks, ignores file headers, returns `undefined` on empty/missing/unbalanced hunks).
  - `node --test --experimental-strip-types test/acp-tools.test.ts` — every ACP kind, sparse `tool_call_update` merging with `previous` keeping `status: "started"`, `exitCode` without flipping `"completed"` to `"failed"`, URL origin-only redaction (no pathname), `progress.label: "PRIVATE_MARKER"` omitted vs `"building"` kept, `edit` omitting `lines` on `"failed"` or incomplete diff, `execute` omitting `cargo test` totals when completeness is unknown, sentinel leak checks in `title`, `summary`, `paths`, and `progress.label`.
  - `node --test --experimental-strip-types test/transport.test.ts` — old `tool` events without optional fields parse; enriched `tool` events parse; unknown `status: "progress"` is rejected; `HostSpec` round-trips with and without `worker`/`label`/`branch`.
- **T2**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/format.test.ts` — `singleLine` collapses LF/CR/TAB and strips control chars; `sanitizeMultiline` expands tabs before measuring/wrapping; `displayWidth` for ASCII, VS16 emoji (`✏️`, `🛡️`, `⌨️`, `⏱️`), default emoji, CJK/fullwidth, combining marks, ANSI-stripped width; `truncateWidth` never splits graphemes; `wrapWidth` preserves paragraphs, expands tabs, and breaks long tokens without dropping characters; `renderBox` right-border alignment at widths `80, 50, 32, 20, 12` (boxed minimum) and plain unboxed fallback at `11` and `8` cols (both sides of the `< 12` boundary); `detectRenderOptions` with `NO_COLOR=1`, `TERM=dumb`, `LC_ALL=C`, UTF-8 locales, and unknown/narrow `columns`; ASCII mode emits strictly 7-bit ASCII/no-SGR chrome on ASCII inputs while preserving Unicode user/provider text verbatim.
  - `node --test --experimental-strip-types test/render.test.ts` — all existing tests pass unchanged; exact `renderEvents()` transcript equality before vs after adding optional fields on a command, Claude tool, and approval; `reduceEvent` (`host.started` setting `hostStartedAtMs` and starting live footer until `session.ready`/`session.failed`; two successive turns verifying `turn.accepted` clears `lastActionLabel`; retaining first `startedAtMs` on repeated `started` updates; ignoring duplicate terminal frames per `(turn, id)`; derived progress without leaking across actions; policy-only `request.resolved` leaving `phase` unchanged; nonblocking question not setting `phase = "blocked"`; `request.opened` not emitting duplicate commits); `renderRequestCard` with real empty `questions: []` (shows `n [reason] to decline`) vs `{ questionFollows: true }` (omits inline questions and footer) alongside existing `renderQuestionPrompt` `/decline` prompt, plus wrapping a Codex `permission` grant with a long path/tab at narrow width and Claude `WebFetch` approval; cell-width invariant `displayWidth(line) <= width` asserted at widths `80, 42, 20, 12, 8` across `renderAction` (metric drop priority), `renderNarration` (narrow indentation), and `renderRequestCard` (tabbed grant fields); legacy `tool` event (`kind: undefined`, `title: "npm test -- --token PRIVATE_MARKER"`) rendering generic `Ran tool` with zero `PRIVATE_MARKER` in both live `renderCommit` and `renderTranscript` replay while `renderEvents()` preserves `title`; finish cards; full replay of `test/fixtures/tui/sample-events.jsonl`.
- **T3**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/codex.test.ts` — all existing tests pass; new `"tools"` scenario verifies `commandExecution` (`read`/`search`/`test`/`run`, `exitCode`, `durationMs`), partial two-suite `cargo test` tail omitting `tests` (completeness unknown), `fileChange` (`paths`, moved file `move_path` preserved for approval, hunk `+++`/`---` line counts on `completed`, `lines` omitted on `failed`, `declined`, and missing/incomplete diffs), `mcpToolCall`, `collabAgentToolCall`, malformed optional metrics do not fail/close the session, sentinel in `npm test -- --token PRIVATE_MARKER` stays absent from new fields (`summary`, `paths`, `progress`) while `title` / `renderEvents()` matches baseline byte-for-byte.
  - `node --test --experimental-strip-types test/claude.test.ts` — all existing tests pass; new tests cover `Read`, `Edit`/`Write` (measured `gitDiff` or non-empty `structuredPatch` with `+++`/`---` hunk lines only; `lines` omitted on empty `structuredPatch` timeout/oversized `originalFile: null` update, `staged: true`, `is_error: true`, or multi-`tool_result` frames), `Bash` (fixed runner/command summary, error `exitCode`, partial two-suite `cargo test` with `persistedOutputPath`/`persistedOutputSize` omitting `tests` vs complete `BashOutput` summing both suites), `Grep`, `Glob`, `WebFetch` (origin only, no pathname), `WebSearch`, `Agent`/`Task` (omits `subagent_type`), `mcp__*`, malformed optional payloads do not fail stream, sentinel values in Bash description/args/scripts, Grep pattern, WebSearch query, WebFetch path/query/prompt, and Agent type/description stay absent from serialized Claude `tool` events, and `renderEvents()` matches baseline byte-for-byte.
- **T4**:
  - `npm run typecheck`
  - `node --test --experimental-strip-types test/tty.test.ts` — `PaneWriter` single-line erase/redraw, `commit()` preserving live line below, `pauseLive()`/`resumeLive()`, safe `resize()` shrinking a 1-line and 2-line footer without overwriting a permanent line above, suppression when `columns` is unknown or `< 20`, LF/TAB normalized to 1 physical row, non-TTY append-only mode with zero cursor escapes.
  - `node --test --experimental-strip-types test/host.test.ts` — all existing tests pass (including PTY secret-question redaction, `y to approve`, `statusOsc` preserved under `NO_COLOR`/non-TTY, `Press Enter to close`); new tests cover: delayed startup (`openDelayMs`) showing starting footer and clearing it on `session.ready`; header card + finish card + single completed line per tool across two successive turns (verifying turn 2 clears turn 1's `lastActionLabel`); two open requests displayed sequentially (single owner), real empty-questions `question` request showing `n [reason] to decline` vs stepped question omitting card footer and showing `/decline`, nonblocking question, and policy-only resolution; interruption after `text.delta` producing permanent narration identical to `renderTranscript` replay; PTY tests (with explicit `TIOCSWINSZ`, including 20 cols) verifying: (a) Enter on an empty line pauses/clears the live footer before readline advances, (b) typing a 45-char wrapped answer at 20 cols, moving cursor left mid-line, injecting a spinner tick and tool completion, then submitting preserves all committed terminal rows with zero cursor-up erasure and flushes buffered commits cleanly after submit, (c) public-to-secret withdrawal race buffers the next secret prompt until the bound public line settles (submit or Ctrl+C), then prints the secret prompt with echo off and emits zero secret bytes to `events.jsonl`, pane bytes, or `screen.txt`, and (d) tool-argument sentinels (including `npm test -- --token PRIVATE_MARKER` and legacy `kind: undefined` tools) stay absent from pane output and `screen.txt` outside explicit approval cards.
  - `node --test --experimental-strip-types test/cli.test.ts` — all existing tests pass; exact `status --events` transcript comparison before and after tool enrichment for a command, Claude-style tool, and approval.

### Overall verification (after T1–T4 merge)

1. `npm run typecheck`
2. Full test run: `npm test` (plus individual suite runs for all 11 suites listed in §4–5).
3. **Manual visual check** (render `test/fixtures/tui/sample-events.jsonl` at 80 cols color/UTF-8, 42 cols narrow, 12 cols boxed minimum, 11 cols unboxed ultra-narrow, and 80 cols ASCII/`NO_COLOR`) confirming vertical box border alignment with emoji, full wrapped approval grant titles without truncation, strictly 7-bit ASCII/no-SGR renderer-owned decorations in ASCII/no-color mode (while preserving Unicode user content), single action lines with `displayWidth <= width`, and finish card at end.

---

## Review responses

- **B1** (resolved): Added pane-only `renderRequestCard` wrapping complete sanitized `request.title` and all grant fields without truncation at narrow widths, preserving `n [reason] to decline`, `y to approve`, and verbatim `renderQuestionPrompt`, with tests for long-path permission grants and `WebFetch` approvals.
- **B2** (resolved): Replaced shape-based argument/label filters with fixed vocabularies (known test runners, dev executables, per-tool subcommands, fixed progress stage words), restricted `paths` to structured provider path fields with known provenance, changed URL enrichment to origin-only (`redactedUrlOrigin`, stripping pathname), removed `legacyTitle` so legacy/incomplete tools use a generic pane fallback while preserving `event.title` for CLI `renderEvents()`, stated the exact disclosure boundary for legacy Codex `title` and approval drafts, and added live/replay sentinel tests.
- **B3** (resolved): Kept `ToolStatus` (`"started" | "completed" | "failed"`), existing `title`/`status` values, and Codex event cadence unchanged (deferring `webSearch`/`imageView`), moved pane text to optional `summary`, reused `status: "started"` for progress updates, kept legacy `renderRequest`/`renderEvents` untouched, and added exact CLI transcript equality tests.
- **B4** (resolved): Paused the live footer synchronously on every keypress (including Enter on an empty line), removed `rl.prompt(true)` redraws, buffered permanent pane commits in `deferredCommits` whenever the user has unsubmitted input or a request is shown, kept request settlement immediate while deferring next-request prompt publication until the bound line settles (applying the next request's echo mode before printing), and added PTY tests for empty Enter, 45-char wrapped/cursor-moved lines at 20 cols, and public-to-secret withdrawal.
- **S1** (resolved): Made `host.ts` (`updatePane()` + `promptQuestion()`) the sole owner of live request display, restricted `reduceEvent` on `request.opened` to presentation state, handled policy-only `request.resolved` as a no-op on phase/output, and added tests for two open requests, nonblocking questions, and policy-only decisions.
- **S2** (resolved): Replaced `streamingText` buffering/flushing with a transient `responding` boolean, committing permanent narration strictly from logged `message` events so live output matches replay, with an interruption-after-delta test.
- **S3** (resolved): Added `sanitizeMultiline()` to expand tabs before measuring/wrapping multiline grant fields, reduced narration and action indentation at narrow widths (`< 24` / `< 12` cols) without a `Math.max(10, ...)` floor, defined deterministic right-hand metric omission priority (drop diff lines, then duration, keeping exit code last), preserved the safe resize fallback, and required explicit `displayWidth(line) <= width` tests across widths `80, 42, 20, 12, 8`.
- **S4** (resolved): Required confirmed application (`!started && item.status === "completed"` on Codex; `!is_error && staged !== true` on Claude; `status === "completed"` on ACP) and complete usable diff data (hunk-aware `countDiffLines` preserving `+++`/`---` lines inside hunks; `countPatchLines` omitting empty `structuredPatch` on Claude `FileWriteOutput` timeout/oversized writes), while keeping move-path caching, best-effort parsing, and Claude result-ID/staged checks.
- **S5** (resolved): Changed `parseTestCounts` to fail-closed `{ complete = false }`, passed known completeness from each adapter (`false` for Codex/ACP; `true` for Claude `BashOutput` only when no `persistedOutputPath`/`persistedOutputSize`/`rawOutputPath`/`interrupted`/`backgroundTaskId`/`timedOutAfterMs` is set), omitted multi-suite `cargo test` totals whenever completeness is unknown/false, and added partial two-suite provider tests.
- **S6** (resolved): Separated extraction/allowlisting (T1, zero imports from `render.ts`/`format.ts`) from display-width formatting and terminal rendering (T2), passed width/color/UTF-8/home/clock explicitly via `RenderOptions`, keeping T1–T4 independently buildable and testable with disjoint files and no edits to `src/providers/acp.ts`.
- **S7** (resolved): Added an explicit `questionFollows?: boolean` option to `renderRequestCard(request, opts)` and passed the unmodified `request`, distinguishing a stepped question (omits inline questions and card footer before `renderQuestionPrompt`'s `/decline`) from a real empty `questions: []` request (shows `n [reason] to decline`), with assertions for both outputs and `/decline`.
- **S8** (resolved): Recorded `hostStartedAtMs` from `host.started.at` in `ViewState`, allowed `syncLiveFooter()` to run the `"starting"` footer until `session.ready` or `session.failed`, cleared `lastActionLabel = null` on `turn.accepted`, and added tests for delayed startup and two successive turns.
- **N1** (resolved): Simplified to a single live status line (`renderLiveFooter`), derived displayed progress from the selected in-flight action, retained first `startedAtMs` on repeated `started` updates, ignored duplicate terminal frames per `(turn, id)`, and deferred general shell/script summarization, `countTextDiff`, and unfixtured test-runner parsers.
- **N2** (resolved): Standardized the unboxed fallback boundary to `< 12` columns (`12` boxed minimum, `11`/`8` unboxed) across §§2.3–2.4 and §5 with tests on both sides, and scoped the ASCII check to renderer-owned chrome/decorations while preserving Unicode user/provider content verbatim.
