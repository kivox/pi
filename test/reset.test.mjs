// Tests for lib/reset.mjs: the shared reset-time parser used by bin/seat and extensions/router.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { resetFrom, windowFrom, sourceFrom, scheduleReset } from "../lib/reset.mjs";

const NOW = Math.floor(Date.now() / 1000);

test("resetFrom parses 'frees up again in 5m30s'", () => {
  const t = resetFrom("rate limit: your allowance frees up again in 5m30s", NOW);
  assert.ok(t > NOW + 329 && t < NOW + 331, `expected ~330s, got ${t - NOW}`);
});

test("resetFrom parses 'retry in 500ms' as half a second", () => {
  const t = resetFrom("quota exceeded, retry in 500ms", NOW);
  assert.ok(t > NOW && t < NOW + 1, `expected ~0.5s, got ${t - NOW}`);
});

test("resetFrom stops the duration run at the first unit run", () => {
  const t = resetFrom("resets in 5h (150 HC limit)", NOW);
  assert.ok(t > NOW + 17999 && t < NOW + 18001, `expected ~5h, got ${t - NOW}`);
  const t2 = resetFrom("Your 5-hour limit is reached. Try again in 3h. 150 HC cap applies.", NOW);
  assert.ok(t2 > NOW + 10799 && t2 < NOW + 10801, `expected ~3h, got ${t2 - NOW}`);
  const t3 = resetFrom("resets in 5m30s and more text with 150 HC", NOW);
  assert.ok(t3 > NOW + 329 && t3 < NOW + 331, `expected ~330s, got ${t3 - NOW}`);
  const t4 = resetFrom("try again in 2 hours", NOW);
  assert.ok(t4 > NOW + 7199 && t4 < NOW + 7201, `expected ~2h, got ${t4 - NOW}`);
  const t5 = resetFrom("retry in 1 hour", NOW);
  assert.ok(t5 > NOW + 3599 && t5 < NOW + 3601, `expected ~1h, got ${t5 - NOW}`);
  const t6 = resetFrom("resets in 5 minutes", NOW);
  assert.ok(t6 > NOW + 299 && t6 < NOW + 301, `expected ~5m, got ${t6 - NOW}`);
  const t7 = resetFrom("429 insufficient quota, resets in 5h 150 HC limit", NOW);
  assert.ok(t7 > NOW + 17999 && t7 < NOW + 18001, `expected ~5h, not 5h+150h, got ${t7 - NOW}`);
  const t8 = resetFrom("resets in 1h, 150 HC remaining", NOW);
  assert.ok(t8 > NOW + 3599 && t8 < NOW + 3601, `expected ~1h, got ${t8 - NOW}`);
  const t9 = resetFrom("resets in 5h and 150 HC limit", NOW);
  assert.ok(t9 > NOW + 17999 && t9 < NOW + 18001, `expected ~5h, got ${t9 - NOW}`);
});

test("resetFrom parses compound (space-separated) durations", () => {
  const t = resetFrom("quota exceeded, resets in 2 hours 30 minutes", NOW);
  assert.ok(t > NOW + 8999 && t < NOW + 9001, `expected 2h30m, got ${t - NOW}`);
  const t2 = resetFrom("try again in 1 hour and 30 minutes", NOW);
  assert.ok(t2 > NOW + 5399 && t2 < NOW + 5401, `expected 1h30m, got ${t2 - NOW}`);
  const t3 = resetFrom("resets in 1 hour 5 minutes", NOW);
  assert.ok(t3 > NOW + 3899 && t3 < NOW + 3901, `expected 1h5m, got ${t3 - NOW}`);
  const t4 = resetFrom("retry in 1 hour, 30 minutes", NOW);
  assert.ok(t4 > NOW + 5399 && t4 < NOW + 5401, `expected 1h30m, got ${t4 - NOW}`);
});

test("resetFrom keeps the timezone offset of a reset timestamp", () => {
  const ts = "2026-12-30T12:00:00+02:00";
  const t = resetFrom("resets at " + ts, NOW);
  assert.ok(Math.abs(t - Date.parse(ts) / 1000) < 1, `expected ${Date.parse(ts) / 1000}, got ${t}`);
});

test("resetFrom parses a reset timestamp", () => {
  const ts = new Date((NOW + 3600) * 1000).toISOString();
  const t = resetFrom("resets at " + ts, NOW);
  assert.ok(t > NOW, `expected future ts, got ${t}`);
});

