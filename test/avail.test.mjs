// bin/avail must survive foreign state in cool/ (in-flight counts) and move it out, not crash.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "orch-avail-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
const root = join(import.meta.dirname, "..");

test("avail moves non-cooldown state out of cool/ instead of crashing", () => {
  const cool = join(home, "state", "cool");
  mkdirSync(cool, { recursive: true });
  // avail reads the seats, routes and probes from the orchestra home.
  writeFileSync(join(home, "seats.json"), JSON.stringify({ seats: {} }));
  writeFileSync(join(home, "routes.json"), JSON.stringify({ routes: {} }));
  // An in-flight count file from the router (and a legacy copy from pre-revert sessions) —
  // neither has an 'until' key; the sweep must not crash, must move them to state/inflight.
  const counts = { acumen: [Date.now()], hyper: [Date.now(), Date.now()] };
  writeFileSync(join(cool, "inflight.json"), JSON.stringify(counts));
  writeFileSync(join(cool, "5301.json"), JSON.stringify({ pid: 5301, entries: [{ key: "hyper/x", at: Date.now() }] }));
  // A real, expired cooldown must still be swept.
  writeFileSync(join(cool, "codex1.json"), JSON.stringify({ until: Math.floor(Date.now() / 1000) - 10 }));
  // A live cooldown must survive.
  writeFileSync(join(cool, "model__a_one.json"), JSON.stringify({ until: Math.floor(Date.now() / 1000) + 600 }));
  execFileSync("python3", [join(root, "bin", "avail"), "refresh", "--all"], { encoding: "utf8" });
  assert.ok(!existsSync(join(cool, "inflight.json")), "foreign state leaves cool/");
  assert.ok(!existsSync(join(cool, "5301.json")), "per-pid in-flight files leave cool/");
  assert.equal(JSON.parse(readFileSync(join(home, "state", "inflight", "inflight.json"), "utf8")).acumen.length, 1, "moved, not deleted");
  assert.ok(!existsSync(join(cool, "codex1.json")), "expired cooldowns are still swept");
  assert.ok(existsSync(join(cool, "model__a_one.json")), "live model cooldowns survive");
  rmSync(home, { recursive: true, force: true });
});

