// Terminal output for `rex-pack update`: plan, live frame, settled lines, and summary. Renderers are
// pure. Plain mode (no color, ASCII, or not a TTY) is ASCII only and never writes escape sequences.
import {
  bold,
  cyan,
  detectRenderOptions,
  dim,
  displayWidth,
  formatDuration,
  green,
  MAX_CONTENT_WIDTH,
  positiveInt,
  red,
  renderProgressBar,
  SPINNER_ASCII,
  SPINNER_UTF8,
  singleLine,
  truncateWidth,
  wrapWidthLossless,
  wrapWidthWithFirstLine,
} from "../ui/format.ts";
import { type ExecutedUpdateReport, hostKey, type UpdateEvent } from "./runner.ts";
import {
  type HostPlan,
  type HostStatus,
  type InstallMethod,
  redactHostText,
  redactSecrets,
  replaceUnsafeText,
  type SkipReason,
  type TargetPlan,
  type TargetResult,
  type TargetStatus,
  type UpdatePlan,
} from "./types.ts";

export interface RenderOptions {
  width: number;
  height?: number;
  color: boolean;
  utf8: boolean;
  tty: boolean;
}
export interface ResolveRenderInput {
  noColor?: boolean | undefined;
  ascii?: boolean | undefined;
  stdout?: { isTTY?: boolean | undefined; columns?: number | undefined; rows?: number | undefined } | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}
export const MIN_RENDER_WIDTH = 40;
export const LIVE_TICK_MS = 80;

export function clampWidth(width: number): number {
  return Math.min(MAX_CONTENT_WIDTH, Math.max(MIN_RENDER_WIDTH, Math.floor(width)));
}

export function resolveRenderOptions(input: ResolveRenderInput = {}): RenderOptions {
  const env = input.env ?? process.env;
  const tty = Boolean(input.stdout?.isTTY);
  const { color, width } = detectRenderOptions(env, input.stdout, undefined, input);
  const opts: RenderOptions = {
    width: clampWidth((tty ? width : undefined) ?? positiveInt(env.COLUMNS) ?? 80),
    color,
    utf8: color,
    tty,
  };
  const rows = tty ? positiveInt(input.stdout?.rows) : undefined;
  if (rows !== undefined) opts.height = rows;
  return opts;
}

const contentWidth = (opts: RenderOptions): number => Math.max(20, Math.min(MAX_CONTENT_WIDTH, Math.floor(opts.width)));

const UTF8_GLYPHS = {
  ...{ dino: "🦖 ", sep: " · ", arrow: "→", ellipsis: "…", ok: "✅", fail: "❌", skip: "⏸️", restart: "🔁" },
  ...{ pending: "· ", warn: "⚠️ ", local: "💻", mac: "🖥️", linux: "🐧", other: "🌐", notice: "  ⚠️ " },
};
type Glyphs = typeof UTF8_GLYPHS;
const ASCII_GLYPHS: Glyphs = {
  ...{ dino: "", sep: " | ", arrow: "->", ellipsis: "...", ok: "[ok]", fail: "[!!]", skip: "[--]", restart: "[*]" },
  ...{ pending: "[  ]", warn: "", local: "[local]", mac: "[host]", linux: "[host]", other: "[host]", notice: "  [!] " },
};
export const glyphs = (opts: RenderOptions): Glyphs => (opts.utf8 ? UTF8_GLYPHS : ASCII_GLYPHS);
const asciiOnly = (text: string, opts: RenderOptions): string =>
  opts.utf8 ? text : text.replace(/[^\x20-\x7e]/g, "?");
const cleanExact = (text: string, opts: RenderOptions): string => asciiOnly(replaceUnsafeText(text), opts);
const clean = (text: string, opts: RenderOptions): string => asciiOnly(singleLine(redactSecrets(text)), opts);
const hostName = (label: string, opts: RenderOptions): string => clean(redactHostText(label), opts);