test("resetFrom does not eat a trailing period from a reset timestamp", () => {
  const t = resetFrom("resets at 2026-12-28T07:00:00. then it is fine", NOW);
  assert.equal(t, Math.floor(Date.parse("2026-12-28T07:00:00") / 1000));
});

test("resetFrom parses long-form month units", () => {
  const t = resetFrom("resets in 1 month", NOW);
  assert.ok(t > NOW + 2591999 && t < NOW + 2592001, `expected ~1 month, got ${t - NOW}`);
  const t2 = resetFrom("resets in 2 months", NOW);
  assert.ok(t2 > NOW + 2 * 2592000 - 1 && t2 < NOW + 2 * 2592000 + 1, `expected ~2 months, got ${t2 - NOW}`);
  const t3 = resetFrom("monthly quota resets in 5 hours", NOW);
  assert.ok(t3 > NOW + 17999 && t3 < NOW + 18001, `expected ~5h, got ${t3 - NOW}`);
});

test("resetFrom parses abbreviated hr/min/sec unit forms", () => {
  assert.equal(resetFrom("Try again in 5hrs", NOW) - NOW, 18000);
  assert.equal(resetFrom("Please retry in 20mins", NOW) - NOW, 1200);
  assert.equal(resetFrom("retry in 30secs", NOW) - NOW, 30);
  assert.equal(resetFrom("resets in 5 h", NOW) - NOW, 18000);
  assert.equal(resetFrom("resets in 1h30min", NOW) - NOW, 5400);
  assert.equal(resetFrom("resets in 2h15mins", NOW) - NOW, 8100);
  // Anchor picks the duration after "in", not an earlier stray number.
  assert.equal(resetFrom("retry after 5m in 2h", NOW) - NOW, 7200);
});

test("resetFrom returns 0 when unknown", () => {
  assert.equal(resetFrom("quota exceeded with no hint", NOW), 0);
});

test("resetFrom parses 'retryAfterMs: 500' as half a second", () => {
  const t = resetFrom('quota exceeded, retryAfterMs: 500', NOW);
  assert.ok(t > NOW && t < NOW + 1, `expected ~0.5s, got ${t - NOW}`);
});

test("windowFrom labels windows", () => {
  assert.equal(windowFrom("150 HC limit, 5h window"), "5h");
  assert.equal(windowFrom("250 HC weekly limit"), "weekly");
  assert.equal(windowFrom("weekly quota resets in 5h"), "weekly");
  assert.equal(windowFrom("monthly cap"), "monthly");
  assert.equal(windowFrom("prepaid plan"), "prepaid");
  assert.equal(windowFrom("some other limit"), "unknown");
});

test("sourceFrom labels provider-sourced reset hints", () => {
  assert.equal(sourceFrom("frees up again in 5m30s"), "provider");
  assert.equal(sourceFrom("resets at 2026-01-01T00:00:00Z"), "provider");
  assert.equal(sourceFrom("no hint here"), "unknown");
});

test("scheduleReset returns the next Sunday 00:00Z for hyper", () => {
  const now = Math.floor(Date.now() / 1000);
  const u = scheduleReset("hyper", now);
  const d = new Date(u * 1000);
  assert.equal(d.getUTCDay(), 0);
  assert.equal(d.getUTCHours(), 0);
  assert.ok(u > now);
});

test("scheduleReset is past the next Sunday 00:00Z when called at that instant", () => {
  const u = scheduleReset("hyper", 0);
  const d = new Date(u * 1000);
  assert.equal(d.getUTCDay(), 0);
  assert.equal(d.getUTCHours(), 0);
  // now exactly at a Sunday 00:00Z reset: the next reset is the following Sunday
  const atReset = u;
  const u2 = scheduleReset("hyper", atReset);
  const d2 = new Date(u2 * 1000);
  assert.equal(d2.getUTCDay(), 0);
  assert.equal(d2.getUTCHours(), 0);
  assert.ok(u2 > atReset);
  // 3 days after that Sunday: still the next Sunday, not 3 days later
  const u3 = scheduleReset("hyper", atReset + 3 * 86400);
  const d3 = new Date(u3 * 1000);
  assert.ok(u3 > atReset + 3 * 86400);
  assert.ok(u3 - atReset <= 7 * 86400);
});

test("scheduleReset returns 0 for unknown provider", () => {
  assert.equal(scheduleReset("nope", Math.floor(Date.now() / 1000)), 0);
});