test("a slow pi/hc/grok probe does not fail the refresh", () => {
  const slow = mkdtempSync(join(tmpdir(), "orch-avail-slow-"));
  mkdirSync(join(slow, "bin"), { recursive: true });
  writeFileSync(join(slow, "seats.json"), JSON.stringify({ seats: {} }));
  writeFileSync(join(slow, "routes.json"), JSON.stringify({ routes: {} }));
  // The runtime probes hang past their timeout (AVAIL_PROBE_TIMEOUT shortens them for this test).
  for (const name of ["pi", "hc", "grok"]) {
    writeFileSync(join(slow, "bin", name), "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
  }
  const env = {
    ...process.env,
    ORCHESTRA_HOME: slow,
    ORCH_STATE: join(slow, "state"),
    PATH: `${join(slow, "bin")}:${process.env.PATH}`,
    AVAIL_PROBE_TIMEOUT: "0.5",
  };
  execFileSync("python3", [join(root, "bin", "avail"), "refresh", "--all"], { encoding: "utf8", env });
  const data = JSON.parse(readFileSync(join(slow, "state", "availability.json"), "utf8"));
  for (const name of ["pi", "hc", "grok"]) {
    assert.equal(data.runtime[name].ok, false, `${name} is reported down, not crashed`);
    assert.match(data.runtime[name].note, /timed out/, `${name} note says it timed out`);
  }
  rmSync(slow, { recursive: true, force: true });
});

test("avail runtime reports hc live terminals from hc ls --json", () => {
  const h = mkdtempSync(join(tmpdir(), "orch-avail-hc-"));
  mkdirSync(join(h, "bin"), { recursive: true });
  writeFileSync(join(h, "seats.json"), JSON.stringify({ seats: {} }));
  writeFileSync(join(h, "routes.json"), JSON.stringify({ routes: {} }));
  writeFileSync(join(h, "bin", "pi"), "#!/bin/sh\necho 1.12.0\n", { mode: 0o755 });
  writeFileSync(join(h, "bin", "grok"), "#!/bin/sh\necho 'You are logged in with cursor.com.'\n", { mode: 0o755 });
  writeFileSync(
    join(h, "bin", "hc"),
    '#!/bin/sh\necho \'{"terminals":[{"address":"t1","state":"live"},{"address":"t2","state":"live"},{"address":"t3","state":"closed"}]}\'\n',
    { mode: 0o755 },
  );
  const env = { ...process.env, ORCHESTRA_HOME: h, ORCH_STATE: join(h, "state"), PATH: `${join(h, "bin")}:${process.env.PATH}` };
  execFileSync("python3", [join(root, "bin", "avail"), "refresh", "--all"], { encoding: "utf8", env });
  const data = JSON.parse(readFileSync(join(h, "state", "availability.json"), "utf8"));
  assert.deepEqual(data.runtime.hc, { ok: true, note: "2 live terminals" });
  assert.equal(data.runtime.pi.ok, true);
  assert.equal(data.runtime.grok.ok, true);
  assert.equal(data.runtime.herdr, undefined, "the legacy herdr row is gone");
  rmSync(h, { recursive: true, force: true });
});

test("avail retries the hc probe once when hc ls fails", () => {
  const h = mkdtempSync(join(tmpdir(), "orch-avail-hc-retry-"));
  mkdirSync(join(h, "bin"), { recursive: true });
  writeFileSync(join(h, "seats.json"), JSON.stringify({ seats: {} }));
  writeFileSync(join(h, "routes.json"), JSON.stringify({ routes: {} }));
  writeFileSync(join(h, "bin", "pi"), "#!/bin/sh\necho 1.12.0\n", { mode: 0o755 });
  writeFileSync(join(h, "bin", "grok"), "#!/bin/sh\necho 'You are logged in with cursor.com.'\n", { mode: 0o755 });
  // The first hc ls fails (busy hc core under load), the second answers.
  writeFileSync(
    join(h, "bin", "hc"),
    `#!/bin/sh\nif [ ! -f "${h}/first" ]; then touch "${h}/first"; exit 1; fi\necho '{"terminals":[{"address":"t1","state":"live"}]}'\n`,
    { mode: 0o755 },
  );
  const env = { ...process.env, ORCHESTRA_HOME: h, ORCH_STATE: join(h, "state"), PATH: `${join(h, "bin")}:${process.env.PATH}` };
  execFileSync("python3", [join(root, "bin", "avail"), "refresh", "--all"], { encoding: "utf8", env });
  const data = JSON.parse(readFileSync(join(h, "state", "availability.json"), "utf8"));
  assert.deepEqual(data.runtime.hc, { ok: true, note: "1 live terminal" });
  rmSync(h, { recursive: true, force: true });
});

test("avail runtime reuses the grok seat probe instead of calling grok models again", () => {
  const h = mkdtempSync(join(tmpdir(), "orch-avail-grok-"));
  mkdirSync(join(h, "bin"), { recursive: true });
  mkdirSync(join(h, "lib"), { recursive: true });
  writeFileSync(join(h, "seats.json"), JSON.stringify({ seats: { grok: { vendor: "xai", kind: "acp", bin: "grok", account: "grok", max: 1, classes: {} } } }));
  writeFileSync(join(h, "routes.json"), JSON.stringify({ routes: {} }));
  writeFileSync(join(h, "bin", "pi"), "#!/bin/sh\necho 1.12.0\n", { mode: 0o755 });
  writeFileSync(join(h, "bin", "hc"), "#!/bin/sh\necho '{\"terminals\":[]}'\n", { mode: 0o755 });
  // The grok probe answers 'signed in'; if runtime calls grok instead of reusing the probe, this marker appears.
  writeFileSync(join(h, "bin", "grok"), `#!/bin/sh\ntouch "${h}/grok-called"\nexit 1\n`, { mode: 0o755 });
  writeFileSync(
    join(h, "lib", "probes.py"),
    "EVERY = {}\n" +
      "def jobs(REG):\n" +
      '    return {"grok": ("grok", lambda: {"seat": "grok", "state": "unknown", "windows": [], "source": "stub", "checked_at": "2026-12-31T00:00:00Z", "note": "signed in; CLI exposes no quota/reset read"}, ["grok"])}\n',
  );
  const env = { ...process.env, ORCHESTRA_HOME: h, ORCH_STATE: join(h, "state"), PATH: `${join(h, "bin")}:${process.env.PATH}` };
  execFileSync("python3", [join(root, "bin", "avail"), "refresh", "--all"], { encoding: "utf8", env });
  const data = JSON.parse(readFileSync(join(h, "state", "availability.json"), "utf8"));
  assert.equal(existsSync(join(h, "grok-called")), false, "runtime did not call grok models again");
  assert.deepEqual(data.runtime.grok, { ok: true, note: "signed in" });
  assert.equal(data.seats.grok.note, "signed in");
  rmSync(h, { recursive: true, force: true });
});