const REASON_TEXT: Record<SkipReason, string> = {
  ...{ not_installed: "not installed", in_use: "in use", custom_wrapper: "custom wrapper" },
  ...{ custom_update_override: "custom update command configured", unknown_install_method: "unknown install method" },
  ...{ requires_sudo: "requires sudo", managed_by_rex_app: "managed by Rex.app", probe_error: "probe failed" },
  ...{ active_sessions: "active sessions", user_declined: "not confirmed", host_unreachable: "host unreachable" },
};
const METHOD_TEXT: Record<InstallMethod, string> = {
  ...{ native: "native updater", mise: "mise", npm: "npm", homebrew: "Homebrew", muse_launcher: "Muse launcher" },
  ...{ rex_app: "Rex.app", release_archive: "release archive", system_package: "system package" },
  ...{ custom_wrapper: "custom wrapper", unknown: "unknown method" },
};

export function reasonText(reason: SkipReason | null): string {
  return reason === null ? "" : REASON_TEXT[reason];
}

function skipText(reason: SkipReason | null, note: string | null): string {
  if (note && reason && !note.includes(REASON_TEXT[reason])) return `${REASON_TEXT[reason]} (${note})`;
  return note || reasonText(reason) || "skipped";
}
const failText = (reason: SkipReason | null, note: string | null): string =>
  `failed: ${note || reasonText(reason) || "unknown error"}`;

export function resultText(r: TargetResult, opts: RenderOptions): string {
  const v = (s: string | null) => s ?? "?";
  const texts: Record<TargetStatus, () => string> = {
    updated: () => `${v(r.beforeVersion)} ${glyphs(opts).arrow} ${v(r.afterVersion)}`,
    already_latest: () => `already latest (${v(r.afterVersion ?? r.beforeVersion)})`,
    skipped: () => `skipped: ${skipText(r.reason, r.note)}`,
    failed: () => failText(r.reason, r.note),
    restart_pending: () =>
      `${v(r.diskVersion ?? r.afterVersion)} on disk, restart pending${r.note ? ` (${r.note})` : ""}`,
    planned: () => `planned${r.note ? `: ${r.note}` : ""}`,
  };
  return texts[r.status]();
}

function statusSymbol(status: TargetStatus, opts: RenderOptions): string {
  const g = glyphs(opts);
  const symbols: Record<TargetStatus, string> = {
    ...{ updated: g.ok, already_latest: g.ok, failed: g.fail, skipped: g.skip },
    ...{ restart_pending: g.restart, planned: g.pending },
  };
  return symbols[status];
}

type HostOs = "darwin" | "linux" | null;
type LiveHostStatus = HostStatus | "pending" | "probing";
const hostDown = (status: LiveHostStatus): boolean => status === "unreachable" || status === "probe_failed";

function hostSymbol(isLocal: boolean, status: LiveHostStatus, os: HostOs, opts: RenderOptions): string {
  const g = glyphs(opts);
  return isLocal ? g.local : hostDown(status) ? g.other : os === "linux" ? g.linux : g.mac;
}

function hostStateText(status: LiveHostStatus, error: string | null, opts: RenderOptions): string {
  const g = glyphs(opts);
  const err = error ?? "unknown error";
  const texts: Record<LiveHostStatus, string> = {
    ...{ ok: "online", unreachable: `${g.warn}not reachable: ${err}`, probe_failed: `probe failed: ${err}` },
    ...{ probing: `checking${g.ellipsis}`, pending: `waiting${g.ellipsis}` },
  };
  return texts[status];
}

function hostOsFromPlan(host: HostPlan): HostOs {
  const action = host.targets.find((t) => t.action?.kind === "rex-archive")?.action;
  return action?.kind === "rex-archive" ? action.os : null;
}

function padEndWidth(text: string, width: number): string {
  const w = displayWidth(text);
  return w >= width ? text : text + " ".repeat(width - w);
}

function wrapHanging(prefix: string, body: string, width: number, indent: number, utf8: boolean): string[] {
  const pw = displayWidth(prefix);
  const pad = " ".repeat(Math.min(indent, Math.max(0, width - 10)));
  const trim = (line: string) => line.replace(/ +$/, "");
  if (pw > width - 10) {
    const head = truncateWidth(prefix, width, utf8);
    const rest = width - pad.length;
    return body ? [head, ...wrapWidthWithFirstLine(body, rest, rest).map((l) => trim(pad + l))] : [head];
  }
  if (!body) return [trim(prefix)];
  return wrapWidthWithFirstLine(body, width - pw, width - pad.length).map((l, i) =>
    trim(i === 0 ? prefix + l : pad + l),
  );
}

