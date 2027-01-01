// bin/pio: the hc backend, pi resolution independent of the hc server PATH, and heal verifying ORCH_NAME.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const root = join(import.meta.dirname, "..");
const pio = join(root, "bin", "pio");
const pids = new Set();
const dirs = [];

after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A process whose comm is "pi", like an orchestrator process. env controls whether it carries ORCH_NAME.
function sleeper(dir, env = {}) {
  const link = join(dir, "pi");
  if (!existsSync(link)) symlinkSync("/bin/sleep", link);
  const r = spawnSync("sh", ["-c", `"${link}" 120 </dev/null >/dev/null 2>&1 & echo $!`], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const pid = Number(r.stdout.trim());
  pids.add(pid);
  return pid;
}

function writeScript(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// The usual tools but no node, like the hc server PATH on a host without a system node.
function nodeFreePath(dir) {
  const nobin = join(dir, "nobin");
  mkdirSync(nobin, { recursive: true });
  for (const src of ["/usr/bin", "/bin"]) {
    let names = [];
    try {
      names = readdirSync(src);
    } catch {
      continue;
    }
    for (const name of names) {
      if (/^(node|nodejs|npm|npx|corepack)$/.test(name)) continue;
      const target = join(nobin, name);
      if (existsSync(target)) continue;
      try {
        symlinkSync(join(src, name), target);
      } catch {}
    }
  }
  return nobin;
}

function setup(projects = { app: { args: [], env: {} } }) {
  const dir = mkdtempSync(join(tmpdir(), "pio-test-"));
  dirs.push(dir);
  const home = join(dir, "home");
  const R = join(home, "orchestra");
  const S = join(home, "state");
  const bin = join(dir, "bin");
  mkdirSync(R, { recursive: true });
  mkdirSync(join(S, "live"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(R, "projects.json"), JSON.stringify({ orchestrators: projects }));
  for (const n of Object.keys(projects)) {
    mkdirSync(join(R, n), { recursive: true });
    writeFileSync(join(R, n, "AGENTS.md"), `# ${n}\n`);
  }
  writeFileSync(join(R, "seats.json"), JSON.stringify({ seats: {} }));
  writeFileSync(join(R, "routes.json"), JSON.stringify({ routes: {} }));
  symlinkSync(process.execPath, join(bin, "node")); // bin/seat and bin/avail (run by pio status) need node
  return { dir, home, R, S, bin };
}

const HC_STUB = `echo "hc $*" >> "$HC_LOG"
case "$1" in
  ls)
    if [ -n "$HC_FAIL_LS" ]; then
      fail=$(cat "$HC_FAIL_LS" 2>/dev/null || echo 0)
      if [ "$fail" -gt 0 ]; then echo $((fail-1)) > "$HC_FAIL_LS"; echo "transient hc failure" >&2; exit 1; fi
    fi
    if [ -f "$HC_LS_FILE" ]; then cat "$HC_LS_FILE"; else echo '{"terminals":[]}'; fi;;
  get)
    if [ -f "$HC_GET_FILE" ]; then cat "$HC_GET_FILE"; else echo '{}'; fi;;
  run)
    name=""; prev=""
    for a in "$@"; do [ "$prev" = "--name" ] && name="$a"; prev="$a"; done
    if [ -n "$name" ]; then
      "$HC_SLEEPER" 120 </dev/null >/dev/null 2>&1 &
      printf '{"up":true,"pid":%s,"busy":false}\\n' "$!" > "$ORCH_STATE/live/$name.json"
    fi;;
  kill)
    [ -f "$HC_KILL_PID" ] && kill "$(cat "$HC_KILL_PID")" 2>/dev/null;;
  read)
    echo "SCREEN $*";;
esac
exit 0`;

function hcEnv(t, extra = {}) {
  return {
    HOME: t.home,
    PATH: `${t.bin}:/usr/bin:/bin`,
    ORCHESTRA_HOME: t.R,
    ORCH_STATE: t.S,
    HC_LOG: join(t.dir, "hc.log"),
    HC_LS_FILE: join(t.dir, "hc-ls.json"),
    HC_GET_FILE: join(t.dir, "hc-get.json"),
    HC_KILL_PID: join(t.dir, "hc-kill.pid"),
    HC_SLEEPER: join(t.dir, "pi"),
    ...extra,
  };
}

function run(env, args) {
  return spawnSync("bash", [pio, ...args], { env, encoding: "utf8", timeout: 90000 });
}

function hcLog(t) {
  return existsSync(join(t.dir, "hc.log")) ? readFileSync(join(t.dir, "hc.log"), "utf8") : "";
}

test("pio run resolves pi and its node without the hc server PATH", () => {
  const t = setup();
  writeScript(
    join(t.home, ".local", "bin", "pi"),
    'echo "PI:$ORCH_NAME:$ORCH_AGENT:$*"\necho "NODE=$(command -v node || true)"\necho "LENS=${PI_LENS_LSP_IDLE_EVICT_MS:-}"',
  );
  const node = writeScript(join(t.home, ".local", "share", "tcpsystems", "tools", "node-26.12.1-linux-x64", "bin", "node"), 'echo "fake node"');
  const env = { HOME: t.home, PATH: nodeFreePath(t.dir), ORCHESTRA_HOME: t.R, ORCH_STATE: t.S };
  const r = run(env, ["run", "app"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PI:app:app:/);
  assert.ok(r.stdout.includes(`NODE=${node}`), r.stdout);
  assert.match(r.stdout, /LENS=300000/);
  const kept = run({ ...env, PI_LENS_LSP_IDLE_EVICT_MS: "60000" }, ["run", "app"]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /LENS=60000/);
});

test("pio run binds a user-owned ssh_config over /etc/ssh/ssh_config when hide runs it under bwrap", () => {
  // In bwrap's user namespace root-owned ssh config files appear as nobody and OpenSSH refuses them
  // ("Bad owner or permissions"), which breaks ssh/offload in an orchestrator with a hide list.
  const t = setup({ app: { args: [], env: {}, hide: ["~/secret"] } });
  mkdirSync(join(t.home, "secret"), { recursive: true });
  writeScript(join(t.home, ".local", "bin", "pi"), 'echo "PI:$*"');
  writeScript(join(t.bin, "bwrap"), 'printf "BWRAP:%s\\n" "$*"');
  const env = { HOME: t.home, PATH: `${t.bin}:/usr/bin:/bin`, ORCHESTRA_HOME: t.R, ORCH_STATE: t.S };
  const r = run(env, ["run", "app"]);
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("BWRAP:")) ?? "";
  assert.ok(line.includes(`--ro-bind ${join(t.S, "ssh_config")} /etc/ssh/ssh_config`), line);
  assert.ok(line.includes(`--tmpfs ${join(t.home, "secret")}`), line);
  assert.ok(existsSync(join(t.S, "ssh_config")), "user-owned ssh_config is created");
});

test("pio up starts a terminal through hc even when herdr-server is down", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1"); // herdr-server stopped: every herdr call fails
  writeScript(join(t.bin, "pi"), "exit 0");
  sleeper(t.dir); // the process hc would start
  const env = hcEnv(t);
  const r = run(env, ["up", "app"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /app is up \(hc\)/);
  const log = hcLog(t);
  assert.match(log, /hc run --bg --keep --no-parent --no-notify --outlive-parent --name app --cwd /);
  assert.match(log, /--label orch=app --label role=orchestrator/);
  assert.match(log, / run app$/m);
  const live = JSON.parse(readFileSync(join(t.S, "live", "app.json"), "utf8"));
  assert.equal(live.up, true);
});

test("pio fresh starts a terminal through hc when no live hc terminal exists", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1");
  writeScript(join(t.bin, "pi"), "exit 0");
  sleeper(t.dir); // the process hc would start
  const env = hcEnv(t);
  const r = run(env, ["fresh", "app"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /app is up \(hc\)/);
  const log = hcLog(t);
  assert.doesNotMatch(log, /hc kill/);
  assert.match(log, /hc run --bg --keep --no-parent --no-notify --outlive-parent --name app --cwd /);
  assert.match(log, / run app --name app$/m);
  const live = JSON.parse(readFileSync(join(t.S, "live", "app.json"), "utf8"));
  assert.equal(live.up, true);
});

test("pio fresh clears a stale hc terminal before starting", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1");
  writeScript(join(t.bin, "pi"), "exit 0");
  const stale = sleeper(t.dir, {});
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t9", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(stale));
  const r = run(hcEnv(t), ["fresh", "app"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /app is up \(hc\)/);
  const log = hcLog(t);
  assert.match(log, /hc kill t9/);
  assert.match(log, /hc run --bg --keep --no-parent --no-notify --outlive-parent --name app --cwd /);
  assert.match(log, / run app --name app$/m);
});

test("pio status, read and down follow the ORCH_NAME terminal and not a stale hc one", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  // A remote machine terminal is listed too; its pid is not local, so hc_map must skip it quietly.
  writeFileSync(
    join(t.dir, "hc-ls.json"),
    JSON.stringify({
      terminals: [
        { address: "edge/t9", name: "remote", state: "live" },
        { address: "t1", name: "app", state: "live" },
      ],
    }),
  );
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  const env = hcEnv(t);

  const status = run(env, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stderr, "");
  assert.match(status.stdout, /up {4}app {2}\(t1\)/);

  const read = run(env, ["read", "app", "20"]);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stderr, "");
  assert.match(read.stdout, /SCREEN read t1 --lines 20/);

  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const down = run(env, ["down", "app"]);
  assert.equal(down.status, 0, down.stderr);
  assert.match(down.stdout, /app stopped/);
  assert.match(hcLog(t), /hc kill t1/);

  // A restored plain pi terminal named app (no ORCH_NAME in its env) is NOT the orchestrator: status says not in hc.
  const stale = sleeper(t.dir, {});
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: stale, busy: false }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: stale }));
  const staleStatus = run(env, ["status"]);
  assert.equal(staleStatus.status, 0, staleStatus.stderr);
  assert.match(staleStatus.stdout, /up {4}app {2}\(not in hc\)/);
});

