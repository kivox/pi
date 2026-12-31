import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const seatBin = join(root, "bin", "seat");

function setup(seats) {
  const dir = fs.mkdtempSync(join(tmpdir(), "seat-test-"));
  const home = join(dir, "orchestra");
  const state = join(dir, "state");
  const cwd = join(dir, "work");
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  fs.writeFileSync(join(home, "seats.json"), JSON.stringify({ limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 }, seats }));
  const env = { ...process.env, ORCHESTRA_HOME: home, ORCH_STATE: state, SEAT_DEPTH: "0" };
  return { dir, home, state, cwd, env };
}

function runSeat(t, seat, args = ["--class", "research", "--mode", "read"]) {
  return spawnSync(process.execPath, [seatBin, "run", "--seat", seat, "--cwd", t.cwd, ...args, "echo hi"], {
    env: t.env,
    encoding: "utf8",
    timeout: 60000,
  });
}
function runClass(t, args = []) {
  return spawnSync(process.execPath, [seatBin, "run", "--cwd", t.cwd, "--class", "research", "--mode", "read", ...args, "echo hi"], {
    env: t.env,
    encoding: "utf8",
    timeout: 60000,
  });
}

const ledger = (t) => fs.readFileSync(join(t.state, "runs.jsonl"), "utf8").trim().split("\n").map(JSON.parse);

test("claude seat records its cost and token usage", () => {
  const t = setup({ claude1: { vendor: "anthropic", kind: "claude", bin: "", account: "c1", max: 1, classes: { research: { rank: 1 } } } });
  const bin = join(t.dir, "fake-claude");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'EOF'\n{"type":"result","subtype":"success","is_error":false,"result":"claude answer","session_id":"claude-sess-1","total_cost_usd":0.0123,"num_turns":2,"usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":40,"cache_creation_input_tokens":5},"modelUsage":{"claude-sonnet-5-5":{"inputTokens":100}}}\nEOF\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { claude1: { vendor: "anthropic", kind: "claude", bin, account: "c1", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runSeat(t, "claude1");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /claude answer/);
  const [row] = ledger(t);
  assert.equal(row.outcome, "ok");
  assert.equal(row.session, "claude-sess-1");
  assert.deepEqual(row.usage, {
    costUsd: 0.0123,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 40,
    cacheWriteTokens: 5,
    turns: 2,
  });
});

test("codex seat records its thread id and token usage", () => {
  const t = setup({});
  const bin = join(t.dir, "fake-codex");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env bash\nout=""\nwhile [[ $# -gt 0 ]]; do\n  if [[ $1 == -o ]]; then out=$2; shift 2; else shift; fi\ndone\ncat >/dev/null\necho '{"type":"thread.started","thread_id":"thread-1"}'\necho '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":50,"reasoning_output_tokens":10}}'\nprintf 'codex answer' > "$out"\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { codex1: { vendor: "openai", kind: "codex", bin, account: "c1", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runSeat(t, "codex1");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /codex answer/);
  const [row] = ledger(t);
  assert.equal(row.outcome, "ok");
  assert.equal(row.session, "thread-1");
  assert.deepEqual(row.usage, { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningOutputTokens: 10 });
});

test("an ACP seat takes allow_once (not allow_always) and records usage_update", () => {
  const t = setup({});
  const bin = join(t.dir, "fake-acp.mjs");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
let nextId = 1000;
const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const call = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, capabilities: {}, agentInfo: { name: "fake-acp", version: "1" } } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-sess-1", models: { availableModels: [{ modelId: "m1" }] }, modes: { availableModes: [{ id: "auto" }] } } });
  if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "usage_update", used: 1234, size: 200000, cost: { amount: 0.02, currency: "USD" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp answer" } } } });
    const result = await call("session/request_permission", { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc1", title: "Read file", kind: "read", status: "pending", locations: [{ path: "inside.txt" }] }, options: [{ optionId: "opt-allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "opt-allow-always", name: "Allow always", kind: "allow_always" }] });
    fs.writeFileSync(process.env.SEAT_TEST_OUT, JSON.stringify(result));
    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { acp1: { vendor: "test", kind: "acp", bin, args: ["acp"], account: "a1", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const out = join(t.state, "runs", "permission.json");
  t.env.SEAT_TEST_OUT = out;
  const r = runSeat(t, "acp1");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /acp answer/);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), { outcome: { outcome: "selected", optionId: "opt-allow-once" } });
  const [row] = ledger(t);
  assert.equal(row.outcome, "ok");
  assert.equal(row.session, "acp-sess-1");
  assert.deepEqual(row.usage, { contextUsed: 1234, contextSize: 200000, cost: { amount: 0.02, currency: "USD" } });
});

