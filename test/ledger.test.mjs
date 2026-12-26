import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "ledger-"));
after(() => rmSync(home, { recursive: true, force: true }));
const state = join(home, "state");
Object.assign(process.env, { ORCHESTRA_HOME: home, ORCH_STATE: state, ORCH_AGENT: "demo", ORCH_NAME: "demo", SEAT_DEPTH: "0" });
delete process.env.ORCH_TRACE;
delete process.env.ORCH_BOARD;
delete process.env.PI_SUBAGENT_CHILD;
const write = (path, value) => writeFileSync(join(home, path), JSON.stringify(value));
write("projects.json", { orchestrators: { demo: {} } });
write("routes.json", { routes: { test: { models: ["lab/large", "lab/small"] } } });
const { appendLedger, flushLedger, ledgerQueue, trace, rollup } = await import("../lib/ledger.mjs");
const { openBoard } = await import("../lib/board.mjs");
const { toOutbox } = await import("../lib/home.mjs");
const { createCore } = await import("../daemon/core.mjs");
const handlers = {};
let route;
const pi = {
  registerVirtualModel(model) {
    route = model.route;
  },
  events: { on() {} },
  on(event, f) {
    (handlers[event] ??= []).push(f);
  },
};
for (const name of ["orchestrator", "router"]) (await createJiti(import.meta.url).import(`../extensions/${name}.ts`, { default: true }))(pi);
const ctx = {
  modelRegistry: { find: (provider, id) => ({ provider, id, contextWindow: 100000 }), hasConfiguredAuth: () => true },
  sessionManager: { getSessionId: () => "session" },
  model: { provider: "auto" },
};
async function emit(name, e) {
  for (const f of handlers[name]) await f(e, ctx);
}

let id, card;
before(async () => {
  await emit("agent_start", {});
  id = process.env.ORCH_TRACE;
  assert.ok(id);
  const board = openBoard({ me: "demo", notify() {} });
  card = board.add({ title: "fixture" }).card;
  board.close();
  await emit("tool_call", { toolName: "board", toolCallId: "a", input: { id: card.id } });
  await emit("tool_execution_end", { toolCallId: "a", isError: false });
  await emit("tool_call", { toolName: "bash", toolCallId: "b", input: { command: "seat" } });
  const bin = join(home, "fake");
  writeFileSync(
    bin,
    `#!/bin/sh
cat >/dev/null
echo '{"result":"done","modelUsage":{"small":{}},"total_cost_usd":0.1,"usage":{"input_tokens":10,"output_tokens":2},"session_id":"child"}'
`,
    { mode: 0o755 },
  );
  write("seats.json", {
    limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 },
    seats: { one: { vendor: "lab", kind: "claude", bin, account: "test", max: 1, classes: { research: { rank: 1 } } } },
  });
  await flushLedger();
  execFileSync(process.execPath, ["bin/seat", "run", "--seat", "one", "--class", "research", "--cwd", home, "fixture"]);
  await emit("tool_execution_end", { toolCallId: "b", isError: false });
  toOutbox({ kind: "ask", agent: "demo", approve: true, text: "fixture" });
  await emit("agent_end", {
    messages: [{ role: "assistant", provider: "lab", model: "small", stopReason: "stop", usage: { input: 20, output: 4, cost: { total: 0.2 } } }],
  });
  await emit("agent_settled", {});
  assert.equal(process.env.ORCH_TRACE, undefined);
  const core = createCore();
  let drain, question;
  core.every = (_, run, name) => {
    if (name === "outbox") drain = run;
  };
  core.addChannel({
    name: "fixture",
    async ask(q) {
      question = q;
    },
  });
  core.start();
  drain();
  await new Promise((resolve) => setImmediate(resolve));
  write("state/live/demo.json", { up: true, pid: process.pid });
  assert.equal(question.correlation_id, id);
  await core.answer(question.id, { text: "No" });
  process.env.ORCH_TRACE = "retry";
  const message = { role: "assistant", provider: "lab", model: "large", timestamp: 123, stopReason: "error", errorMessage: "429 monthly quota" };
  await emit("message_end", { message });
  await emit("message_end", { message });
  const retry = { reason: "retry", messages: [], failed: { model: { provider: "lab", id: "large" }, message } };
  await route(retry, ctx);
  await route(retry, ctx);
  delete process.env.ORCH_TRACE;
  await flushLedger();
});