test("pio heal recycles an orchestrator whose hc terminal is a restored plain pi (no ORCH_NAME)", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1");
  writeScript(join(t.bin, "pi"), "exit 0");
  const stale = sleeper(t.dir, {});
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: stale, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: stale }));
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
  assert.doesNotMatch(r.stdout, /fresh app/);
  assert.match(r.stdout, /app is up \(hc\)/);
  const log = hcLog(t);
  assert.match(log, /hc kill t1/);
  assert.match(log, /hc run .*--name app/);
});

test("pio heal recycles nothing when hc is unreachable or missing", () => {
  for (const hc of ["fail", "missing"]) {
    const t = setup();
    writeScript(join(t.bin, "hc"), hc === "fail" ? "exit 1" : "exit 0");
    writeScript(join(t.bin, "pi"), "exit 0");
    const pi = sleeper(t.dir, { ORCH_NAME: "app" });
    writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
    const env = hcEnv(t, hc === "missing" ? { HC_BIN: join(t.dir, "no-such-hc") } : {});
    const r = run(env, ["heal"]);
    assert.notEqual(r.status, 0, `${hc}: heal should fail when hc cannot be read`);
    assert.match(r.stderr, /hc is not reachable/);
    assert.doesNotMatch(r.stdout, /recycle app/);
    assert.doesNotThrow(() => process.kill(pi, 0), `${hc}: the orchestrator must still be running`);
    if (hc === "fail") {
      const st = run(env, ["status"]);
      assert.equal(st.status, 0, st.stderr);
      assert.match(st.stdout, /up {4}app {2}\(hc unavailable\)/);
    }
  }
});

