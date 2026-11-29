// Pure ACP tool_call / tool_call_update mapper with fixed-vocabulary disclosure rules.
import type { SessionEvent, ToolKind, ToolLines, ToolProgress, ToolTests } from "../host/session.ts";
import {
  countDiffLines,
  parseTestCounts,
  redactedUrlOrigin,
  safePath,
  safeProgressLabel,
  summarizeSafeCommand,
} from "../host/tool-summary.ts";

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function collectSafePaths(values: ReadonlyArray<unknown>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const p = safePath(value);
    if (p !== undefined && !seen.has(p)) {
      seen.add(p);
      result.push(p);
    }
  }
  return result;
}

function rawInputPaths(raw: Record<string, unknown> | undefined, keys: ReadonlyArray<string>): unknown[] {
  if (!raw) return [];
  const out: unknown[] = [];
  for (const key of keys) {
    const val = raw[key];
    if (Array.isArray(val)) out.push(...val);
    else if (val !== undefined) out.push(val);
  }
  return out;
}

function parseProgress(raw: AcpToolCallInput["progress"]): ToolProgress | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (typeof raw.current !== "number" || !Number.isInteger(raw.current) || raw.current < 0) {
    return undefined;
  }
  const progress: ToolProgress = { current: raw.current };
  if (typeof raw.total === "number" && Number.isInteger(raw.total) && raw.total > 0) {
    progress.total = raw.total;
  }
  const label = safeProgressLabel(raw.label);
  if (label !== undefined) progress.label = label;
  return progress;
}

function sumEditDiffLines(content: AcpToolCallInput["content"]): ToolLines | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const editEntries = content.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry.type === "diff" || entry.type === "edit" || entry.diff !== undefined),
  );
  if (editEntries.length === 0) return undefined;

  let added = 0;
  let removed = 0;
  for (const entry of editEntries) {
    if (typeof entry.diff !== "string") return undefined;
    const counts = countDiffLines(entry.diff);
    if (!counts) return undefined;
    added += counts.added;
    removed += counts.removed;
  }
  return { added, removed };
}

function extractDurationMs(rawOut: Record<string, unknown> | undefined): number | undefined {
  if (!rawOut) return undefined;
  const val = rawOut.durationMs ?? rawOut.duration_ms;
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : undefined;
}

function extractExecuteOutput(
  rawOutput: unknown,
  isTest: boolean,
): { exitCode?: number; durationMs?: number; tests?: ToolTests } {
  const result: { exitCode?: number; durationMs?: number; tests?: ToolTests } = {};
  if (typeof rawOutput === "string") {
    if (isTest) {
      const tests = parseTestCounts(rawOutput, { complete: false });
      if (tests) result.tests = tests;
    }
    return result;
  }

  const rawOut = asRecord(rawOutput);
  if (!rawOut) return result;

  const rawExit = rawOut.exitCode ?? rawOut.exit_code;
  if (typeof rawExit === "number" && Number.isInteger(rawExit)) {
    result.exitCode = rawExit;
  }

  const durationMs = extractDurationMs(rawOut);
  if (durationMs !== undefined) result.durationMs = durationMs;

  if (isTest) {
    let outputText = "";
    if (typeof rawOut.output === "string") {
      outputText = rawOut.output;
    } else if (typeof rawOut.aggregatedOutput === "string") {
      outputText = rawOut.aggregatedOutput;
    } else {
      const parts: string[] = [];
      if (typeof rawOut.stdout === "string") parts.push(rawOut.stdout);
      if (typeof rawOut.stderr === "string") parts.push(rawOut.stderr);
      outputText = parts.join("\n");
    }
    if (outputText.length > 0) {
      const complete = rawOut.truncated === false;
      const tests = parseTestCounts(outputText, { complete });
      if (tests) result.tests = tests;
    }
  }
  return result;
}

function mapStatus(raw: AcpToolCallInput["status"]): "started" | "completed" | "failed" {
  if (raw === "completed") return "completed";
  if (raw === "failed") return "failed";
  return "started";
}