test("card, turn, tools, seat result and approval share one trace across processes", () => {
  const rows = trace(id);
  assert.deepEqual(
    rows.map((r) => r.source),
    ["board", "tool", "seat", "tool", "enqueue", "usage", "turn", "ask", "dispatch", "answer"],
  );
  assert.equal(rows[0].card, rows[1].card);
  assert.equal(rows[1].card, card.id);
  assert.equal(rows[1].meta.turn, rows[6].source_id);
  assert.equal(rows[6].session, "session");
  assert.equal(rows[6].actor, "demo");
  assert.equal(rows[2].session, "child");
  assert.equal(rows[2].meta.run, JSON.parse(readFileSync(join(state, "runs.jsonl"), "utf8")).id);
  assert.equal(rows[4].source_id, rows[8].meta.enqueue);
  assert.equal(rows[7].source_id, rows[9].source_id);
});

test("router records quota failover once without retaining provider text", () => {
  assert.deepEqual(
    trace("retry").map((r) => r.meta),
    [{ errorClass: "quota" }],
  );
});

test("replaying every trace event leaves totals unchanged", async () => {
  const before = rollup();
  const events = [...trace(id), ...trace("retry")];
  assert.equal(events.length, 11);
  for (const event of events) appendLedger(event);
  await flushLedger();
  assert.deepEqual(rollup(), before);
});

test("redacts text, nested fields and keys before truncation", async () => {
  const secret = `sk-${"x".repeat(40)}`;
  appendLedger({
    kind: "board",
    source: "board",
    source_id: "private",
    correlation_id: "private",
    actor: secret,
    meta: { [secret]: [secret], long: "a".repeat(3000) },
  });
  await flushLedger();
  const [row] = trace("private");
  assert.equal(row.actor, "[hidden]");
  assert.deepEqual(row.meta["[hidden]"], ["[hidden]"]);
  assert.equal(row.meta.long.length, 2048);
});

test("rollup adds model usage exactly and counts outcomes once", async () => {
  const base = {
    kind: "turn",
    source: "turn",
    model: "fixture",
    project: "alpha",
    provider: "red",
    at: Date.UTC(2024, 0, 1),
    tokens_in: 3,
    tokens_out: 2,
    cost_usd: 0.1,
    ok: true,
  };
  for (const [i, fields] of [{}, {}, { project: "beta" }, { provider: "blue" }, { at: Date.UTC(2024, 0, 2), ok: false }].entries())
    appendLedger({ ...base, ...fields, source_id: `case${i}` });
  appendLedger({ ...base, at: Date.UTC(2024, 0, 2), source: "failover", source_id: "legacy", ok: false, tokens_in: null, tokens_out: null, cost_usd: null });
  await flushLedger();
  assert.deepEqual(
    rollup()
      .filter((r) => r.model === "fixture")
      .map((r) => Object.values(r)),
    [
      ["2024-01-01", "alpha", "blue", "fixture", 3, 2, 0.1, 1, 0, 0],
      ["2024-01-01", "alpha", "red", "fixture", 6, 4, 0.2, 2, 0, 0],
      ["2024-01-01", "beta", "red", "fixture", 3, 2, 0.1, 1, 0, 0],
      ["2024-01-02", "alpha", "red", "fixture", 3, 2, 0.1, 0, 1, 1],
    ],
  );
  const rows = rollup();
  const small = rows.find((r) => r.model === "small");
  assert.deepEqual(
    { ...small },
    {
      day: new Date().toISOString().slice(0, 10),
      project: "demo",
      provider: "lab",
      model: "small",
      tokens_in: 30,
      tokens_out: 6,
      cost_usd: 0.3,
      ok: 2,
      err: 0,
      failovers: 0,
    },
  );
  const large = rows.find((r) => r.model === "large");
  assert.equal(large.err, 0);
  assert.equal(large.failovers, 1);
  const output = execFileSync(process.execPath, ["bin/ledger"], { encoding: "utf8" });
  assert.match(output, /small\s+30\s+6\s+0\.3\s+2\s+0\s+0/);
  if (process.env.LEDGER_SHOW_FIXTURE) console.log(output);
});

test("200 appends return while a slow flush is still pending", async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let finished = false,
    written = 0;
  const queue = ledgerQueue(async (batch) => {
    started.resolve();
    await gate.promise;
    finished = true;
    written += batch.length;
    return [];
  });
  const event = { kind: "tool", source: "tool" };
  queue.appendLedger(event);
  await started.promise;
  for (let i = 0; i < 200; i++) assert.equal(queue.appendLedger({ ...event, source_id: i }), undefined);
  assert.equal(finished, false);
  gate.resolve();
  await queue.flushLedger();
  assert.equal(written, 201);
});