test("pio read reports when the orchestrator is in neither hc nor herdr", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1"); // herdr-server stopped
  writeScript(join(t.bin, "pi"), "exit 0");
  const stale = sleeper(t.dir, {});
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: stale, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: stale })); // no ORCH_NAME: not verified as the orchestrator
  const r = run(hcEnv(t), ["read", "app"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not running in hc or herdr/);
});

test("pio status retries hc ls when it fails transiently", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-fail-ls"), "2"); // the first two `hc ls --json` calls fail
  const r = run(hcEnv(t, { HC_FAIL_LS: join(t.dir, "hc-fail-ls") }), ["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /up {4}app {2}\(t1\)/);
  assert.equal((hcLog(t).match(/hc ls --json/g) || []).length, 3);
});

test("pio heal recycles nothing when hc get is incomplete", () => {
  for (const [name, body] of [
    ["no-pid", "{}"],
    ["bad-json", "not json"],
  ]) {
    const t = setup();
    writeScript(join(t.bin, "hc"), HC_STUB);
    writeScript(join(t.bin, "pi"), "exit 0");
    const pi = sleeper(t.dir, { ORCH_NAME: "app" });
    writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
    writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
    writeFileSync(join(t.dir, "hc-get.json"), body);
    const r = run(hcEnv(t), ["heal"]);
    assert.notEqual(r.status, 0, `${name}: heal must fail on incomplete hc get`);
    assert.doesNotMatch(r.stdout, /recycle app/);
    assert.doesNotThrow(() => process.kill(pi, 0), `${name}: the orchestrator must survive`);
  }
});

test("pio heal compares the pi symlink target's mtime", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "herdr"), "exit 1");
  const target = writeScript(join(t.dir, "pi-target"), "exit 0");
  mkdirSync(join(t.home, ".local", "bin"), { recursive: true });
  symlinkSync(target, join(t.home, ".local", "bin", "pi"));
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const future = Math.floor(Date.now() / 1000) + 3600; // a newer pi than the running orchestrator, only visible through the symlink
  utimesSync(target, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal recycles an idle orchestrator when the global mcp.json is newer", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const mcp = join(t.home, ".pi", "agent", "mcp.json");
  mkdirSync(dirname(mcp), { recursive: true });
  writeFileSync(mcp, '{"mcpServers":{}}');
  const future = Math.floor(Date.now() / 1000) + 3600;
  utimesSync(mcp, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal recycles an idle orchestrator when the global settings.json is newer", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const settings = join(t.home, ".pi", "agent", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, "{}");
  const future = Math.floor(Date.now() / 1000) + 3600;
  utimesSync(settings, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal recycles an idle orchestrator when its project .pi/mcp.json is newer", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const mcp = join(t.R, "app", ".pi", "mcp.json");
  mkdirSync(dirname(mcp), { recursive: true });
  writeFileSync(mcp, '{"mcpServers":{}}');
  const future = Math.floor(Date.now() / 1000) + 3600;
  utimesSync(mcp, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal recycles an idle orchestrator when its project .pi/settings.json is newer", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const settings = join(t.R, "app", ".pi", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, "{}");
  const future = Math.floor(Date.now() / 1000) + 3600;
  utimesSync(settings, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal compares a symlinked settings.json target's mtime", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  writeFileSync(join(t.dir, "hc-kill.pid"), String(pi));
  const target = join(t.dir, "settings-target.json");
  writeFileSync(target, "{}");
  const settings = join(t.home, ".pi", "agent", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  symlinkSync(target, settings);
  const future = Math.floor(Date.now() / 1000) + 3600;
  utimesSync(target, future, future);
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /recycle app/);
});

test("pio heal keeps an orchestrator started after mcp.json or settings.json changes as fresh", () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  for (const cfg of [
    join(t.home, ".pi", "agent", "mcp.json"),
    join(t.home, ".pi", "agent", "settings.json"),
    join(t.R, "app", ".pi", "mcp.json"),
    join(t.R, "app", ".pi", "settings.json"),
  ]) {
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, cfg.endsWith("settings.json") ? "{}" : '{"mcpServers":{}}');
    const past = Math.floor(Date.now() / 1000) - 3600;
    utimesSync(cfg, past, past);
  }
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fresh app/);
  assert.doesNotMatch(hcLog(t), /hc (run|kill)/);
});

test("pio heal keeps a verified hc orchestrator as fresh", async () => {
  const t = setup();
  writeScript(join(t.bin, "hc"), HC_STUB);
  writeScript(join(t.bin, "pi"), "exit 0");
  await sleep(1100); // the pi stub's mtime must not be newer than the orchestrator process
  const pi = sleeper(t.dir, { ORCH_NAME: "app" });
  writeFileSync(join(t.S, "live", "app.json"), JSON.stringify({ up: true, pid: pi, busy: false }));
  writeFileSync(join(t.dir, "hc-ls.json"), JSON.stringify({ terminals: [{ address: "t1", name: "app", state: "live" }] }));
  writeFileSync(join(t.dir, "hc-get.json"), JSON.stringify({ pid: pi }));
  const r = run(hcEnv(t), ["heal"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fresh app/);
  assert.doesNotMatch(hcLog(t), /hc (run|kill)/);
});
