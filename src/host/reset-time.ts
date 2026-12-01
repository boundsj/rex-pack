// Parses the reset time out of provider usage-limit text. Returns null rather than guessing.

export const OVERDUE_RESET_CAP_MS = 24 * 60 * 60 * 1_000;

// Added whenever the parsed text drops seconds, so we never wake a few seconds early.
const SECONDS_MARGIN_MS = 60_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const ISO_ZONED = /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})(?![\w:])/i;
const ISO_LOCAL = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

const UNIT_MS: Record<string, number> = { d: DAY_MS, h: 60 * MINUTE_MS, m: MINUTE_MS, s: 1_000 };
const UNIT = String.raw`(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const DURATION_PART = String.raw`\d+\s*${UNIT}`;
const DURATION_RUN = String.raw`${DURATION_PART}(?:\s*(?:,|and)?\s*${DURATION_PART})*`;
// A duration only counts at the start of the text or after a word that introduces one, so
// phrases like "your 5 hour limit" are not read as "resets in 5 hours".
const RELATIVE = new RegExp(String.raw`\b(?:in|after|within|resets?|retry|wait)\s+(${DURATION_RUN})`, "i");
const BARE_RELATIVE = new RegExp(String.raw`^\s*(${DURATION_RUN})\s*[.!]?\s*$`, "i");
const DURATION_TOKEN = new RegExp(String.raw`(\d+)\s*(${UNIT})`, "gi");

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
const DATE_PREFIX = String.raw`(?:${MONTH}\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s*,\s*|\s+at\s+|\s+))?`;
const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?`;
const ZONE_SUFFIX = String.raw`(?:\s*\(?\s*(UTC|GMT|Z|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|[A-Z]{2,5}|[+-]\d{2}:?\d{2})(?:\s*([+-]\d{1,2})(?::?(\d{2}))?)?\s*\)?)?`;
const WALL_CLOCK = new RegExp(String.raw`(?<![\d:.])${DATE_PREFIX}${CLOCK}(?![\d:])${ZONE_SUFFIX}`, "gi");

// Day words a time without a month and day may name. Full weekday names in any case; the short
// forms only capitalized, so prose such as "sat" or "sun" is never read as a day.
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAY_WORD = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b|\b(Sun|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat)\b\.?/gi;
const RELATIVE_DAY = /\b(today|tonight|tomorrow)\b/gi;
// Date wording the parser cannot resolve. Text with any of it is not guessed at.
const UNSUPPORTED_DATE = /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d{1,2}(?:st|nd|rd|th)\b|\bnext\s+(?:week|month|year)\b|\b(?:day\s+after\s+tomorrow|yesterday)\b/i;

type DayHint = { kind: "none" } | { kind: "weekday"; day: number } | { kind: "offset"; days: number } | { kind: "unsupported" };

/** The day a time without a month and day names: a weekday, today, tomorrow, or none. */
function dayHint(text: string): DayHint {
  const days = new Set<number>();
  for (const match of text.matchAll(WEEKDAY_WORD)) {
    if (match[2] !== undefined && match[2][0] !== match[2][0]!.toUpperCase()) continue;
    const word = (match[1] ?? match[2]!).toLowerCase();
    days.add(WEEKDAYS.findIndex((name) => name.startsWith(word.slice(0, 3))));
  }
  const offsets = new Set<number>();
  for (const match of text.matchAll(RELATIVE_DAY)) offsets.add(match[1]!.toLowerCase() === "tomorrow" ? 1 : 0);
  if (days.size + offsets.size > 1) return { kind: "unsupported" };
  if (days.size === 1) return { kind: "weekday", day: [...days][0]! };
  if (offsets.size === 1) return { kind: "offset", days: [...offsets][0]! };
  return { kind: "none" };
}

// US generic zones follow daylight saving time, so they map to IANA names.
const GENERIC_ZONES: Record<string, string> = {
  ET: "America/New_York", CT: "America/Chicago", MT: "America/Denver", PT: "America/Los_Angeles",
};