function wrapExact(prefix: string, text: string, width: number): string[] {
  const pw = displayWidth(prefix);
  return wrapWidthLossless(text, Math.max(1, width - pw)).map((l, i) => (i === 0 ? prefix : " ".repeat(pw)) + l);
}

const fit = (line: string, width: number, opts: RenderOptions): string => truncateWidth(line, width, opts.utf8);
const cell = (text: string, width: number, opts: RenderOptions): string =>
  padEndWidth(truncateWidth(text, width, opts.utf8), width);
const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;
export const header = (text: string, opts: RenderOptions): string =>
  bold(`${glyphs(opts).dino}rex-pack update${text ? glyphs(opts).sep + text : ""}`, opts.color);
const labelWidthFor = (ids: string[], width: number, opts: RenderOptions): number =>
  Math.min(width < 60 ? 10 : 14, Math.max(4, ...ids.map((id) => displayWidth(clean(id, opts)))));
const hanging = (prefix: string, body: string, width: number, opts: RenderOptions): string[] =>
  wrapHanging(prefix, body, width, displayWidth(prefix), opts.utf8);
const titleLines = (text: string, width: number, opts: RenderOptions): string[] =>
  wrapHanging(`${header("", opts)}${glyphs(opts).sep.trimEnd()} `, text, width, 2, opts.utf8);

function hostHeaderLines(
  host: { hostLabel: string; isLocal: boolean; status: LiveHostStatus; error: string | null },
  os: HostOs,
  width: number,
  opts: RenderOptions,
): string[] {
  const symbol = hostSymbol(host.isLocal, host.status, os, opts);
  const label = `${hostName(host.hostLabel, opts)}${host.isLocal && opts.utf8 ? " (local)" : ""}`;
  const state = clean(hostStateText(host.status, host.error === null ? null : clean(host.error, opts), opts), opts);
  const lines = wrapHanging(
    `${symbol} ${bold(label, opts.color)}${glyphs(opts).sep}`,
    state,
    width,
    displayWidth(symbol) + 1,
    opts.utf8,
  );
  return hostDown(host.status) ? lines.map((l, i) => (i === 0 ? l : red(l, opts.color))) : lines;
}

interface RunNotices {
  discoveryError?: string | null | undefined;
  warnings?: string[] | undefined;
  cleanupWarnings?: string[] | undefined;
}

function discoveryLines(run: RunNotices, width: number, opts: RenderOptions): string[] {
  if (!run.discoveryError) return [];
  const lines = hanging(`${glyphs(opts).fail} `, clean(`Fleet incomplete: ${run.discoveryError}`, opts), width, opts);
  return ["", ...lines.map((l) => red(l, opts.color))];
}

function noticeLines(run: RunNotices, width: number, opts: RenderOptions): string[] {
  const out: string[] = [];
  const section = (title: string, items: string[], color: boolean): void => {
    if (!items.length) return;
    out.push("", bold(title, opts.color));
    for (const item of items) {
      const lines = hanging(glyphs(opts).notice, clean(item, opts), width, opts);
      out.push(...(color ? lines.map((l) => red(l, opts.color)) : lines));
    }
  };
  section(
    "Warnings:",
    (run.warnings ?? []).filter((w) => !run.discoveryError || !w.startsWith("Could not list Rex hosts")),
    false,
  );
  section("Cleanup warnings (temporary Rex sessions may still be open):", run.cleanupWarnings ?? [], true);
  return out;
}

function planDetail(t: TargetPlan, opts: RenderOptions): string {
  if (t.status === "failed") return failText(t.reason, t.note);
  if (t.status !== "planned") return `skipped: ${skipText(t.reason, t.note)}`;
  const parts = [`${glyphs(opts).arrow} update via ${METHOD_TEXT[t.method]}`];
  if (t.needsRestartConfirm) parts.push("asks before restarting (active sessions)");
  if (t.note) parts.push(t.note);
  return parts.join("; ");
}

