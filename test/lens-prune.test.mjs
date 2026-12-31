// bin/lens-prune removes dead lspChildren rows from pi-lens's instances.json and keeps live ones.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
function processStart(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const ticks = Number(fields[19]);
  let offset = 0;
  try {
    const m = /^boottime\s+(-?\d+)\s+(\d+)\s*$/m.exec(readFileSync("/proc/self/timens_offsets", "utf8"));
    if (m) offset = Number(m[1]) * 100 + Number(m[2]) / 1e7;
  } catch {}
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return `${ticks - offset}@${boot}`;
}

test("lens-prune removes dead child rows and keeps live ones", (t) => {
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
    ],
  };
  writeFileSync(file, JSON.stringify(data));

  const dry = execFileSync(process.execPath, [bin, "--file", file, "--dry-run"], { encoding: "utf8" });
  assert.match(dry, /2 instances, 6 child rows, 4 dead removed, 2 kept, 1 unknown kept \[dry-run\]/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).instances[0].lspChildren.length, 5, "dry run changes nothing");

  const out = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(out, /2 instances, 6 child rows, 4 dead removed, 2 kept, 1 unknown kept/);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    after.instances[0].lspChildren.map((c) => c.serverId),
    ["live", "unknown-shape"],
  );
  assert.equal(after.instances[0].lspChildCount, 2);
  assert.deepEqual(after.instances[1].lspChildren, []);
  assert.equal(after.instances[1].lspChildCount, 0);

  // The pi-lens generation lock was used and released, and the legacy lock file was removed.
  const locks = readdirSync(`${file}.locks`);
  assert.ok(locks.some((n) => /^lock\.\d+$/.test(n)), "generation lock file written");
  assert.ok(locks.some((n) => /^lock\.\d+\.released$/.test(n)), "generation lock released");
  assert.ok(!existsSync(`${file}.lock`), "legacy lock file released");

  const again = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(again, /2 instances, 2 child rows, 0 dead removed, 2 kept, 1 unknown kept \[unchanged\]/);
});

test("lens-prune --file without a value exits 2", () => {
  const r = spawnSync(process.execPath, [bin, "--file"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--file needs a path/);
});
