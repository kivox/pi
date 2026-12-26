import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-sess-1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }] }, modes: { availableModes: [{ id: "auto" }] } } });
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
  const db = new DatabaseSync(join(t.state, "ledger.db"), { readOnly: true });
  const result = db.prepare("SELECT model,cost_usd FROM ledger WHERE source='seat'").get();
  db.close();
  assert.deepEqual({ ...result }, { model: "m1", cost_usd: 0.02 });
  assert.deepEqual(row.usage, { contextUsed: 1234, contextSize: 200000, cost: { amount: 0.02, currency: "USD" } });
});
