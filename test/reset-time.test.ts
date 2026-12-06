import assert from "node:assert/strict";
import { test } from "node:test";
import { OVERDUE_RESET_CAP_MS, parseResetTime, validateResetWindow } from "../src/providers/reset-time.ts";

// 2026-12-01 12:00 PST, 15:00 EST.
const NOW = Date.parse("2026-12-01T20:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test("ISO timestamps with a zone are read exactly, and a minute is added when seconds are left out", () => {
  assert.equal(parseResetTime("Your limit resets at 2026-12-01T21:30:00Z.", NOW), "2026-12-01T21:30:00.000Z");
  assert.equal(parseResetTime("resets 2026-12-01T21:30:00.250Z", NOW), "2026-12-01T21:30:00.250Z");
  assert.equal(parseResetTime("2026-12-01T21:30:00-05:00", NOW), "2026-12-02T02:30:00.000Z");
  assert.equal(parseResetTime("2026-12-01 21:30:00+0130", NOW), "2026-12-01T20:00:00.000Z");
  // No seconds: never wake a few seconds early.
  assert.equal(parseResetTime("2026-12-01T21:30Z", NOW), "2026-12-01T21:31:00.000Z");
  // An impossible date or offset is not a time.
  assert.equal(parseResetTime("2026-02-30T10:00:00Z", NOW), null);
  assert.equal(parseResetTime("2026-12-01T25:00:00Z", NOW), null);
  assert.equal(parseResetTime("2026-12-01T10:00:00+15:00", NOW), null);
});

test("an ISO timestamp without a zone is ambiguous and never guessed", () => {
  assert.equal(parseResetTime("resets at 2026-12-01 21:30", NOW, "UTC"), null);
  assert.equal(parseResetTime("resets at 2026-12-01T21:30:00", NOW, "UTC"), null);
});

test("relative durations count from now, adding a minute only when seconds are left out", () => {
  assert.equal(parseResetTime("Usage limit reached; reset after 1h 2m", NOW), new Date(NOW + HOUR + 2 * MINUTE + MINUTE).toISOString());
  assert.equal(parseResetTime("Please try again in 30s.", NOW), new Date(NOW + 30_000).toISOString());
  assert.equal(parseResetTime("try again in 2 minutes and 5 seconds", NOW), new Date(NOW + 125_000).toISOString());
  assert.equal(parseResetTime("Retry in 1 day, 3 hours", NOW), new Date(NOW + 27 * HOUR + MINUTE).toISOString());
  assert.equal(parseResetTime("4 hours", NOW), new Date(NOW + 4 * HOUR + MINUTE).toISOString());
  // A number describing the limit itself is not a reset time.
  assert.equal(parseResetTime("You have used your 5 hour limit", NOW), null);
});

test("wall-clock times resolve to their next occurrence in the given zone, plus a minute without seconds", () => {
  // 3:37 PM in Los Angeles is later today.
  assert.equal(parseResetTime("Try again at 3:37 PM", NOW, "America/Los_Angeles"), "2026-12-01T23:38:00.000Z");
  // 3:37 PM UTC already passed today, so it is tomorrow.
  assert.equal(parseResetTime("Try again at 3:37 PM", NOW, "UTC"), "2026-12-02T15:38:00.000Z");
  assert.equal(parseResetTime("Your limit resets 11:02 PM", NOW, "UTC"), "2026-12-01T23:03:00.000Z");
  assert.equal(parseResetTime("Your limit resets 11:02 PM", NOW, "America/Los_Angeles"), "2026-12-02T07:03:00.000Z");
  // With seconds there is no extra minute.
  assert.equal(parseResetTime("resets 11:02:30 PM", NOW, "UTC"), "2026-12-01T23:02:30.000Z");
  // A zone in the text wins over the fallback zone.
  assert.equal(parseResetTime("resets 3:37 PM (America/New_York)", NOW, "UTC"), "2026-12-01T20:38:00.000Z");
  assert.equal(parseResetTime("resets 3:37 PM ET", NOW, "UTC"), "2026-12-01T20:38:00.000Z");
});

test("a dated wall-clock time with a zone is read as given", () => {
  assert.equal(parseResetTime("Weekly limit resets Dec 5, 3:00 PM UTC", NOW), "2026-12-05T15:01:00.000Z");
  assert.equal(parseResetTime("Weekly limit resets Dec 5, 3:00:15 PM UTC", NOW), "2026-12-05T15:00:15.000Z");
  assert.equal(parseResetTime("resets Dec 8, 9:00 AM PST", NOW), "2026-12-08T17:01:00.000Z");
  assert.equal(parseResetTime("resets Dec 5, 3:00 PM GMT+2", NOW), "2026-12-05T13:01:00.000Z");
});

