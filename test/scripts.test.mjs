import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "scripts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, ORCHESTRA_HOME: dir, ORCH_STATE: dir, WIP_SAVE_DIR: join(dir, "backup") };
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" });
  const git = (...args) => run("git", ...args);
  const put = (f, v = "sample") => writeFileSync(join(dir, f), v, { mode: 0o700 });
  mkdirSync(join(dir, "src"));
  git("init", "-q", "src");
  git("-C", "src", "config", "user.name", "Test");
  git("-C", "src", "config", "user.email", "test@example.org");
  return { dir, run, git, put };
}

test("offload scans changed and staged files, skips credentials and links, and retrieves a folder by name", (t) => {
  const { dir, run, git, put } = fixture(t);
  mkdirSync(join(dir, ".cache/orchestra/tmp"), { recursive: true });
  put("config.json", '{"offload":{"hosts":["fake"]}}');
  put("ssh", "#!/bin/bash\nexit 0");
  put(
    "rsync",
    '#!/bin/bash\nfor last do :; done; case $last in */scan/) exec /usr/bin/rsync "$@";; */) ' +
      'for a in "$@"; do case $a in --files-from=*) cp "$(echo "$a" | cut -d= -f2-)" "$HOME/copied";; esac; done; ' +
      'echo "$*" >> "$HOME/copies";; esac',
  );
  put("gitleaks", '#!/bin/bash\nls -1 "$2" > "$HOME/scanned"');
  put("src/changed");
  put("src/.env.example", "PORT=1");
  put("src/.env.sample", "PORT=1");
  put("src/.env.template", "PORT=1");
  git("-C", "src", "add", ".");
  git("-C", "src", "commit", "-qm", "base");
  put("src/changed", "edited");
  put("src/staged");
  git("-C", "src", "add", "staged");
  for (const f of ["new", "local.env", ".env", ".env.local", "id_ecdsa", "id_dsa", ".git-credentials", ".pgpass", "key.jks", "kubeconfig"]) put(`src/${f}`);
  symlinkSync("new", join(dir, "src/link"));
  run(`${root}bin/offload`, "-C", "src", "-m", "fake", "-g", "dist/", "--", "true");
  assert.equal(readFileSync(join(dir, "scanned"), "utf8"), "changed\nnew\nstaged\n");
  assert.match(readFileSync(join(dir, "copies"), "utf8"), /\/dist /);
  // Non-secret .env templates (for example a tracked core/.env.example read by tests) are copied; every other .env* stays home.
  const copied = readFileSync(join(dir, "copied"), "utf8").split("\0");
  for (const f of [".env.example", ".env.sample", ".env.template"]) assert.ok(copied.includes(f), `${f} is copied`);
  for (const f of ["local.env", ".env", ".env.local"]) assert.ok(!copied.includes(f), `${f} is not copied`);
});

test("an uncommitted .env.example is still scanned for secrets before it is copied", (t) => {
  const { dir, run, git, put } = fixture(t);
  mkdirSync(join(dir, ".cache/orchestra/tmp"), { recursive: true });
  put("config.json", '{"offload":{"hosts":["fake"]}}');
  put("ssh", "#!/bin/bash\nexit 0");
  put("rsync", '#!/bin/bash\nfor last do :; done; case $last in */scan/) exec /usr/bin/rsync "$@";; esac');
  put("gitleaks", '#!/bin/bash\nls -1A "$2" > "$HOME/scanned"');
  put("src/tracked");
  git("-C", "src", "add", ".");
  git("-C", "src", "commit", "-qm", "base");
  put("src/.env.example", "PORT=1");
  run(`${root}bin/offload`, "-C", "src", "-m", "fake", "--", "true");
  assert.equal(readFileSync(join(dir, "scanned"), "utf8"), ".env.example\n");
});

test("Go builds with explicit output stay local", (t) => {
  const { dir, run, put } = fixture(t);
  mkdirSync(join(dir, "shims"));
  mkdirSync(join(dir, "bin"));
  put("shims/go", readFileSync(`${root}shims/shim`));
  put("go", "#!/bin/bash\necho local");
  put("bin/offload", "#!/bin/bash\necho remote");
  put("git", "#!/bin/bash\nexit 0");
  for (const arg of ["-o=bin/app", "-obin/app"]) assert.equal(run(join(dir, "shims/go"), "build", arg, "./..."), "local\n");
});

test("wip-save keeps distinct unborn worktrees and every stash", (t) => {
  const { dir, run, git, put } = fixture(t);
  put("src/base");
  git("-C", "src", "add", ".");
  git("-C", "src", "commit", "-qm", "base");
  const stashes = [];
  for (const path of ["a/b_c", "a_b/c"]) {
    git("init", "-q", path);
    put(`${path}/file`, path);
    git("-C", path, "add", ".");
    put("src/base", path);
    git("-C", "src", "stash", "push");
    stashes.push(git("-C", "src", "rev-parse", "refs/stash").trim());
  }
  run(`${root}bin/wip-save`, dir);
  const out = join(dir, "backup", readdirSync(join(dir, "backup"))[0]);
  const patches = readdirSync(out)
    .filter((f) => f.endsWith(".patch"))
    .map((f) => readFileSync(join(out, f), "utf8"));
  assert.equal(patches.length, 2);
  for (const path of ["a/b_c", "a_b/c"]) assert.ok(patches.some((p) => p.includes(path)));
  const heads = git("-C", "src", "bundle", "list-heads", join(out, "src.bundle"));
  for (const id of stashes) assert.ok(heads.includes(id));
});