export function renderPlan(plan: UpdatePlan, opts: RenderOptions & { showCommands?: boolean }): string {
  const width = contentWidth(opts);
  const g = glyphs(opts);
  const targets = plan.hosts.flatMap((h) => h.targets);
  const count = (s: TargetStatus) => targets.filter((t) => t.status === s).length;
  const planned = count("planned");
  const head = `${plural(plan.hosts.length, "host")}${g.sep}${plural(planned, "update")} planned${plan.dryRun ? `${g.sep}dry run` : ""}`;
  const out = [...titleLines(head, width, opts), ...discoveryLines(plan, width, opts)];
  const labelWidth = labelWidthFor(
    targets.map((t) => t.targetId),
    width,
    opts,
  );
  const versionWidth = Math.min(
    width < 60 ? 10 : 18,
    Math.max(1, ...targets.map((t) => displayWidth(clean(t.currentVersion ?? "-", opts)))),
  );
  const gap = width < 60 ? " " : "  ";
  for (const host of plan.hosts) {
    out.push("", ...hostHeaderLines(host, hostOsFromPlan(host), width, opts));
    if (host.status !== "ok") continue;
    for (const t of host.targets) {
      const prefix = `  ${cell(clean(t.targetId, opts), labelWidth, opts)}${gap}${cell(clean(t.currentVersion ?? "-", opts), versionWidth, opts)}${gap}`;
      const lines = hanging(prefix, clean(planDetail(t, opts), opts), width, opts);
      out.push(...(t.status === "planned" ? lines : lines.map((l) => dim(l, opts.color))));
      if (opts.showCommands && t.displayCommand) {
        out.push(...wrapExact("    $ ", cleanExact(t.displayCommand, opts), width).map((l) => cyan(l, opts.color)));
      }
    }
  }
  out.push(...noticeLines(plan, width, opts), "");
  const counts = [`${plural(planned, "update")} planned`, `${count("skipped")} skipped`];
  if (count("failed")) counts.push(`${count("failed")} failed`);
  const bad = plan.hosts.filter((h) => h.status !== "ok").length;
  if (bad) counts.push(`${plural(bad, "host")} not checked`);
  out.push(...wrapHanging("", counts.join(g.sep), width, 0, opts.utf8));
  if (plan.dryRun) out.push(...wrapHanging("", "Dry run: nothing was changed.", width, 0, opts.utf8));
  return out.map((l) => fit(l, width, opts)).join("\n");
}

export type LiveTargetStatus = "pending" | "running" | TargetStatus;
export interface LiveTarget {
  targetId: string;
  label: string;
  status: LiveTargetStatus;
  method: InstallMethod;
  currentVersion: string | null;
  reason: SkipReason | null;
  note: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  result: TargetResult | null;
}
export interface LiveHost {
  key: string;
  label: string;
  isLocal: boolean;
  os: HostOs;
  status: LiveHostStatus;
  error: string | null;
  targets: LiveTarget[];
  done: boolean;
}
export interface LiveUpdateState {
  phase: "discovering" | "probing" | "ready" | "running" | "done";
  startedAt: number;
  now: number;
  tick: number;
  hosts: LiveHost[];
  warnings: string[];
}

export function createLiveState(now: number): LiveUpdateState {
  return { phase: "discovering", startedAt: now, now, tick: 0, hosts: [], warnings: [] };
}

function liveTarget(
  t: Pick<TargetPlan, "targetId" | "label" | "method" | "currentVersion" | "reason" | "note">,
  status: LiveTargetStatus,
): LiveTarget {
  const { targetId, label, method, currentVersion, reason, note } = t;
  return {
    targetId,
    label,
    status,
    method,
    currentVersion,
    reason,
    note,
    startedAt: null,
    finishedAt: null,
    result: null,
  };
}

function liveHostFromPlan(host: HostPlan): LiveHost {
  const targets = host.targets.map((t) => liveTarget(t, t.status === "planned" ? "pending" : t.status));
  const { hostLabel: label, isLocal, status, error } = host;
  return { key: hostKey(host), label, isLocal, os: hostOsFromPlan(host), status, error, targets, done: false };
}

