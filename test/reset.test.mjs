// Tests for lib/reset.mjs: the shared reset-time parser used by bin/seat and extensions/router.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { resetFrom, windowFrom, sourceFrom, scheduleReset } from "../lib/reset.mjs";

const NOW = Math.floor(Date.now() / 1000);

test("resetFrom parses 'frees up again in 5m30s'", () => {
  const t = resetFrom("rate limit: your allowance frees up again in 5m30s", NOW);
  assert.ok(t > NOW + 329 && t < NOW + 331, `expected ~330s, got ${t - NOW}`);
});

test("resetFrom parses a reset timestamp", () => {
  const ts = new Date((NOW + 3600) * 1000).toISOString();
  const t = resetFrom("resets at " + ts, NOW);
  assert.ok(t > NOW, `expected future ts, got ${t}`);
});

test("resetFrom returns 0 when unknown", () => {
  assert.equal(resetFrom("quota exceeded with no hint", NOW), 0);
});

test("windowFrom labels windows", () => {
  assert.equal(windowFrom("150 HC limit, 5h window"), "5h");
  assert.equal(windowFrom("250 HC weekly limit"), "weekly");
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

test("scheduleReset returns 0 for unknown provider", () => {
  assert.equal(scheduleReset("nope", Math.floor(Date.now() / 1000)), 0);
});