test("failed backups keep the previous three days", (t) => {
  const { dir, run, put, git } = fixture(t);
  for (const day of ["20000101", "20000102", "20000103"]) mkdirSync(join(dir, "backup", day), { recursive: true });
  put("src/file");
  git("-C", "src", "add", ".");
  git("-C", "src", "commit", "-qm", "base");
  put("git", '#!/bin/bash\nif [[ $3 == bundle ]]; then exit 1; fi\nexec /usr/bin/git "$@"');
  assert.throws(() => run(`${root}bin/wip-save`, join(dir, "src")));
  assert.equal(readdirSync(join(dir, "backup")).length, 4);
});

test("an orchestrator is up only when its own live record says so", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pio-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "state/live"), { recursive: true });
  writeFileSync(join(home, "projects.json"), '{"orchestrators":{"a":{},"b":{},"c":{}}}');
  const live = (n, v) => writeFileSync(join(home, `state/live/${n}.json`), JSON.stringify(v));
  live("a", { up: true, pid: process.pid }); // alive, but not pi
  live("b", { up: false, pid: 1 });
  const script = `source <(sed -n '/^is_up()/p' "$1"); for n in a b c; do is_up $n && echo "up $n"; done; true`;
  const out = execFileSync("bash", ["-c", script, "_", join(root, "bin/pio")], { env: { ...process.env, S: join(home, "state") }, encoding: "utf8" });
  assert.equal(out, "");
});

test("pio passes an orchestrator's fixed args on every start, also when it continues a session", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pio-args-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (path, body, mode) => {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), body, { mode });
  };
  put("orch/projects.json", '{"orchestrators":{"safe":{"args":["--tools","owner,mcp__a__*"]},"free":{}}}');
  put("orch/safe/AGENTS.md", "x");
  put("orch/free/AGENTS.md", "x");
  put("bin/pi", "#!/bin/bash\nprintf '%s|' \"$@\"\n", 0o755);
  const env = {
    ...process.env,
    HOME: home,
    ORCHESTRA_HOME: join(home, "orch"),
    ORCH_STATE: join(home, "state"),
    PATH: `${join(home, "bin")}:${process.env.PATH}`,
  };
  // pio puts its shims folder first in PATH; the fake pi has to win for this test.
  const run = (...args) =>
    execFileSync("bash", ["-c", 'pi() { "$HOME/bin/pi" "$@"; }; export -f pi; exec "$0" "$@"', join(root, "bin/pio"), ...args], { env, encoding: "utf8" });
  assert.equal(run("run", "safe", "--name", "safe"), "--tools|owner,mcp__a__*|--name|safe|");
  assert.equal(run("run", "free", "--name", "free"), "--name|free|");
  put(`.pi/agent/sessions/--${join(home, "orch/safe").slice(1).replaceAll("/", "-")}--/1.jsonl`, "{}");
  assert.equal(run("run", "safe"), "--tools|owner,mcp__a__*|--continue|");
  // A fresh start passes extra pi args (--name); launch must not add --continue even with a session present.
  assert.equal(run("run", "safe", "--name", "safe"), "--tools|owner,mcp__a__*|--name|safe|");

  put("secret/file", "x");
  put("orch/hid/AGENTS.md", "x");
  put("orch/projects.json", '{"orchestrators":{"hid":{"hide":["~/secret","~/missing"],"args":["--x"]}}}');
  put("bin/bwrap", "#!/bin/bash\nprintf '%s|' bwrap \"$@\"\n", 0o755);
  const boxed = execFileSync(
    "bash",
    ["-c", 'bwrap() { "$HOME/bin/bwrap" "$@"; }; export -f bwrap; exec "$0" "$@"', join(root, "bin/pio"), "run", "hid", "--name", "hid"],
    { env, encoding: "utf8" },
  );
  assert.equal(
    boxed,
    `bwrap|--dev-bind|/|/|--ro-bind|${join(home, "state/ssh_config")}|/etc/ssh/ssh_config|--tmpfs|${join(home, "secret")}|pi|--x|--name|hid|`,
  );
});

test("a reserved seat is only used when asked for by its id, never by bin name or spare-quota fill", (t) => {
  const home = mkdtempSync(join(tmpdir(), "seat-reserved-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const seat = (extra) => ({ bin: "claude", vendor: "anthropic", account: "a", max: 1, classes: { code: { model: "opus", rank: 1 } }, ...extra });
  writeFileSync(
    join(home, "seats.json"),
    JSON.stringify({ limits: { minFreeMb: 0, maxHostSeats: 4 }, seats: { claude1: seat({}), claude4: seat({ account: "b", reserved: true }) } }),
  );
  const env = { ...process.env, ORCHESTRA_HOME: home, ORCH_STATE: join(home, "state") };
  const run = (...args) => execFileSync(join(root, "bin/seat"), args, { env, encoding: "utf8" });
  const picked = (name) => run("pick", "--class", "code", "--seat", name);
  assert.match(picked("claude"), /claude1/);
  assert.doesNotMatch(picked("claude"), /claude4/);
  assert.match(picked("claude4"), /claude4/);
  const rows = JSON.parse(run("status", "--json")).seats;
  assert.equal(rows.find((r) => r.id === "claude4").reserved, true);
  assert.match(readFileSync(join(root, "bin/fill"), "utf8"), /!s\.reserved && surplus\(s\)/);
});