export function liveStateFromPlan(plan: UpdatePlan, now: number): LiveUpdateState {
  return { ...createLiveState(now), phase: "ready", hosts: plan.hosts.map(liveHostFromPlan) };
}

const findHost = (state: LiveUpdateState, key: string, label: string): LiveHost | undefined =>
  state.hosts.find((h) => h.key === key) ?? state.hosts.find((h) => h.label === label);

function applyResult(target: LiveTarget, result: TargetResult, now: number): void {
  target.result = result;
  target.status = result.status;
  target.finishedAt = target.finishedAt ?? now;
}

function applyTargetDone(
  state: LiveUpdateState,
  event: Extract<UpdateEvent, { type: "target_done" }>,
  now: number,
): void {
  state.phase = "running";
  const host = findHost(state, event.hostId, event.hostLabel);
  if (!host) return;
  const r = event.result;
  let target = host.targets.find((t) => t.targetId === r.targetId);
  if (!target) {
    target = liveTarget({ ...r, currentVersion: r.beforeVersion, reason: null, note: null }, "pending");
    host.targets.push(target);
  }
  applyResult(target, r, now);
}

export function applyUpdateEvent(state: LiveUpdateState, event: UpdateEvent, now: number): void {
  state.now = now;
  if (event.type === "discovery_start") state.phase = "discovering";
  else if (event.type === "discovery_done") {
    state.phase = "probing";
    state.warnings = [...event.warnings];
    state.hosts = event.hosts.map((h) => ({
      ...{
        key: hostKey({ hostId: h.hostId, isLocal: h.isLocal, selector: h.selector, hostLabel: h.label }),
        label: h.label,
      },
      ...{ isLocal: h.isLocal, os: null, status: h.reachable && !h.conflictError ? "pending" : "unreachable" },
      ...{ error: h.reachable ? (h.conflictError ?? null) : h.unreachableReason, targets: [], done: false },
    }));
  } else if (event.type === "probe_start") {
    const host = findHost(state, event.hostId, event.hostLabel);
    if (host) host.status = "probing";
  } else if (event.type === "probe_done") {
    const next = liveHostFromPlan(event.host);
    const i = state.hosts.findIndex((h) => h.key === next.key || h.label === next.label);
    if (i >= 0) state.hosts[i] = next;
    else state.hosts.push(next);
  } else if (event.type === "plan_ready") {
    state.phase = "ready";
    state.hosts = event.plan.hosts.map(liveHostFromPlan);
  } else if (event.type === "target_start") {
    state.phase = "running";
    const target = findHost(state, event.hostId, event.hostLabel)?.targets.find((t) => t.targetId === event.targetId);
    if (target) Object.assign(target, { status: "running", startedAt: now });
  } else if (event.type === "target_done") applyTargetDone(state, event, now);
  else {
    const host = findHost(state, hostKey({ ...event.host, selector: null }), event.host.hostLabel);
    if (!host) return;
    host.done = true;
    host.error = event.host.error;
    for (const r of event.host.results) {
      const target = host.targets.find((t) => t.targetId === r.targetId);
      if (target && target.result === null) applyResult(target, r, now);
    }
    if (state.hosts.every((h) => h.done)) state.phase = "done";
  }
}

function liveSymbol(t: LiveTarget, state: LiveUpdateState, opts: RenderOptions): string {
  if (t.status === "pending") return glyphs(opts).pending;
  if (t.status !== "running") return statusSymbol(t.status, opts);
  const frames = opts.utf8 ? SPINNER_UTF8 : SPINNER_ASCII;
  const frame = frames[state.tick % frames.length]!;
  return opts.utf8 ? `${frame} ` : `[${frame}] `;
}

function liveDetail(t: LiveTarget, opts: RenderOptions): string {
  const g = glyphs(opts);
  if (t.result) return resultText(t.result, opts);
  const current = t.currentVersion ?? "?";
  if (t.status === "running") return `${current} ${g.arrow} ${g.ellipsis}`;
  if (t.status === "pending") return `${current}${g.sep.trimEnd()} waiting`;
  if (t.status === "skipped") return `skipped: ${skipText(t.reason, t.note)}`;
  return t.status === "failed" ? failText(t.reason, t.note) : current;
}

