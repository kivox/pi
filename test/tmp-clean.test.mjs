// bin/tmp-clean removes leaked empty 32-hex tsserver dirs and stale unopened temp entries; keeps fresh, open, protected and non-empty ones.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const bin = join(root, "bin", "tmp-clean");

function age(path, hoursAgo) {
  const t = new Date(Date.now() - hoursAgo * 3600 * 1000);
  utimesSync(path, t, t);
}

test("tmp-clean prunes leaked 32-hex dirs and stale temp entries and keeps live ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-clean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "0123456789abcdef0123456789abcdef")); // old empty hex -> removed
  age(join(dir, "0123456789abcdef0123456789abcdef"), 2);
  mkdirSync(join(dir, "fedcba9876543210fedcba9876543210")); // fresh empty hex -> kept
  mkdirSync(join(dir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")); // old non-empty hex -> kept
  writeFileSync(join(dir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "data.txt"), "x");
  age(join(dir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), 48);
  mkdirSync(join(dir, "go-build123")); // old entry -> removed
  writeFileSync(join(dir, "go-build123", "big"), "x".repeat(1024));
  age(join(dir, "go-build123"), 48);
  writeFileSync(join(dir, "old.log"), "x".repeat(2048)); // old file -> removed
  age(join(dir, "old.log"), 48);
  writeFileSync(join(dir, "fresh.log"), "x"); // fresh -> kept
  mkdirSync(join(dir, "pi-subagents-uid-1000")); // protected even when old
  writeFileSync(join(dir, "pi-subagents-uid-1000", "run.json"), "{}");
  age(join(dir, "pi-subagents-uid-1000"), 48);
  mkdirSync(join(dir, "node-compile-cache"));
  age(join(dir, "node-compile-cache"), 48);
  mkdirSync(join(dir, "open-entry")); // old but open by this process -> kept
  const fd = openSync(join(dir, "open-entry", "held"), "w");
  t.after(() => closeSync(fd));
  age(join(dir, "open-entry", "held"), 48);
  age(join(dir, "open-entry"), 48);

  const args = [bin, "--dir", dir, "--age-hours", "24", "--hex-age-seconds", "3600"];
  const dry = execFileSync(process.execPath, [...args, "--dry-run"], { encoding: "utf8" });
  assert.match(dry, /1 empty 32-hex dirs removed, 2 stale entries removed, 0\.0 MB freed \[dry-run\]/);
  assert.ok(readdirSync(dir).includes("0123456789abcdef0123456789abcdef"), "dry run removes nothing");

  const out = execFileSync(process.execPath, args, { encoding: "utf8" });
  assert.match(out, /1 empty 32-hex dirs removed, 2 stale entries removed, 0\.0 MB freed/);
  const left = readdirSync(dir).sort();
  assert.ok(!left.includes("0123456789abcdef0123456789abcdef"), "old empty hex dir removed");
  assert.ok(left.includes("fedcba9876543210fedcba9876543210"), "fresh empty hex dir kept");
  assert.ok(left.includes("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), "non-empty hex dir kept");
  assert.ok(!left.includes("go-build123"), "stale dir removed");
  assert.ok(!left.includes("old.log"), "stale file removed");
  assert.ok(left.includes("fresh.log"), "fresh file kept");
  assert.ok(left.includes("pi-subagents-uid-1000"), "pi-subagents dir protected");
  assert.ok(left.includes("node-compile-cache"), "node compile cache protected");
  assert.ok(left.includes("open-entry"), "open entry kept");
});