// Fixed-offset abbreviations we accept. Any other abbreviation makes the text unparseable.
const ABBREVIATIONS: Record<string, number> = {
  UTC: 0, GMT: 0, Z: 0,
  EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420,
};

type Zone = { kind: "offset"; minutes: number } | { kind: "iana"; name: string };

/** Reads a reset time from provider text. Returns a normalized ISO string, or null when unsure. */
export function parseResetTime(text: string, nowMs: number = Date.now(), timeZone?: string): string | null {
  if (!Number.isFinite(nowMs)) return null;
  return parseIso(text) ?? parseRelative(text, nowMs) ?? parseWallClock(text, nowMs, timeZone);
}

export type ResetWindowResult =
  | { ok: true; resetAtMs: number; delayMs: number }
  | { ok: false; reason: "invalid" | "overdue" };

/** Accepts any future reset and any reset at most 24 hours overdue. */
export function validateResetWindow(resetAtIso: string, nowMs: number = Date.now()): ResetWindowResult {
  const match = ISO_ZONED.exec(resetAtIso.trim());
  if (!match || match.index !== 0 || match[0].length !== resetAtIso.trim().length) return { ok: false, reason: "invalid" };
  const resetAtMs = Date.parse(resetAtIso.trim());
  if (!Number.isFinite(resetAtMs) || !Number.isFinite(nowMs)) return { ok: false, reason: "invalid" };
  if (nowMs - resetAtMs > OVERDUE_RESET_CAP_MS) return { ok: false, reason: "overdue" };
  return { ok: true, resetAtMs, delayMs: Math.max(0, resetAtMs - nowMs) };
}

function parseIso(text: string): string | null {
  const match = ISO_ZONED.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, zone] = match;
  const parts = [y, mo, d, h, mi].map(Number) as [number, number, number, number, number];
  if (!validDate(parts[0], parts[1], parts[2]) || parts[3] > 23 || parts[4] > 59 || Number(s ?? 0) > 59) return null;
  const offset = parseOffset(zone!);
  if (offset === null) return null;
  const ms = Date.parse(match[0].replace(" ", "T").replace(/\s+/g, ""));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + (s === undefined ? SECONDS_MARGIN_MS : 0)).toISOString();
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
    const perUnit = UNIT_MS[unit];
    if (perUnit === undefined) return null;
    deltaMs += Number(token[1]) * perUnit;
    if (unit === "s") hasSeconds = true;
  }
  if (!hasSeconds) deltaMs += SECONDS_MARGIN_MS;
  const ms = nowMs + deltaMs;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function parseWallClock(text: string, nowMs: number, timeZone?: string): string | null {
  if (ISO_LOCAL.test(text)) return null;
  for (const match of text.matchAll(WALL_CLOCK)) {
    const [, monthName, dayText, yearText, hourText, minuteText, secondText, meridiem, zoneText, extraHours, extraMinutes] = match;
    // A bare number is not a time. Require minutes or AM/PM.
    if (minuteText === undefined && meridiem === undefined) continue;
    let hour = Number(hourText);
    const minute = Number(minuteText ?? 0);
    const second = Number(secondText ?? 0);
    if (minute > 59 || second > 59) return null;
    if (meridiem !== undefined) {
      if (hour < 1 || hour > 12) return null;
      const pm = meridiem.toLowerCase().startsWith("p");
      hour = (hour % 12) + (pm ? 12 : 0);
    } else if (hour > 23) {
      return null;
    }

    const zone = resolveZone(zoneText, extraHours, extraMinutes, timeZone);
    if (zone === null) return null;
    const margin = secondText === undefined ? SECONDS_MARGIN_MS : 0;
    const clock = { hour, minute, second };

    if (monthName !== undefined) {
      const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
      const day = Number(dayText);
      if (month < 1) return null;
      const years = yearText !== undefined ? [Number(yearText)] : candidateYears(nowMs, zone);
      let best: number | null = null;
      for (const year of years) {
        if (!validDate(year, month, day)) continue;
        const ms = zonedToEpoch({ year, month, day }, clock, zone) + margin;
        if (best === null || Math.abs(ms - nowMs) < Math.abs(best - nowMs)) best = ms;
      }
      return best === null ? null : new Date(best).toISOString();
    }

    // A time without a month and day: a named day is resolved in the reset's zone, never dropped,
    // and date wording this parser can't read makes the whole text unreadable.
    if (UNSUPPORTED_DATE.test(text)) return null;
    const hint = dayHint(text);
    if (hint.kind === "unsupported") return null;
    const today = zonedDate(nowMs, zone);
    if (hint.kind === "offset") return new Date(zonedToEpoch(addDays(today, hint.days), clock, zone) + margin).toISOString();
    if (hint.kind === "weekday") {
      // The next such weekday whose time is still ahead: today only if the time has not passed.
      const ahead = (hint.day - weekday(today) + 7) % 7;
      let ms = zonedToEpoch(addDays(today, ahead), clock, zone) + margin;
      if (ms < nowMs) ms = zonedToEpoch(addDays(today, ahead + 7), clock, zone) + margin;
      return new Date(ms).toISOString();
    }
    // A time without a date means its next occurrence.
    let ms = zonedToEpoch(today, clock, zone) + margin;
    if (ms < nowMs) ms = zonedToEpoch(addDays(today, 1), clock, zone) + margin;
    return new Date(ms).toISOString();
  }
  return null;
}