function liveRow(
  t: LiveTarget,
  state: LiveUpdateState,
  labelWidth: number,
  width: number,
  opts: RenderOptions,
): string {
  const left = `  ${liveSymbol(t, state, opts)} ${cell(clean(t.targetId, opts), labelWidth, opts)} ${clean(liveDetail(t, opts), opts)}`;
  const colored =
    t.status === "failed" ? red(left, opts.color) : t.status === "updated" ? green(left, opts.color) : left;
  const ms = t.result?.durationMs ?? (t.startedAt === null ? null : (t.finishedAt ?? state.now) - t.startedAt);
  const elapsed = ms === null ? "" : formatDuration(ms);
  const leftMax = width - displayWidth(elapsed) - 1;
  if (!elapsed || leftMax < 16) return fit(colored, width, opts);
  return `${padEndWidth(fit(colored, leftMax, opts), leftMax)} ${dim(elapsed, opts.color)}`;
}

export function renderLiveFrame(state: LiveUpdateState, opts: RenderOptions): string {
  const width = contentWidth(opts);
  const g = glyphs(opts);
  const all = state.hosts.flatMap((h) => h.targets);
  const hosts = plural(state.hosts.length, "host");
  const phases = { discovering: `finding hosts${g.ellipsis}`, probing: `checking ${hosts}${g.ellipsis}`, done: "done" };
  const out = [fit(header(phases[state.phase as keyof typeof phases] ?? `updating ${hosts}`, opts), width, opts)];
  const labelWidth = labelWidthFor(
    all.map((t) => t.targetId),
    width,
    opts,
  );
  for (const host of state.hosts) {
    const stateText = host.status === "ok" ? (host.done ? "done" : "") : hostStateText(host.status, host.error, opts);
    const label = `${hostName(host.label, opts)}${host.isLocal && opts.utf8 ? " (local)" : ""}`;
    const symbol = hostSymbol(host.isLocal, host.status, host.os, opts);
    out.push(
      fit(`${symbol} ${bold(label, opts.color)}${stateText ? g.sep + clean(stateText, opts) : ""}`, width, opts),
    );
    if (host.status === "ok") for (const t of host.targets) out.push(liveRow(t, state, labelWidth, width, opts));
  }
  if (all.length > 0) {
    const done = all.filter((t) => t.status !== "pending" && t.status !== "running").length;
    const text = ` ${done}/${all.length}${g.sep}${formatDuration(state.now - state.startedAt)}`;
    const bar = renderProgressBar(done, all.length, Math.max(4, Math.min(30, width - displayWidth(text))), opts.utf8);
    out.push(fit(cyan(bar, opts.color) + text, width, opts));
  }
  return out.join("\n");
}

export function renderSettledLine(hostLabel: string, r: TargetResult, opts: RenderOptions): string {
  const duration = r.durationMs === null ? "" : ` (${formatDuration(r.durationMs)})`;
  const body = clean(
    `${hostName(hostLabel, opts)} / ${clean(r.targetId, opts)}: ${resultText(r, opts)}${duration}`,
    opts,
  );
  return hanging(`${statusSymbol(r.status, opts)} `, body, contentWidth(opts), opts).join("\n");
}

function summaryRows(report: ExecutedUpdateReport, width: number, opts: RenderOptions): string[] {
  const out: string[] = [];
  const labelWidth = labelWidthFor(
    report.hosts.flatMap((h) => h.results.map((r) => r.targetId)),
    width,
    opts,
  );
  for (const host of report.hosts) {
    out.push("", ...hostHeaderLines(host, null, width, opts));
    if (hostDown(host.status)) continue;
    for (const r of host.results) {
      const prefix = `  ${statusSymbol(r.status, opts)} ${cell(clean(r.targetId, opts), labelWidth, opts)} `;
      const duration = r.durationMs === null ? "" : ` (${formatDuration(r.durationMs)})`;
      const lines = hanging(prefix, clean(resultText(r, opts) + duration, opts), width, opts);
      out.push(...(r.status === "failed" ? lines.map((l) => red(l, opts.color)) : lines));
    }
  }
  return out;
}

