import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { longmsg, longFile } from "../lib/longmsg.mjs";
test("longmsg: short text passes through unchanged", () => {
  const out = longmsg("hello world", 100);
  assert.equal(out, "hello world");
});

test("longmsg: empty text becomes placeholder", () => {
  const out = longmsg("", 100);
  assert.equal(out, "(no text)");
});

test("longmsg: exact limit fits", () => {
  const t = "a".repeat(50);
  assert.equal(longmsg(t, 50), t);
});

test("longmsg: over limit returns head + full", () => {
  const t = "line one\nline two\nline three\n".repeat(50);
  const out = longmsg(t, 200);
  assert.ok(typeof out === "object", "expected object { head, full }");
  assert.ok(out.head.length <= 200, `head is ${out.head.length} chars`);
  assert.ok(out.full.length > 200, "full is longer than limit");
  assert.ok(out.head.endsWith("…"), "head ends with ellipsis");
  assert.ok(out.full.endsWith(t.trimEnd().slice(-1)), "full ends with original text");
  assert.ok(out.head !== out.full, "head differs from full");
});

test("longmsg: cut never splits a multi-byte UTF-8 character", () => {
  const emoji = "🚀";
  const t = "x".repeat(100) + emoji + "y".repeat(100);
  const out = longmsg(t, 105);
  assert.ok(typeof out === "object");
  // The emoji must not be split: either fully in head or fully not in head
  const headHasPartial = out.head.includes("\ud83d") && !out.head.includes(emoji);
  assert.ok(!headHasPartial, "emoji is not split in head");
});

test("longmsg: redaction happens before cut", () => {
  // A secret that would be split across the cut must be redacted first.
  const t = "password=sk-ant-abcdef-1234567890\n" + "x".repeat(500);
  const out = longmsg(t, 60);
  assert.ok(typeof out === "object");
  assert.ok(!out.head.includes("sk-ant-"), "secret not leaked in head");
  assert.ok(!out.head.includes("1234567890"), "secret tail not leaked in head");
  assert.ok(out.full.includes("[hidden]"), "full text is redacted");
});

test("longFile: writes full text to STATE/files and returns path", async () => {
  const path = longFile("full report content here", "test");
  assert.ok(path.startsWith(process.env.ORCH_STATE ?? `${os.homedir()}/.local/state/orchestra`));
  const content = fs.readFileSync(path, "utf8");
  assert.equal(content, "full report content here");
  fs.rmSync(path, { force: true });
});