test("a limit on one seat cools every seat of the same account, but not other accounts", () => {
  const t = setup({});
  const fail = join(t.dir, "limit-out");
  fs.writeFileSync(fail, `#!/usr/bin/env bash\nprintf '%s' "You've reached your plan's included-usage limit; try again in 2 hours" >&2\nexit 1\n`, {
    mode: 0o755,
  });
  const ok = join(t.dir, "ok-out");
  fs.writeFileSync(ok, `#!/usr/bin/env bash\necho answer from q1\n`, { mode: 0o755 });
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: {
        p1: { vendor: "v", kind: "print", bin: fail, account: "shared-plan", max: 1, classes: { research: { rank: 1 } } },
        p2: { vendor: "v", kind: "print", bin: ok, account: "shared-plan", max: 1, classes: { research: { rank: 2 } } },
        q1: { vendor: "w", kind: "print", bin: ok, account: "other-plan", max: 1, classes: { research: { rank: 3 } } },
      },
    }),
  );
  const r = runClass(t);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /answer from q1/);
  const cool = (id) => JSON.parse(fs.readFileSync(join(t.state, "cool", `${id}.json`), "utf8"));
  for (const id of ["p1", "p2"]) {
    const c = cool(id);
    assert.ok(c.until > Date.now() / 1000, `${id} cooled until the future`);
    assert.match(c.reason, /limit/);
  }
  assert.ok(!fs.existsSync(join(t.state, "cool", "q1.json")), "a different account is untouched");
  const rows = ledger(t);
  assert.equal(rows.find((x) => x.seat === "p1").outcome, "limited");
});

test("a limit naming a model family, without a pin, stays on the seat that hit it", () => {
  // Regression (review finding 1): the LIMIT match fragment is "usage limit" and loses the
  // word "opus". Model scope must be decided from the FULL error text, or this test parks
  // the sibling. Fails if the family regex is deleted from coolShared.
  const t = setup({});
  const fail = join(t.dir, "opus-out");
  fs.writeFileSync(fail, `#!/usr/bin/env bash\nprintf '%s' "weekly opus usage limit used up; try again in 2 hours" >&2\nexit 1\n`, { mode: 0o755 });
  const ok = join(t.dir, "ok-out");
  fs.writeFileSync(ok, `#!/usr/bin/env bash\necho answer from s2\n`, { mode: 0o755 });
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: {
        s1: { vendor: "anthropic", kind: "print", bin: fail, account: "claude-a", max: 1, classes: { research: { rank: 1 } } },
        s2: { vendor: "anthropic", kind: "print", bin: ok, account: "claude-a", max: 1, classes: { research: { rank: 2 } } },
      },
    }),
  );
  const r = runClass(t); // no --model pin: the family word alone must keep the fan-out off
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /answer from s2/);
  assert.ok(fs.existsSync(join(t.state, "cool", "s1.json")), "the seat that hit the opus limit is cooled");
  assert.ok(!fs.existsSync(join(t.state, "cool", "s2.json")), "the sibling keeps running other models");
});

test("an explicit --model pin keeps an unparsed limit seat-local even without a family word", () => {
  // A class-default model must NOT disable fan-out (review finding 2): the pin flag comes
  // from o.model only, never from cls.model. This run pins a model explicitly.
  const t = setup({});
  const fail = join(t.dir, "limit-out");
  fs.writeFileSync(fail, `#!/usr/bin/env bash\nprintf '%s' "usage limit reached; try again later" >&2\nexit 1\n`, { mode: 0o755 });
  const ok = join(t.dir, "ok-out");
  fs.writeFileSync(ok, `#!/usr/bin/env bash\necho answer from s2\n`, { mode: 0o755 });
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: {
        s1: { vendor: "v", kind: "print", bin: fail, account: "shared", max: 1, classes: { research: { rank: 1 } } },
        s2: { vendor: "v", kind: "print", bin: ok, account: "shared", max: 1, classes: { research: { rank: 2 } } },
      },
    }),
  );
  const r = runClass(t, ["--model", "special-model"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /answer from s2/);
  assert.ok(fs.existsSync(join(t.state, "cool", "s1.json")), "the pinned run is cooled");
  assert.ok(!fs.existsSync(join(t.state, "cool", "s2.json")), "a model-pinned limit is not account-wide");
});