function failureLines(report: ExecutedUpdateReport, width: number, opts: RenderOptions): string[] {
  const failures = report.hosts.flatMap((host) => {
    if (!hostDown(host.status)) {
      return host.results
        .filter((r) => r.status === "failed")
        .map((r) => ({
          title: `${hostName(host.hostLabel, opts)} / ${clean(r.targetId, opts)}`,
          reason: r.note || reasonText(r.reason) || "unknown error",
          logPath: r.logPath,
        }));
    }
    const error = (host.error ?? host.status).replace(/\s*\(log: [^)]*\)\s*$/, "");
    const reason = host.status === "unreachable" ? `not reachable: ${error}` : `probe failed: ${error}`;
    return [
      { title: hostName(host.hostLabel, opts), reason, logPath: host.results.find((r) => r.logPath)?.logPath ?? null },
    ];
  });
  if (!failures.length) return [];
  const prefix = `  ${glyphs(opts).fail} `;
  const pad = " ".repeat(displayWidth(prefix));
  return ["", bold("Failures:", opts.color)].concat(
    failures.flatMap((f) => [
      ...hanging(prefix, clean(`${f.title}: ${f.reason}`, opts), width, opts).map((l) => red(l, opts.color)),
      ...(f.logPath ? wrapExact(`${pad}log: `, cleanExact(f.logPath, opts), width) : []),
    ]),
  );
}

function restartLines(report: ExecutedUpdateReport, width: number, opts: RenderOptions): string[] {
  const pending = report.hosts.flatMap((h) =>
    h.results.filter((r) => r.status === "restart_pending").map((r) => ({ h, r })),
  );
  if (!pending.length) return [];
  return ["", bold("Restart pending:", opts.color)].concat(
    pending.flatMap(({ h, r }) => {
      const [running, disk] = [r.beforeVersion ?? r.afterVersion ?? "?", r.diskVersion ?? r.afterVersion ?? "?"];
      const text =
        `${hostName(h.hostLabel, opts)}: Rex Server ${disk} is on disk but ${running} is still running. ` +
        `It takes effect the next time Rex Server restarts${r.note ? ` (${r.note})` : ""}.`;
      return hanging(`  ${glyphs(opts).restart} `, clean(text, opts), width, opts);
    }),
  );
}

export function renderSummary(report: ExecutedUpdateReport, opts: RenderOptions & { includeRows?: boolean }): string {
  const width = contentWidth(opts);
  const [started, finished] = [Date.parse(report.startedAt), Date.parse(report.finishedAt)];
  const took = Number.isFinite(started) && Number.isFinite(finished) ? ` in ${formatDuration(finished - started)}` : "";
  const status =
    report.exitCode === 130 || report.exitCode === 143 ? "interrupted" : report.dryRun ? "dry run" : "finished";
  const out = [...titleLines(`${status}${took}`, width, opts), ...discoveryLines(report, width, opts)];
  if (opts.includeRows !== false) out.push(...summaryRows(report, width, opts));
  const s = report.summary;
  const counts = [`${s.updated} updated`, `${s.alreadyLatest} already latest`, `${s.skipped} skipped`];
  if (s.restartPending) counts.push(`${s.restartPending} restart pending`);
  counts.push(`${s.failed} failed`);
  if (s.hostsReachable < s.hostsTotal)
    counts.push(`${s.hostsTotal - s.hostsReachable} of ${plural(s.hostsTotal, "host")} unreachable`);
  out.push("", ...wrapHanging("", counts.join(glyphs(opts).sep), width, 0, opts.utf8));
  const failures = failureLines(report, width, opts);
  out.push(...failures, ...restartLines(report, width, opts), ...noticeLines(report, width, opts));
  if (report.logDir && (failures.length || s.updated || s.restartPending)) {
    out.push("", ...wrapExact("Logs: ", cleanExact(report.logDir, opts), width));
  }
  return out.map((l) => fit(l, width, opts)).join("\n");
}
