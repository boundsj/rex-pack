import { ISO_ZONED } from "../protocol/common.ts";

export { OVERDUE_RESET_CAP_MS, type ResetWindowResult, validateResetWindow } from "../protocol/common.ts";

// Added whenever the parsed text drops seconds, so we never wake a few seconds early.
const SECONDS_MARGIN_MS = 60_000;
const MINUTE_MS = 60_000;
const UNIT_MS: Record<string, number> = { d: 1440 * MINUTE_MS, h: 60 * MINUTE_MS, m: MINUTE_MS, s: 1_000 };
const ISO_LOCAL = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const UNIT = `(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const DURATION_RUN = String.raw`\d+\s*${UNIT}(?:\s*(?:,|and)?\s*\d+\s*${UNIT})*`;
// A duration counts only at the start of the text or after a word that introduces one.
const RELATIVE = new RegExp(String.raw`\b(?:in|after|within|resets?|retry|wait)\s+(${DURATION_RUN})`, "i");
const BARE_RELATIVE = new RegExp(String.raw`^\s*(${DURATION_RUN})\s*[.!]?\s*$`, "i");
const DURATION_TOKEN = new RegExp(String.raw`(\d+)\s*(${UNIT})`, "gi");
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
const DATE_PREFIX = String.raw`(?:${MONTH}\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s*,\s*|\s+at\s+|\s+))?`;
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?`;
const ZONE = String.raw`(UTC|GMT|Z|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|[A-Z]{2,5}|[+-]\d{2}:?\d{2})`;
const ZONE_SUFFIX = String.raw`(?:\s*\(?\s*${ZONE}(?:\s*([+-]\d{1,2})(?::?(\d{2}))?)?\s*\)?)?`;
const WALL_CLOCK = new RegExp(String.raw`(?<![\d:.])${DATE_PREFIX}${CLOCK}(?![\d:])${ZONE_SUFFIX}`, "gi");
const WEEKDAYS = "sunday monday tuesday wednesday thursday friday saturday".split(" ");
// Short weekday forms count only capitalized, so prose such as "sat" or "sun" is never a day.
const WEEKDAY_WORD =
  /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b|\b(Sun|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat)\b\.?/gi;
const RELATIVE_DAY = /\b(today|tonight|tomorrow)\b/gi;
const UNSUPPORTED_DATE =
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d{1,2}(?:st|nd|rd|th)\b|\bnext\s+(?:week|month|year)\b|\b(?:day\s+after\s+tomorrow|yesterday)\b/i;
// US generic zones follow daylight saving time. Unknown abbreviations (BST, IST) are ambiguous.
const GENERIC_ZONES: Record<string, string> = { ET: "New_York", CT: "Chicago", MT: "Denver", PT: "Los_Angeles" };
const ABBREVIATIONS: Record<string, number> = { UTC: 0, GMT: 0, Z: 0, EST: -300, EDT: -240, CST: -360, CDT: -300 };
Object.assign(ABBREVIATIONS, { MST: -420, MDT: -360, PST: -480, PDT: -420 });

type DayHint = { kind: "none" | "unsupported" } | { kind: "weekday" | "offset"; days: number };
type Zone = { kind: "offset"; minutes: number } | { kind: "iana"; name: string };
type CalendarDate = { year: number; month: number; day: number };
type Clock = { hour: number; minute: number; second: number };

/** Reads a reset time from provider text. Returns a normalized ISO string, or null when unsure. */
export function parseResetTime(text: string, nowMs: number = Date.now(), timeZone?: string): string | null {
  if (!Number.isFinite(nowMs)) return null;
  return parseIso(text) ?? parseRelative(text, nowMs) ?? parseWallClock(text, nowMs, timeZone);
}

function dayHint(text: string): DayHint {
  const days = new Set<number>();
  for (const match of text.matchAll(WEEKDAY_WORD)) {
    if (match[2] !== undefined && match[2][0] !== match[2][0]!.toUpperCase()) continue;
    const word = (match[1] ?? match[2]!).toLowerCase();
    days.add(WEEKDAYS.findIndex((name) => name.startsWith(word.slice(0, 3))));
  }
  const offsets = new Set([...text.matchAll(RELATIVE_DAY)].map((m) => (m[1]!.toLowerCase() === "tomorrow" ? 1 : 0)));
  if (days.size + offsets.size > 1) return { kind: "unsupported" };
  if (days.size === 1) return { kind: "weekday", days: [...days][0]! };
  return offsets.size === 1 ? { kind: "offset", days: [...offsets][0]! } : { kind: "none" };
}

function parseIso(text: string): string | null {
  const match = ISO_ZONED.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, zone] = match;
  const [year, month, day, hour, minute] = [y, mo, d, h, mi].map(Number) as [number, number, number, number, number];
  if (!validDate(year, month, day) || hour > 23 || minute > 59 || Number(s ?? 0) > 59) return null;
  if (parseOffset(zone!) === null) return null;
  const ms = Date.parse(match[0].replace(" ", "T").replace(/\s+/g, ""));
  return Number.isFinite(ms) ? new Date(ms + (s === undefined ? SECONDS_MARGIN_MS : 0)).toISOString() : null;
}