test("a multi-day weekly reset is accepted with its full delay", () => {
  const resetAt = parseResetTime("Weekly limit resets Dec 8, 8:00:00 PM UTC", NOW);
  assert.equal(resetAt, "2026-12-08T20:00:00.000Z");
  assert.deepEqual(validateResetWindow(resetAt!, NOW), { ok: true, resetAtMs: NOW + 7 * 24 * HOUR, delayMs: 7 * 24 * HOUR });
});

test("unparseable text and unknown zone abbreviations give null, never a guess", () => {
  for (const text of ["", "usage limit reached", "try again later", "resets soon", "resets 3pm BST", "resets 3:37 PM IST",
    "resets 3:37 PM Mars/Olympus", "resets at 15", "resets 13:00 PM", "resets 10:75 AM"]) {
    assert.equal(parseResetTime(text, NOW, "UTC"), null, text);
  }
  assert.equal(parseResetTime("try again in 30s", Number.NaN), null);
  // An invalid fallback zone for a bare wall clock is not guessed either.
  assert.equal(parseResetTime("resets 3:37 PM", NOW, "Not/AZone"), null);
});

test("validateResetWindow: future resets are allowed, overdue up to 24 hours waits zero, more is overdue", () => {
  assert.deepEqual(validateResetWindow(new Date(NOW + 90_000).toISOString(), NOW), { ok: true, resetAtMs: NOW + 90_000, delayMs: 90_000 });
  assert.deepEqual(validateResetWindow(new Date(NOW - HOUR).toISOString(), NOW), { ok: true, resetAtMs: NOW - HOUR, delayMs: 0 });
  // Both sides of the 24-hour overdue cap.
  const almost = NOW - (23 * HOUR + 59 * MINUTE);
  assert.deepEqual(validateResetWindow(new Date(almost).toISOString(), NOW), { ok: true, resetAtMs: almost, delayMs: 0 });
  assert.deepEqual(validateResetWindow(new Date(NOW - OVERDUE_RESET_CAP_MS).toISOString(), NOW),
    { ok: true, resetAtMs: NOW - OVERDUE_RESET_CAP_MS, delayMs: 0 });
  assert.deepEqual(validateResetWindow(new Date(NOW - (24 * HOUR + MINUTE)).toISOString(), NOW), { ok: false, reason: "overdue" });
  // Only a zoned ISO timestamp is a valid reset.
  for (const text of ["garbage", "2026-12-01T21:30:00", "resets 2026-12-01T21:30:00Z", ""]) {
    assert.deepEqual(validateResetWindow(text, NOW), { ok: false, reason: "invalid" }, text);
  }
  assert.deepEqual(validateResetWindow(new Date(NOW).toISOString(), Number.NaN), { ok: false, reason: "invalid" });
});

test("P3-07: a named weekday or tomorrow resolves in the reset's zone, and unreadable date wording is null", () => {
  // Noon UTC on Tuesday, December 1.
  const tuesdayNoon = Date.parse("2026-12-01T12:00:00.000Z");
  assert.equal(parseResetTime("weekly limit resets on Friday at 3:37 PM UTC", tuesdayNoon), "2026-12-04T15:38:00.000Z");
  assert.equal(parseResetTime("resets Fri, 3:37 PM UTC", tuesdayNoon), "2026-12-04T15:38:00.000Z");
  assert.equal(parseResetTime("Monday 9:00 AM UTC", tuesdayNoon), "2026-12-07T09:01:00.000Z");
  assert.equal(parseResetTime("resets tomorrow at 3pm UTC", tuesdayNoon), "2026-12-02T15:01:00.000Z");
  // Today's weekday: later today if the time is ahead, else a week on.
  assert.equal(parseResetTime("resets Tuesday at 1:00 PM UTC", tuesdayNoon), "2026-12-01T13:01:00.000Z");
  assert.equal(parseResetTime("resets Tuesday at 11:00 AM UTC", tuesdayNoon), "2026-12-08T11:01:00.000Z");
  // The weekday is the day in the reset's zone: Friday 9 AM in Tokyo is Friday 00:00 UTC.
  assert.equal(parseResetTime("resets Friday 9:00 AM (Asia/Tokyo)", tuesdayNoon), "2026-12-04T00:01:00.000Z");
  // Date wording the parser can't read is never dropped to mean today.
  for (const text of [
    "resets 12/04 at 3pm UTC", "resets on the 5th at 3pm UTC", "resets next week at 3pm UTC",
    "resets Friday or Monday at 3pm UTC", "resets the day after tomorrow at 3pm UTC",
  ]) assert.equal(parseResetTime(text, tuesdayNoon), null, text);
  // Prose that only looks like a short day name is not a day.
  assert.equal(parseResetTime("the sun sets; resets at 3:37 PM UTC", tuesdayNoon), "2026-12-01T15:38:00.000Z");
});