function resolveZone(zoneText: string | undefined, extraHours: string | undefined, extraMinutes: string | undefined, fallback: string | undefined): Zone | null {
  // A lowercase word after the time ("today", "tomorrow") is prose, not a zone.
  if (zoneText !== undefined && /^[A-Za-z]+$/.test(zoneText) && zoneText !== zoneText.toUpperCase() && !(zoneText.toUpperCase() in ABBREVIATIONS)) {
    zoneText = undefined;
    extraHours = undefined;
    extraMinutes = undefined;
  }
  if (zoneText === undefined) {
    const name = fallback ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return validIana(name) ? { kind: "iana", name } : null;
  }
  const upper = zoneText.toUpperCase();
  if (upper in ABBREVIATIONS) {
    let minutes = ABBREVIATIONS[upper]!;
    if (extraHours !== undefined) {
      if (upper !== "UTC" && upper !== "GMT") return null;
      const sign = extraHours.startsWith("-") ? -1 : 1;
      minutes += sign * (Math.abs(Number(extraHours)) * 60 + Number(extraMinutes ?? 0));
    }
    return { kind: "offset", minutes };
  }
  if (extraHours !== undefined) return null;
  const generic = GENERIC_ZONES[upper];
  if (generic !== undefined) return { kind: "iana", name: generic };
  if (/^[+-]/.test(zoneText)) {
    const minutes = parseOffset(zoneText);
    return minutes === null ? null : { kind: "offset", minutes };
  }
  if (zoneText.includes("/")) return validIana(zoneText) ? { kind: "iana", name: zoneText } : null;
  // An abbreviation we do not know, such as BST or IST, is ambiguous.
  return null;
}

function parseOffset(zone: string): number | null {
  if (zone.toUpperCase() === "Z") return 0;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function validIana(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

type CalendarDate = { year: number; month: number; day: number };
type Clock = { hour: number; minute: number; second: number };

function addDays(date: CalendarDate, days: number): CalendarDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function weekday(date: CalendarDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function candidateYears(nowMs: number, zone: Zone): number[] {
  const { year } = zonedDate(nowMs, zone);
  return [year - 1, year, year + 1];
}

/** Minutes east of UTC for `zone` at instant `ms`. */
function offsetAt(ms: number, zone: Zone): number {
  if (zone.kind === "offset") return zone.minutes;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone.name, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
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
  let ms = local - offsetAt(local, zone) * MINUTE_MS;
  const corrected = local - offsetAt(ms, zone) * MINUTE_MS;
  if (corrected !== ms) ms = corrected;
  return ms;
}
