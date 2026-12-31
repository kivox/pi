// bin/lens-prune removes dead lspChildren rows of live instances from pi-lens's instances.json and keeps live ones.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const bin = join(root, "bin", "lens-prune");

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

function deadPid() {
  for (let pid = 2000000; pid < 2001000; pid++) if (!isAlive(pid)) return pid;
  throw new Error("no dead pid found");
}

// Same identity string pi-lens records (readLinuxProcessStart): <start ticks minus boottime offset>@<boot_id>.
// This duplicates the script's arithmetic on purpose; the 31/31 match against the live instances.json
// (2026-12-31) is the independent check of the format.
function processStart(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = stat.lastIndexOf(")");
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ticks = Number(fields[19]);
  let offset = 0;
  try {
    const m = /^boottime\s+(-?\d+)\s+(\d+)\s*$/m.exec(readFileSync("/proc/self/timens_offsets", "utf8"));
    if (m) offset = Number(m[1]) * 100 + Number(m[2]) / 1e7;
  } catch {}
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return `${ticks - offset}@${boot}`;
}

test("lens-prune removes dead child rows of live instances and keeps live ones and dead instances", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lens-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "instances.json");
  const dead = deadPid();
  const data = {
    instances: [
      {
        pid: process.pid,
        projectRoot: "/tmp/demo",
        lspChildren: [
          { pid: process.pid, serverId: "live", processStart: processStart(process.pid) },
          { pid: process.pid, serverId: "reused-pid", processStart: "1@00000000-0000-0000-0000-000000000000" },
          { pid: dead, serverId: "safe-spawn:git" },
          { pid: dead, serverId: "marksman" },
          { pid: "not-a-pid", serverId: "unknown-shape" },
        ],
        lspChildCount: 5,
      },
      {
        pid: dead,
        projectRoot: "/tmp/dead-instance",
        lspChildren: [{ pid: dead, serverId: "typescript" }],
        lspChildCount: 1,
      },
      {
        pid: process.pid,
        processStart: "1@00000000-0000-0000-0000-000000000000",
        projectRoot: "/tmp/reused-instance-pid",
        lspChildren: [{ pid: dead, serverId: "safe-spawn:git" }],
        lspChildCount: 1,
      },
    ],
  };
  writeFileSync(file, JSON.stringify(data));

  const dry = execFileSync(process.execPath, [bin, "--file", file, "--dry-run"], { encoding: "utf8" });
  assert.match(dry, /3 instances, 7 child rows, 3 dead removed, 4 kept, 1 unknown kept, 2 dead instances skipped \[dry-run\]/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).instances[0].lspChildren.length, 5, "dry run changes nothing");

  const out = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(out, /3 instances, 7 child rows, 3 dead removed, 4 kept, 1 unknown kept, 2 dead instances skipped/);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    after.instances[0].lspChildren.map((c) => c.serverId),
    ["live", "unknown-shape"],
  );
  assert.equal(after.instances[0].lspChildCount, 2);
  // Dead instances are left alone (pi-lens's orphan sweep uses their child rows).
  assert.deepEqual(
    after.instances[1].lspChildren.map((c) => c.serverId),
    ["typescript"],
  );
  assert.equal(after.instances[1].lspChildCount, 1);
  // An instance whose pid was reused by another process (mismatching processStart) is skipped too.
  assert.deepEqual(
    after.instances[2].lspChildren.map((c) => c.serverId),
    ["safe-spawn:git"],
  );

  // The pi-lens generation lock was used and released, and the legacy lock file was removed.
  const locks = readdirSync(`${file}.locks`);
  assert.ok(
    locks.some((n) => /^lock\.\d+$/.test(n)),
    "generation lock file written",
  );
  assert.ok(
    locks.some((n) => /^lock\.\d+\.released$/.test(n)),
    "generation lock released",
  );
  assert.ok(!existsSync(`${file}.lock`), "legacy lock file released");

  const again = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(again, /3 instances, 4 child rows, 0 dead removed, 4 kept, 1 unknown kept, 2 dead instances skipped \[unchanged\]/);
});

test("lens-prune --file without a value exits 2", () => {
  const r = spawnSync(process.execPath, [bin, "--file"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--file needs a path/);
});

test("lens-prune exits 1 and writes nothing while the pi-lens lock is held", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lens-prune-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "instances.json");
  const dead = deadPid();
  const original = JSON.stringify({
    instances: [{ pid: process.pid, lspChildren: [{ pid: dead, serverId: "gone" }], lspChildCount: 1 }],
  });
  writeFileSync(file, original);
  mkdirSync(`${file}.locks`, { recursive: true });
  writeFileSync(`${file}.locks/lock.1`, `${process.pid} ${Date.now()}\n`);
  const r = spawnSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not acquire/);
  assert.equal(readFileSync(file, "utf8"), original, "file untouched while locked");
});
