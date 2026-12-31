// bin/lens-prune removes dead lspChildren rows from pi-lens's instances.json and keeps live ones.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
          { pid: process.pid, serverId: "live" },
          { pid: dead, serverId: "safe-spawn:git" },
          { pid: dead, serverId: "marksman" },
          { pid: process.pid, serverId: "reused-pid", processStart: "1@00000000-0000-0000-0000-000000000000" },
        ],
        lspChildCount: 4,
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
  assert.match(dry, /2 instances, 5 child rows, 4 dead removed, 1 kept \[dry-run\]/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).instances[0].lspChildren.length, 4, "dry run changes nothing");

  const out = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(out, /2 instances, 5 child rows, 4 dead removed, 1 kept/);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    after.instances[0].lspChildren.map((c) => c.serverId),
    ["live"],
  );
  assert.equal(after.instances[0].lspChildCount, 1);
  assert.deepEqual(after.instances[1].lspChildren, []);
  assert.equal(after.instances[1].lspChildCount, 0);

  const again = execFileSync(process.execPath, [bin, "--file", file], { encoding: "utf8" });
  assert.match(again, /2 instances, 1 child rows, 0 dead removed, 1 kept \[unchanged\]/);
});