test("failed insert leaves one sanitized sidecar and one fixed diagnostic", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const secret = `sk-${"x".repeat(40)}`;
  appendLedger({ kind: "invalid", source: "tool", source_id: secret, meta: { secret } });
  await flushLedger();
  const dir = join(state, "ledger-dead");
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const data = readFileSync(join(dir, files[0]), "utf8");
  rmSync(join(dir, files[0]));
  assert.ok(!data.includes(secret));
  assert.match(data, /hidden/);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["ledger append failed"]],
  );
});

test("a child consumes its parent once and terminal errors do not imply failover", async () => {
  process.env.ORCH_TRACE = "parent";
  await emit("agent_start", {});
  assert.equal(process.env.ORCH_TRACE, "parent");
  const message = { role: "assistant", provider: "lab", model: "terminal", stopReason: "error", errorMessage: "429 quota" };
  await emit("message_end", { message });
  await emit("agent_end", { messages: [message] });
  await emit("agent_start", {});
  assert.equal(process.env.ORCH_TRACE, "parent");
  await emit("agent_end", { messages: [] });
  await emit("agent_settled", {});
  await emit("agent_start", {});
  assert.match(process.env.ORCH_TRACE, /^[a-f0-9-]{36}$/);
  await emit("agent_end", { messages: [] });
  await flushLedger();
  assert.deepEqual(
    trace("parent").map((r) => r.source),
    ["turn", "turn"],
  );
  const row = rollup().find((r) => r.model === "terminal");
  assert.equal(row.err, 1);
  assert.equal(row.failovers, 0);
});

test("dedupe preserves distinct secrets and long ids across replay", async () => {
  const base = { kind: "tool", source: "tool", correlation_id: "ids" };
  for (const suffix of ["a", "b"]) {
    for (const source_id of [`sk-${suffix.repeat(40)}`, `${"z".repeat(2050)}${suffix}`]) {
      appendLedger({ ...base, source_id });
      appendLedger({ ...base, source_id });
    }
  }
  await flushLedger();
  const events = trace("ids");
  assert.equal(events.length, 4);
  for (const event of events) {
    assert.match(event.source_id, /^sha256:[a-f0-9]{64}$/);
    appendLedger(event);
  }
  await flushLedger();
  assert.equal(trace("ids").length, 4);
});

