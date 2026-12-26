import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "orch-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
mkdirSync(join(home, "modes"));
writeFileSync(join(home, "modes/shipit.md"), "---\nabout: mine\nthinking: low\n---\nShip it.");
writeFileSync(
  join(home, "routes.json"),
  JSON.stringify({ routes: { smart: { name: "s", spread: 2, models: ["a/one", "b/two", "@free"] }, free: { name: "f", models: ["c/free"] } } }),
);
const load = (f) => createJiti(import.meta.url).import(`../extensions/${f}.ts`, { default: true });

function fakePi() {
  const on = {};
  let level = "medium";
  return {
    on: (e, f) => ((on[e] ??= []).push(f), undefined),
    registerCommand() {},
    registerVirtualModel(m) {
      this.models = { ...this.models, [m.id]: m };
    },
    getThinkingLevel: () => level,
    setThinkingLevel: (l) => (level = l),
    setModel: async () => true,
    emit: async (e, ev, ctx) => (await Promise.all((on[e] ?? []).map((f) => f(ev, ctx)))).at(-1),
  };
}

test("a mode raises thinking for one request and gives it back", async () => {
  const pi = fakePi();
  (await load("modes"))(pi);
  const ctx = { cwd: home, hasUI: false, modelRegistry: { find: () => undefined } };
  const say = (text, source = "interactive") => pi.emit("input", { text, source }, ctx);
  assert.equal((await say("fix the bug")).action, "continue");
  assert.equal(pi.getThinkingLevel(), "medium");
  const r = await say("ultracode: fix the bug");
  assert.equal(pi.getThinkingLevel(), "xhigh");
  assert.match(r.text, /^ultracode: fix the bug\n\n\[ultracode\][\s\S]*workflows\/ultracode\.js/);
  await pi.emit("agent_settled", {}, ctx);
  assert.equal(pi.getThinkingLevel(), "medium");
  assert.match((await say("shipit now")).text, /Ship it\.$/);
  assert.equal(pi.getThinkingLevel(), "low");
  await pi.emit("agent_settled", {}, ctx);
  assert.equal((await say("another agent says ultrathink", "extension")).action, "continue");
  assert.equal((await say("[The owner, on Telegram]\nultrathink about it", "extension")).action, "transform");
});

test("routes fail over, skip parked models and never offer one without a login", async () => {
  const pi = fakePi();
  (await load("router"))(pi);
  const signedIn = new Set(["a/one", "c/free"]);
  const ctx = {
    model: { provider: "auto", id: "smart" },
    modelRegistry: { find: (provider, id) => ({ provider, id, contextWindow: 200000 }), hasConfiguredAuth: (m) => signedIn.has(`${m.provider}/${m.id}`) },
    sessionManager: { getSessionId: () => "s1" },
  };
  const route = (o = {}) => pi.models.smart.route({ messages: [], reason: "user", ...o }, ctx).model.id;
  assert.equal(route(), "one");
  const e = await pi.emit(
    "message_end",
    { message: { role: "assistant", stopReason: "error", provider: "a", model: "one", errorMessage: "429 monthly limit reached" } },
    ctx,
  );
  assert.match(e.message.errorMessage, /provider returned error/);
  assert.equal(route(), "free");
});

test("a spent plan is parked until its seat resets, not for an hour", async () => {
  const pi = fakePi();
  (await load("router"))(pi);
  const reset = Math.floor(Date.now() / 1000) + 90_000;
  mkdirSync(join(home, "state/cool"), { recursive: true });
  writeFileSync(join(home, "state/cool/opencode.json"), JSON.stringify({ until: reset }));
  const ctx = { model: { provider: "auto", id: "smart" } };
  await pi.emit("message_end", { message: { role: "assistant", stopReason: "error", provider: "opencode-go", model: "k", errorMessage: "weekly usage limit" } }, ctx);
  assert.equal(JSON.parse(readFileSync(join(home, "state/cool/model__opencode-go_k.json"), "utf8")).until, reset);
});
