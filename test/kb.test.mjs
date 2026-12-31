import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const kb = new URL("../bin/kb", import.meta.url).pathname;

function fixture(t, { gitleaksFail = "", ovFailCalls = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const bin = join(home, "bin");
  const orch = join(dir, "orchestra");
  const state = join(dir, "state");
  mkdirSync(join(home, ".cache/orchestra/tmp"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(orch, "harness/research"), { recursive: true });
  writeFileSync(
    join(bin, "gitleaks"),
    `#!/usr/bin/env bash\nbody=$(cat)\nif [ -n "${gitleaksFail}" ] && grep -q "${gitleaksFail}" <<<"$body"; then echo "leaks found" >&2; exit 1; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "ov"),
    '#!/usr/bin/env bash\necho "$*" >> "$HOME/ov.log"\n' +
      'if [ -f "$HOME/ov_fail_left" ]; then n=$(cat "$HOME/ov_fail_left"); if [ "$n" -gt 0 ]; then echo $((n-1)) > "$HOME/ov_fail_left"; ' +
      'echo "ov write $2" >&2; echo "│ [CONFLICT] resource is busy and cannot be written now: $2" >&2; exit 1; fi; fi\nexit 0\n',
    { mode: 0o755 },
  );
  if (ovFailCalls > 0) writeFileSync(join(home, "ov_fail_left"), String(ovFailCalls));
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ORCHESTRA_HOME: orch, ORCH_STATE: state, KB_RETRY_DELAY: "0" };
  const run = (...args) => spawnSync(kb, args, { cwd: orch, env, encoding: "utf8" });
  const file = (name, content) => writeFileSync(join(orch, name), content);
  const ovLog = () => {
    try {
      return readFileSync(join(home, "ov.log"), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  return { dir, home, orch, run, file, ovLog };
}

test("kb sync writes changed files, records their hashes, and skips unchanged ones", (t) => {
  const { run, file, ovLog } = fixture(t);
  file("AGENTS.md", "root\n");
  file("harness/research/note.md", "note\n");
  const r = run("sync");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /kb: 2 documents updated/);
  const log = ovLog();
  assert.equal(log.length, 2);
  assert.ok(
    log.some((l) => l.includes("write viking://resources/orchestra/AGENTS.md --from-file AGENTS.md --mode replace")),
    log.join("\n"),
  );
  assert.ok(
    log.some((l) => l.includes("write viking://resources/orchestra/harness/research/note.md --from-file harness/research/note.md --mode replace")),
    log.join("\n"),
  );
  const again = run("sync");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /kb: 0 documents updated/);
  assert.equal(ovLog().length, 2, "unchanged files are not written again");
});

test("kb sync names the file gitleaks rejects and does not sync it", (t) => {
  const { run, file, ovLog } = fixture(t, { gitleaksFail: "SECRET" });
  file("AGENTS.md", "SECRET token here\n");
  file("harness/research/note.md", "ok\n");
  const r = run("sync");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /kb: AGENTS\.md looks like it contains a secret, or gitleaks failed; not saved/);
  assert.match(r.stdout, /kb: 1 documents updated/);
  assert.ok(
    ovLog().every((l) => !l.includes("AGENTS.md")),
    ovLog().join("\n"),
  );
});

test("kb sync retries a transient OpenViking conflict instead of dropping the file", (t) => {
  const { run, file, ovLog } = fixture(t, { ovFailCalls: 2 });
  file("AGENTS.md", "root\n");
  const r = run("sync");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /kb: 1 documents updated/);
  assert.doesNotMatch(r.stderr, /write failed/);
  assert.equal(ovLog().length, 3, "replace + create failed once, then replace succeeded");
});

test("kb sync reports a permanent write failure and exits 1", (t) => {
  const { run, file, ovLog } = fixture(t, { ovFailCalls: 6 });
  file("AGENTS.md", "root\n");
  const r = run("sync");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /kb: write failed for viking:\/\/resources\/orchestra\/AGENTS\.md/);
  assert.match(r.stdout, /kb: 0 documents updated/);
  assert.match(r.stderr, /kb: 1 documents failed/);
  assert.equal(ovLog().length, 6, "3 attempts x replace+create");
});

test("kb add names the note when gitleaks rejects it", (t) => {
  const { dir, run, ovLog } = fixture(t, { gitleaksFail: "SECRET" });
  const src = join(dir, "secret.txt");
  writeFileSync(src, "SECRET value\n");
  const r = run("add", "My note", src);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /kb: the note looks like it contains a secret, or gitleaks failed; not saved/);
  assert.equal(ovLog().length, 0);
});