test("explicit exit saves an unflushed append", () => {
  const dir = join(home, "exit");
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { appendLedger } from "./lib/ledger.mjs";
    appendLedger({kind:"tool",source:"exit",source_id:"one",correlation_id:"exit"});
    process.exit(1);
  `,
    ],
    { env: { ...process.env, ORCH_STATE: dir } },
  );
  assert.equal(child.status, 1);
  const dead = join(dir, "ledger-dead");
  assert.equal(JSON.parse(readFileSync(join(dead, readdirSync(dead)[0]), "utf8")).source_id, "one");
});

test("replaying the same dead letter twice inserts one row", () => {
  const dir = join(state, "ledger-dead");
  mkdirSync(dir, { recursive: true });
  const row = { at: 1, seq: 1, kind: "tool", source: "fixture", source_id: "one", correlation_id: "replayed", meta: "{}" };
  for (let i = 0; i < 2; i++) {
    writeFileSync(join(dir, "fixture.json"), JSON.stringify(row));
    execFileSync(process.execPath, ["bin/ledger", "replay"]);
    assert.ok(!readdirSync(dir).includes("fixture.json"));
  }
  assert.equal(trace("replayed").length, 1);
});

function outbox(channel) {
  const core = createCore();
  let drain;
  core.every = (_, run, name) => {
    if (name === "outbox") drain = run;
  };
  core.addChannel({ name: "fixture", ...channel });
  core.start();
  return async () => {
    drain();
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test("rejected ask records failed dispatch with a 48-bit question id", async () => {
  const drain = outbox({
    async ask() {
      throw new Error("offline");
    },
  });
  toOutbox({ kind: "ask", agent: "demo", text: "fixture" }, "offline");
  await drain();
  await flushLedger();
  const rows = trace("offline");
  assert.match(rows.find((r) => r.source === "ask").source_id, /^[a-f0-9]{12}$/);
  assert.equal(rows.find((r) => r.source === "dispatch").ok, 0);
});

test("transient failure and successful retry get distinct dispatch rows", async () => {
  let first = true;
  const drain = outbox({
    async say() {
      if (first) {
        first = false;
        throw new Error("temporary");
      }
    },
  });
  toOutbox({ kind: "say", agent: "demo", text: "fixture" }, "transient");
  await drain();
  const dir = join(state, "outbox");
  const path = join(
    dir,
    readdirSync(dir).find((name) => name.endsWith(".json")),
  );
  const item = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(item.retryAt);
  writeFileSync(path, JSON.stringify({ ...item, retryAt: 0 }));
  await drain();
  await flushLedger();
  assert.deepEqual(
    trace("transient")
      .filter((r) => r.source === "dispatch")
      .map((r) => r.ok),
    [0, 1],
  );
});

test("temporary AWS keys are redacted", async () => {
  const { redact } = await import("../lib/redact.mjs");
  assert.equal(redact("key ASIA1234567890ABCDEF"), "key [hidden]");
});

test("typed No is an answered approval with the decision preserved", () => {
  const answer = trace(id).find((r) => r.source === "answer");
  assert.equal(answer.ok, 1);
  assert.equal(answer.meta.option, "No");
});

test("redacts HTTP credentials, bearer tokens, standalone JWTs and live keys", async () => {
  const { redact } = await import("../lib/redact.mjs");
  assert.equal(redact("https://user:token@host"), "https://user:[hidden]@host");
  assert.equal(redact("Bearer abc.def"), "Bearer [hidden]");
  assert.equal(redact("eyJabc.eyJxyz.signature"), "[hidden]");
  assert.equal(redact("sk_live_abc123"), "[hidden]");
});

test("a locked ledger leaves the event loop responsive during a real worker flush", async () => {
  const { database } = await import("../lib/ledger.mjs");
  const db = database();
  db.exec("BEGIN IMMEDIATE");
  let finished = false;
  try {
    appendLedger({ kind: "tool", source: "slow", correlation_id: "locked" });
    flushLedger().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(finished, false);
    assert.equal(trace("locked").length, 0);
  } finally {
    db.exec("ROLLBACK");
  }
  await flushLedger();
  assert.equal(trace("locked").length, 1);
});

test("reused tool ids and retry turns stay distinct until settled", async () => {
  await emit("agent_settled", {});
  await emit("agent_start", {});
  const root = process.env.ORCH_TRACE;
  for (let i = 0; i < 2; i++) {
    await emit("tool_call", { toolCallId: "call_0", toolName: "bash", input: { command: "true" } });
    await emit("tool_execution_end", { toolCallId: "call_0" });
  }
  await emit("agent_end", { messages: [] });
  await emit("agent_start", {});
  assert.equal(process.env.ORCH_TRACE, root);
  await emit("agent_end", { messages: [] });
  await emit("agent_settled", {});
  await flushLedger();
  assert.deepEqual(
    trace(root).map((r) => r.source),
    ["tool", "tool", "turn", "turn"],
  );
});

test("rollup counts dead letters and replay warns and drops invalid markers", () => {
  write("state/ledger-dead/bad.json", { invalid: true });
  assert.match(execFileSync(process.execPath, ["bin/ledger", "rollup"], { encoding: "utf8" }), /Dead letters: 1/);
  const result = spawnSync(process.execPath, ["bin/ledger", "replay"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stderr, /dropping invalid/);
  assert.deepEqual(readdirSync(join(state, "ledger-dead")), []);
});

test("home import leaves signal handling unchanged", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `const n=process.listenerCount("SIGTERM"); await import("./lib/home.mjs"); if(process.listenerCount("SIGTERM")!==n) process.exit(1)`,
  ]);
});

test("a limit followed by another seat records failover, queue drains the final attempt", () => {
  const bin = join(home, "limited");
  writeFileSync(bin, "#!/bin/sh\ncat >/dev/null\necho 'usage limit' >&2\nexit 1\n", { mode: 0o755 });
  const seats = {};
  for (const [i, key] of ["first", "second"].entries())
    seats[key] = { vendor: "lab", kind: "claude", bin, account: key, max: 1, classes: { research: { rank: i + 1 } } };
  write("seats.json", { limits: { minFreeMb: 1, maxHostSeats: 8, waitS: 5 }, seats });
  const result = execFileSync(process.execPath, ["bin/seat", "run", "--queue", "--class", "research", "--cwd", home, "prompt"], {
    env: { ...process.env, ORCH_TRACE: "limited" },
    encoding: "utf8",
  });
  assert.match(result, /queued as/);
  assert.deepEqual(
    trace("limited").map((r) => [r.kind, r.ok]),
    [
      ["seat", 0],
      ["failover", 0],
      ["seat", 0],
    ],
  );
  assert.deepEqual(readdirSync(join(state, "ledger-dead")), []);
});

test("trace sorts late arrivals by timestamp and breaks ties by id", async () => {
  for (const at of [2, 1, 1]) appendLedger({ at, kind: "tool", source: "order", correlation_id: "order" });
  await flushLedger();
  const rows = trace("order");
  assert.deepEqual(
    rows.map((r) => r.at),
    [1, 1, 2],
  );
  assert.ok(rows[0].id < rows[1].id);
});