function parseRelative(text: string, nowMs: number): string | null {
  // A local timestamp without a zone is ambiguous; never read its digits as a duration.
  if (ISO_LOCAL.test(text) && !ISO_ZONED.test(text)) return null;
  const match = RELATIVE.exec(text) ?? BARE_RELATIVE.exec(text);
  if (!match) return null;
  let deltaMs = 0;
  let hasSeconds = false;
  for (const token of match[1]!.matchAll(DURATION_TOKEN)) {
    const unit = token[2]!.toLowerCase()[0]!;
    deltaMs += Number(token[1]) * UNIT_MS[unit]!;
    hasSeconds ||= unit === "s";
  }
  const ms = nowMs + deltaMs + (hasSeconds ? 0 : SECONDS_MARGIN_MS);
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function parseWallClock(text: string, nowMs: number, timeZone?: string): string | null {
  if (ISO_LOCAL.test(text)) return null;
  for (const match of text.matchAll(WALL_CLOCK)) {
    const [, monthName, dayText, yearText, hourText, minText, secText, meridiem, zoneText, extraH, extraM] = match;
    // A bare number is not a time. Require minutes or AM/PM.
    if (minText === undefined && meridiem === undefined) continue;
    let hour = Number(hourText);
    const clock = { hour, minute: Number(minText ?? 0), second: Number(secText ?? 0) };
    if (clock.minute > 59 || clock.second > 59) return null;
    if (meridiem !== undefined) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (meridiem.toLowerCase().startsWith("p") ? 12 : 0);
    } else if (hour > 23) return null;
    clock.hour = hour;
    const zone = resolveZone(zoneText, extraH, extraM, timeZone);
    if (zone === null) return null;
    const at = (date: CalendarDate) =>
      zonedToEpoch(date, clock, zone) + (secText === undefined ? SECONDS_MARGIN_MS : 0);
    if (monthName !== undefined) {
      const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
      const day = Number(dayText);
      if (month < 1) return null;
      const thisYear = zonedDate(nowMs, zone).year;
      const years = yearText !== undefined ? [Number(yearText)] : [thisYear - 1, thisYear, thisYear + 1];
      const options = years.filter((year) => validDate(year, month, day)).map((year) => at({ year, month, day }));
      const best = options.sort((a, b) => Math.abs(a - nowMs) - Math.abs(b - nowMs))[0];
      return best === undefined ? null : new Date(best).toISOString();
    }
    // A named day resolves in the reset's zone; date wording the parser can't read voids the text.
    const hint = UNSUPPORTED_DATE.test(text) ? { kind: "unsupported" as const } : dayHint(text);
    if (hint.kind === "unsupported") return null;
    const today = zonedDate(nowMs, zone);
    if (hint.kind === "offset") return new Date(at(addDays(today, hint.days))).toISOString();
    const ahead = hint.kind === "weekday" ? (hint.days - weekday(today) + 7) % 7 : 0;
    let ms = at(addDays(today, ahead));
    if (ms < nowMs) ms = at(addDays(today, ahead + (hint.kind === "weekday" ? 7 : 1)));
    return new Date(ms).toISOString();
  }
  return null;
}

function resolveZone(text?: string, extraH?: string, extraM?: string, fallback?: string): Zone | null {
  // A lowercase word after the time ("today", "tomorrow") is prose, not a zone.
  if (text && /^[A-Za-z]+$/.test(text) && text !== text.toUpperCase() && !(text.toUpperCase() in ABBREVIATIONS)) {
    [text, extraH, extraM] = [undefined, undefined, undefined];
  }
  if (text === undefined) {
    const name = fallback ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return validIana(name) ? { kind: "iana", name } : null;
  }
  const upper = text.toUpperCase();
  if (upper in ABBREVIATIONS) {
    if (extraH !== undefined && upper !== "UTC" && upper !== "GMT") return null;
    const extra = extraH
      ? (extraH.startsWith("-") ? -1 : 1) * (Math.abs(Number(extraH)) * 60 + Number(extraM ?? 0))
      : 0;
    return { kind: "offset", minutes: ABBREVIATIONS[upper]! + extra };
  }
  if (extraH !== undefined) return null;
  if (GENERIC_ZONES[upper] !== undefined) return { kind: "iana", name: `America/${GENERIC_ZONES[upper]}` };
  const minutes = /^[+-]/.test(text) ? parseOffset(text) : undefined;
  if (minutes !== undefined) return minutes === null ? null : { kind: "offset", minutes };
  return text.includes("/") && validIana(text) ? { kind: "iana", name: text } : null;
}

function parseOffset(zone: string): number | null {
  if (zone.toUpperCase() === "Z") return 0;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  const [hours, minutes] = [Number(match?.[2]), Number(match?.[3])];
  if (!match || hours > 14 || minutes > 59) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function validIana(name: string): boolean {
  try {
    return !!new Intl.DateTimeFormat("en-US", { timeZone: name });
  } catch {
    return false;
  }
}

function validDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addDays(date: CalendarDate, days: number): CalendarDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

const weekday = (date: CalendarDate) => new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();

/** Minutes east of UTC for `zone` at instant `ms`. */
function offsetAt(ms: number, zone: Zone): number {
  if (zone.kind === "offset") return zone.minutes;
  const [n, d] = ["numeric", "2-digit"] as const;
  const fields = { year: n, month: d, day: d, hour: d, minute: d, second: d, hourCycle: "h23" } as const;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone.name, ...fields }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(ms / 1_000) * 1_000) / MINUTE_MS);
}

function zonedDate(ms: number, zone: Zone): CalendarDate {
  const d = new Date(ms + offsetAt(ms, zone) * MINUTE_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function zonedToEpoch(date: CalendarDate, clock: Clock, zone: Zone): number {
  const local = Date.UTC(date.year, date.month - 1, date.day, clock.hour, clock.minute, clock.second);
  return local - offsetAt(local - offsetAt(local, zone) * MINUTE_MS, zone) * MINUTE_MS;
}
