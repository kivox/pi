import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "outbox-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.ORCHESTRA_HOME = join(root, "home");
process.env.ORCH_STATE = join(root, "state");
mkdirSync(process.env.ORCHESTRA_HOME);
writeFileSync(join(root, "home/projects.json"), JSON.stringify({ orchestrators: { a: {}, b: {} } }));
const { sendable, attachment, toOutbox } = await import("../lib/home.mjs");
const { createCore } = await import("../daemon/core.mjs");
const dir = join(root, "state/outbox");
function queue(...channels) {
  const core = createCore();
  for (const c of channels) core.addChannel(c);
  let drain;
  core.every = (_, run, name) => {
    if (name === "outbox") drain = run;
  };
  core.start();
  return async () => {
    drain();
    await new Promise((resolve) => setImmediate(resolve));
  };
}
test("attachments exclude private files, FIFOs, direct writes and swapped links", async () => {
  const seen = [];
  const drain = queue({ name: "fake", say: async (...args) => seen.push(args) });
  for (const folder of ["home", "state/runs", "state/results", ".claude-old", ".codex-1", ".kube"]) {
    mkdirSync(join(root, folder), { recursive: true });
    const file = join(root, folder, "example.txt");
    writeFileSync(file, "fixture");
    assert.throws(() => sendable(file));
  }
  const env = join(root, ".env.txt");
  writeFileSync(env, "fixture");
  assert.throws(() => sendable(env));
  const fifo = join(root, "pipe.txt");
  execFileSync("mkfifo", [fifo]);
  assert.throws(() => sendable(fifo));
  const file = join(root, "ok.txt");
  writeFileSync(file, "ok");
  assert.equal(attachment(file).toString(), "ok");
  const item = { kind: "say", agent: "a", text: "hey", files: [file] };
  toOutbox(item);
  rmSync(file);
  symlinkSync(env, file);
  writeFileSync(join(dir, "direct.json"), JSON.stringify({ ...item, files: [env] }));
  await drain();
  assert.deepEqual(seen, []);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith(".failed")).length, 2);
});

test("route retries back off without replaying previous replies or blocking other agents", async (t) => {
  const calls = [];
  const drain = queue({
    name: "fake",
    async say(_agent, _text, { replyTo }) {
      calls.push(replyTo);
      if (replyTo === 2 && calls.filter((x) => x === 2).length === 1) throw Error("offline"); // once; the retry lands
    },
  });
  const turn = (agent, ...ids) => ({ kind: "turn", agent, text: "test", routes: ids.map((id) => ({ via: "fake", id })) });
  // Several routes to the SAME channel coalesce to one reply, to the NEWEST message (card #183);
  // a different agent is not a duplicate.
  toOutbox(turn("a", 1, 2));
  toOutbox(turn("b", 3));
  await drain();
  await drain();
  // 1 and 2 coalesce to the newest (2); its first send fails offline, so it stays undelivered until the
  // retry succeeds — the failed post is not lost (the review's finding 2).
  assert.deepEqual(calls.sort(), [2, 3]);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60000);
  await drain();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(calls, [2, 3, 2]); // the retry redelivers only the failed route, once
});
const { create } = await import("../daemon/channels/telegram.mjs");
function telegram() {
  return create({ ...createCore(), secret: () => "fixture" }, { quiet: false });
}
test("Telegram retries only the failed upload and retires permanent errors", async (t) => {
  const sent = [];
  const drain = queue(telegram());
  const files = ["one.txt", "two.txt"].map((f) => join(root, f));
  for (const f of files) writeFileSync(f, "fixture");
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    sent.push(opts.body.get?.("document").name ?? "text");
    return {
      json: async () =>
        sent.length === 3
          ? { ok: false, error_code: 503 }
          : sent.length === 4
            ? { ok: false, error_code: 400 }
            : { ok: true, result: { message_id: sent.length } },
    };
  });
  toOutbox({ kind: "say", agent: "a", text: "x".repeat(1100), files });
  await drain();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60000);
  await drain();
  assert.deepEqual(sent, ["text", "one.txt", "two.txt", "two.txt"]);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".json")));
});
test("Telegram caps a long retry_after", async (t) => {
  const waits = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    waits.push(ms);
    fn();
  });
  t.mock.method(globalThis, "fetch", async () => ({
    json: async () => (waits.length ? { ok: true, result: { message_id: 5 } } : { ok: false, error_code: 429, parameters: { retry_after: 86400 } }),
  }));
  await telegram().say("a", "hi");
  assert.deepEqual(waits, [30000]);
});

test("a slow upload does not hold up a later poll for another agent", async () => {
  const seen = [];
  const slow = Promise.withResolvers();
  const drain = queue({
    name: "fake",
    async say(agent) {
      seen.push(agent);
      if (agent === "a") await slow.promise;
    },
  });
  toOutbox({ agent: "a", kind: "say", text: "slow" });
  await drain();
  toOutbox({ agent: "b", kind: "say", text: "ready" });
  await drain();
  slow.resolve();
  assert.deepEqual(seen, ["a", "b"]);
});

test("outbox and logs hide credentials before persistence or delivery", async (t) => {
  const value = `cfut_${"demo9".repeat(6)}`;
  const { log } = await import("../daemon/core.mjs");
  const lines = [];
  t.mock.method(console, "log", (...parts) => lines.push(parts.join(" ")));
  log("error", value);
  assert.deepEqual(lines, ["error [hidden]"]);
  mkdirSync(dir, { recursive: true });
  const before = new Set(readdirSync(dir));
  for (const options of [[value], value]) {
    toOutbox({ kind: "ask", agent: "a", text: value, options });
  }
  const added = readdirSync(dir).filter((name) => !before.has(name));
  assert.equal(added.length, 2);
  for (const name of added) {
    const payload = readFileSync(join(dir, name), "utf8");
    assert.ok(!payload.includes(value));
    assert.equal(JSON.parse(payload).text, "[hidden]");
  }
});