export function mapAcpToolCall(
  input: AcpToolCallInput,
  previous?: Partial<ToolEventPayload>,
): ToolEventPayload {
  const status = mapStatus(input.status);
  const rawIn = asRecord(input.rawInput);
  const rawOut = asRecord(input.rawOutput);
  const locPaths = collectSafePaths(
    Array.isArray(input.locations)
      ? input.locations.map((loc) => (loc && typeof loc === "object" ? loc.path : undefined))
      : [],
  );
  const contentPaths = collectSafePaths(
    Array.isArray(input.content)
      ? input.content.map((entry) => (entry && typeof entry === "object" ? entry.path : undefined))
      : [],
  );

  let kind: ToolKind = previous?.kind ?? "other";
  let summary: string | undefined;
  let paths: string[] | undefined;
  let exitCode: number | undefined;
  let durationMs: number | undefined;
  let lines: ToolLines | undefined;
  let tests: ToolTests | undefined;

  const rawKind = input.kind ?? undefined;

  if (rawKind === undefined) {
    // Sparse tool_call_update without kind: preserve prior classification and merge new fields.
    summary = previous?.summary;
    paths = previous?.paths;

    if (kind === "read") {
      const nextPaths = collectSafePaths([...locPaths, ...rawInputPaths(rawIn, ["path", "file_path", "filePath", "paths"])]);
      if (nextPaths.length > 0) {
        paths = nextPaths;
        summary = nextPaths[0];
      }
    } else if (kind === "edit") {
      const nextPaths = collectSafePaths([
        ...locPaths,
        ...contentPaths,
        ...rawInputPaths(rawIn, ["path", "file_path", "filePath", "paths"]),
      ]);
      if (nextPaths.length > 0) {
        paths = nextPaths;
        if (summary === undefined) summary = nextPaths[0];
      }
      if (status === "completed") {
        lines = input.content !== undefined && input.content !== null
          ? sumEditDiffLines(input.content)
          : previous?.lines;
      } else if (status === "started") {
        lines = previous?.lines;
      }
    } else if (kind === "search") {
      const nextPaths = collectSafePaths([...locPaths, ...rawInputPaths(rawIn, ["path", "directory", "dir", "cwd", "paths"])]);
      const firstPath = nextPaths[0];
      if (firstPath !== undefined) {
        paths = nextPaths;
        summary = `in ${firstPath}`;
      }
    } else if (kind === "test" || kind === "run") {
      if (rawIn && typeof rawIn.command === "string") {
        const cmd = summarizeSafeCommand(rawIn.command);
        kind = cmd.kind;
        summary = cmd.summary;
      }
      const execOut = extractExecuteOutput(input.rawOutput, kind === "test" && status !== "started");
      exitCode = execOut.exitCode;
      durationMs = execOut.durationMs;
      tests = execOut.tests;
    } else if (kind === "web") {
      if (rawIn && "url" in rawIn) {
        summary = redactedUrlOrigin(rawIn.url);
      }
    }
  } else {
    switch (rawKind) {
      case "read": {
        kind = "read";
        const nextPaths = collectSafePaths([...locPaths, ...rawInputPaths(rawIn, ["path", "file_path", "filePath", "paths"])]);
        paths = nextPaths.length > 0 ? nextPaths : previous?.paths;
        summary = nextPaths[0] ?? (previous?.kind === "read" ? previous.summary : undefined);
        break;
      }
      case "edit": {
        kind = "edit";
        const nextPaths = collectSafePaths([
          ...locPaths,
          ...contentPaths,
          ...rawInputPaths(rawIn, ["path", "file_path", "filePath", "paths"]),
        ]);
        paths = nextPaths.length > 0 ? nextPaths : previous?.paths;
        summary = nextPaths[0] ?? (previous?.kind === "edit" ? previous.summary : undefined);
        if (status === "completed") {
          lines = input.content !== undefined && input.content !== null
            ? sumEditDiffLines(input.content)
            : previous?.lines;
        } else if (status === "started") {
          lines = previous?.lines;
        }
        break;
      }
      case "delete": {
        kind = "edit";
        const nextPaths = collectSafePaths([...locPaths, ...rawInputPaths(rawIn, ["path", "file_path", "filePath", "paths"])]);
        const firstPath = nextPaths[0];
        paths = nextPaths.length > 0 ? nextPaths : previous?.paths;
        summary = firstPath !== undefined
          ? `Deleted ${firstPath}`
          : (previous?.kind === "edit" ? previous.summary : undefined);
        break;
      }
      case "move": {
        kind = "edit";
        const fromRaw = rawIn
          ? (rawIn.from ?? rawIn.source ?? rawIn.old_path ?? rawIn.oldPath ?? rawIn.src)
          : undefined;
        const toRaw = rawIn
          ? (rawIn.to ?? rawIn.destination ?? rawIn.dest ?? rawIn.new_path ?? rawIn.newPath ?? rawIn.target)
          : undefined;
        const from = safePath(fromRaw) ?? (locPaths.length >= 2 ? locPaths[0] : undefined);
        const to = safePath(toRaw) ?? (locPaths.length >= 2 ? locPaths[1] : undefined);
        const nextPaths = collectSafePaths([from, to, ...locPaths, ...rawInputPaths(rawIn, ["path", "paths"])]);
        paths = nextPaths.length > 0 ? nextPaths : previous?.paths;
        summary = from && to
          ? `Moved ${from} -> ${to}`
          : (previous?.kind === "edit" ? previous.summary : undefined);
        break;
      }
      case "execute": {
        if (rawIn && typeof rawIn.command === "string") {
          const cmd = summarizeSafeCommand(rawIn.command);
          kind = cmd.kind;
          summary = cmd.summary;
        } else {
          kind = previous?.kind === "test" || previous?.kind === "run" ? previous.kind : "run";
          summary = previous?.kind === "test" || previous?.kind === "run" ? previous.summary : undefined;
        }
        const execOut = extractExecuteOutput(input.rawOutput, kind === "test" && status !== "started");
        exitCode = execOut.exitCode;
        durationMs = execOut.durationMs;
        tests = execOut.tests;
        break;
      }
      case "search": {
        kind = "search";
        const nextPaths = collectSafePaths([...locPaths, ...rawInputPaths(rawIn, ["path", "directory", "dir", "cwd", "paths"])]);
        const firstPath = nextPaths[0];
        paths = nextPaths.length > 0 ? nextPaths : previous?.paths;
        summary = firstPath !== undefined
          ? `in ${firstPath}`
          : (previous?.kind === "search" ? previous.summary : undefined);
        break;
      }
      case "fetch": {
        kind = "web";
        if (rawIn && "url" in rawIn) {
          summary = redactedUrlOrigin(rawIn.url);
        } else {
          summary = previous?.kind === "web" ? previous.summary : undefined;
        }
        break;
      }
      case "think": {
        kind = "other";
        summary = "Thinking";
        break;
      }
      case "switch_mode": {
        kind = "other";
        summary = "Switching mode";
        break;
      }
      default: {
        kind = "other";
        summary = undefined;
        break;
      }
    }
  }

  if (durationMs === undefined) {
    durationMs = extractDurationMs(rawOut);
  }

  const parsedProgress = parseProgress(input.progress);
  const progress = parsedProgress ?? (status === "started" ? previous?.progress : undefined);

  const payload: ToolEventPayload = {
    id: input.toolCallId,
    status,
    title: summary ?? kind ?? "tool",
    kind,
  };
  if (summary !== undefined) payload.summary = summary;
  if (paths !== undefined && paths.length > 0) payload.paths = paths;
  if (exitCode !== undefined) payload.exitCode = exitCode;
  if (durationMs !== undefined) payload.durationMs = durationMs;
  if (lines !== undefined) payload.lines = lines;
  if (tests !== undefined) payload.tests = tests;
  if (progress !== undefined) payload.progress = progress;

  return payload;
}