test("a limit with a parsed reset cools the account until that reset", () => {
  // goose/z.ai wording: "frees up again in 48m39s" must be parsed (review finding 3),
  // so the account parks until the real reset, not the blind 30 minutes.
  const t = setup({});
  const fail = join(t.dir, "frees-out");
  fs.writeFileSync(fail, `#!/usr/bin/env bash\nprintf '%s' "rate limit: your allowance frees up again in 5m30s" >&2\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { f1: { vendor: "v", kind: "print", bin: fail, account: "shared", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runClass(t);
  assert.equal(r.status, 75, r.stderr); // no sibling left to answer
  const c = JSON.parse(fs.readFileSync(join(t.state, "cool", "f1.json"), "utf8"));
  const delta = c.until - Date.now() / 1000;
  assert.ok(delta > 300 && delta < 340, `parked until the parsed reset (~330s), got ${delta}s`);
  assert.doesNotMatch(c.reason, /reset unknown/);
});

test("a Claude weekly limit with a dated clock reset cools until that reset", () => {
  // Claude Code prints: "You've hit your weekly limit · resets Jan 3, 2027, 2pm (Europe/London) · out of usage credits".
  // The wall-clock time with date and IANA zone must become the real epoch, not the blind 30 minutes.
  const t = setup({});
  const fail = join(t.dir, "claude-weekly");
  fs.writeFileSync(
    fail,
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'EOF'\n{"type":"result","subtype":"error_during_execution","is_error":true,"result":"You've hit your weekly limit · resets Jan 3, 2099, 2pm (Europe/London) · out of usage credits"}\nEOF\nexit 1\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { claude1: { vendor: "anthropic", kind: "claude", bin: fail, account: "claude-plan", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runSeat(t, "claude1");
  assert.equal(r.status, 75, r.stderr);
  const c = JSON.parse(fs.readFileSync(join(t.state, "cool", "claude1.json"), "utf8"));
  assert.equal(c.until, Date.UTC(2099, 0, 3, 14, 0, 0) / 1000, "cooled until 2pm Europe/London on Jan 3 2099");
  assert.doesNotMatch(c.reason, /reset unknown/);
  assert.match(c.reason, /hit your weekly limit/);
});

test("a Claude 5-hour limit with a clock-only reset cools until the next occurrence of that time", () => {
  const t = setup({});
  const fail = join(t.dir, "claude-5h");
  fs.writeFileSync(
    fail,
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'EOF'\n{"type":"result","subtype":"error_during_execution","is_error":true,"result":"You've hit your 5-hour limit · resets 4:10pm (Europe/London) · out of usage credits"}\nEOF\nexit 1\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { claude1: { vendor: "anthropic", kind: "claude", bin: fail, account: "claude-plan", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runSeat(t, "claude1");
  assert.equal(r.status, 75, r.stderr);
  const c = JSON.parse(fs.readFileSync(join(t.state, "cool", "claude1.json"), "utf8"));
  const delta = c.until - Date.now() / 1000;
  assert.ok(delta > 0 && delta <= 24 * 3600, `cooled until the next 4:10pm Europe/London (delta ${delta}s)`);
  const london = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    new Date(c.until * 1000),
  );
  assert.equal(london, "16:10");
  assert.doesNotMatch(c.reason, /reset unknown/);
});

test("codex token refresh failure is classified as signed out", () => {
  const t = setup({});
  const fail = join(t.dir, "codex-auth");
  fs.writeFileSync(
    fail,
    `#!/usr/bin/env bash\nprintf '%s' "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again." >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { c1: { vendor: "openai", kind: "print", bin: fail, account: "codex-a", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const r = runSeat(t, "c1");
  assert.equal(r.status, 75, r.stderr);
  const c = JSON.parse(fs.readFileSync(join(t.state, "cool", "c1.json"), "utf8"));
  assert.equal(c.reason, "signed out");
  assert.ok(c.until > Date.now() / 1000 + 5 * 3600, "cooled for 6 hours");
  assert.equal(ledger(t)[0].outcome, "auth");
});

test("read-mode jail keeps zcode and goose state writable and secrets hidden", () => {
  const src = fs.readFileSync(seatBin, "utf8");
  const rw = /const RW = \[(.*)\];/.exec(src)?.[1];
  assert.ok(rw, "RW list found in bin/seat");
  for (const dir of ['".zcode"', '".config/goose"', '".local/share/goose"']) {
    assert.ok(rw.includes(dir), `RW contains ${dir}`);
  }
  const hide = /const HIDE = \[(.*)\];/.exec(src)?.[1];
  for (const secret of ['".ssh"', '".gnupg"', '".aws"', '"ops/secrets"']) assert.ok(hide.includes(secret), `HIDE contains ${secret}`);
  if (fs.existsSync("/usr/bin/bwrap") || fs.existsSync("/usr/local/bin/bwrap")) {
    // Hermetic: a fake HOME, so the probe touches nothing real. The jail resolves
    // RW and HIDE paths against this HOME.
    const fakeHome = fs.mkdtempSync(join(tmpdir(), "seat-jail-home-"));
    for (const d of [".zcode", ".config/goose", ".local/share/goose", ".ssh"]) fs.mkdirSync(join(fakeHome, d), { recursive: true });
    fs.writeFileSync(join(fakeHome, ".ssh", "id_rsa"), "SECRET", { mode: 0o600 });
    const t = setup({});
    t.env.HOME = fakeHome;
    const bin = join(t.dir, "rw-probe");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env bash\ntouch "$HOME/.zcode/p" && touch "$HOME/.config/goose/p" && touch "$HOME/.local/share/goose/p" && echo RW_OK\n[ -e "$HOME/.ssh/id_rsa" ] && echo SECRET_VISIBLE || echo SECRET_HIDDEN\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      join(t.home, "seats.json"),
      JSON.stringify({
        limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
        seats: { j1: { vendor: "test", kind: "print", bin, account: "j1", max: 1, classes: { research: { rank: 1 } } } },
      }),
    );
    const r = runSeat(t, "j1", ["--class", "research", "--mode", "read"]);
    assert.match(r.stdout, /RW_OK/, "zcode and goose state dirs are writable");
    assert.match(r.stdout, /SECRET_HIDDEN/, ".ssh stays hidden in the jail");
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("read mode refuses hc commands and allows a plain command", () => {
  const t = setup({});
  const bin = join(t.dir, "fake-acp.mjs");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
let nextId = 1000;
const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const call = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
const opts = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
  { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
];
const ask = (toolCallId, title, command) => call("session/request_permission", { sessionId: "acp-sess-1", toolCall: { toolCallId, title, kind: "execute", rawInput: { command }, status: "pending" }, options: opts });
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, capabilities: {}, agentInfo: { name: "fake-acp", version: "1" } } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-sess-1", models: { availableModels: [{ modelId: "m1" }] }, modes: { availableModes: [{ id: "auto" }] } } });
  if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const killed = await ask("tc1", "hc kill t1", "hc kill t1");
    const ran = await ask("tc2", "hc run t1 ls", "hc run t1 ls");
    const plain = await ask("tc3", "ls", "ls -la");
    fs.writeFileSync(process.env.SEAT_TEST_OUT, JSON.stringify({ killed, ran, plain }));
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp answer" } } } });
    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(t.home, "seats.json"),
    JSON.stringify({
      limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
      seats: { acp1: { vendor: "test", kind: "acp", bin, args: ["acp"], account: "a1", max: 1, classes: { research: { rank: 1 } } } },
    }),
  );
  const out = join(t.state, "runs", "hc-permissions.json");
  t.env.SEAT_TEST_OUT = out;
  const r = runSeat(t, "acp1");
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(fs.readFileSync(out, "utf8"));
  const rejected = { outcome: { outcome: "selected", optionId: "reject-once" } };
  const allowed = { outcome: { outcome: "selected", optionId: "allow-once" } };
  assert.deepEqual(got.killed, rejected, "hc kill is refused in read mode");
  assert.deepEqual(got.ran, rejected, "hc run is refused in read mode");
  assert.deepEqual(got.plain, allowed, "a plain command is allowed in read mode");
});
