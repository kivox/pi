// Hard spend guard for the auto/* router (#269): metered models are refused unless owner-approved
// with a daily USD cap in STATE/metered-allow.json; providers absent from routes.json "plans" count
// as metered (unknown price → metered). Tested with a fake registry — no paid calls are made.
//
// Note: ORCHESTRA_HOME/ORCH_STATE are pinned once (lib/home.mjs evaluates them at import time),
// then routes.json and STATE files are rewritten per test.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createJiti from "jiti";

const home = mkdtempSync(join(tmpdir(), "router-spend-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
// lib/home.mjs freezes HOME/STATE at import time: import it now, with this test's env, before
// jiti loads the router (jiti's loader does not see the env otherwise).
await import("../lib/home.mjs");

const today = () => new Date().toISOString().slice(0, 10);

const baseModels = {
  "metered/m": { provider: "metered", id: "m", cost: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 0 }, contextWindow: 272_000 },
  "metered/m2": { provider: "metered", id: "m2", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  "plan/p": { provider: "plan", id: "p", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  "price/p": { provider: "price", id: "p", cost: { input: 5, output: 5 }, contextWindow: 272_000 },
};

const routes = (models) => ({
  spendCapUsd: 10,
  plans: { metered: "metered", plan: "plan", free: "free" },
  routes: { smart: { name: "t", models } },
  alias: {}, ignore: [],
});

const cleanState = (state) => {
  for (const f of readdirSync(state)) rmIfExists(join(state, f));
  mkdirSync(join(state, "cool"), { recursive: true });
  mkdirSync(join(state, "outbox"), { recursive: true });
};
const rmIfExists = (p) => {
  try { rmSync(p, { recursive: true, force: true }); } catch {}
};
const install = async (state, models, allow) => {
  mkdirSync(state, { recursive: true });
  cleanState(state);
  writeFileSync(join(home, "routes.json"), JSON.stringify(routes(models)));
  writeFileSync(join(state, "metered-allow.json"), JSON.stringify(allow ?? []));
  const load = createJiti(import.meta.url);
  const mod = await load("../extensions/router.ts");
  const defs = [];
  const pi = { registerVirtualModel: (d) => defs.push(d), on: () => {} };
  mod.default(pi);
  return defs[defs.length - 1];
};

const ctx = () => ({
  sessionManager: { getSessionId: () => "s1" },
  modelRegistry: {
    find: (pr, id) => baseModels[`${pr}/${id}`] ?? null,
    hasConfiguredAuth: () => true,
    getAvailableSnapshot: () => Object.values(baseModels),
  },
});
const req = { model: { provider: "auto", id: "smart" }, thinkingLevel: "off", reason: "user", messages: [{ role: "user", content: "hello" }] };
// All tests share one STATE dir (HOME/STATE are module-level constants): serialize them.
let gate = Promise.resolve();
const serial = (fn) => { gate = gate.then(fn); return gate; };

test("default: metered models are refused, plan model wins, nothing tracked", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], []);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p");
    assert.equal(res.model.provider, "plan");
    assert.equal(res.state.key, "plan/p");
    assert.equal(readdirSync(state).filter((f) => f.startsWith("spend")).length, 0);
  });
});

test("allowlisted metered model under both caps is routed and spend is counted live", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "m");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.day, today());
    assert.ok(spend.usd > 0);
    assert.equal(spend.byModel["metered/m"], spend.usd);
    const res2 = await def.route(req, ctx());
    const spend2 = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.ok(spend2.usd > spend.usd);
    assert.equal(spend2.byModel["metered/m"], spend2.usd);
  });
});

test("global cap reached: metered refused, provider parked, owner told, plan fallback used", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    const before = readdirSync(join(state, "outbox")).sort();
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p");
    const cool = readFileSync(join(state, "cool", "model__metered_m.json"), "utf8");
    const parkedUntil = JSON.parse(cool).until;
    assert.ok(parkedUntil > Math.floor(Date.now() / 1000));
    assert.ok(parkedUntil > Math.floor(Date.now() / 1000) + 1000, "metered_m is parked until midnight UTC, not just 60 s");
    const refusals = readFileSync(join(state, "spend-refusals.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    const mine = refusals.find((r) => r.model === "metered/m");
    assert.ok(mine, "a cap-reached refusal for metered/m was logged");
    assert.equal(mine.reason, "cap-reached");
    assert.ok(mine.estUsd > 0, "the refusal records the estimated spend");
    const after = readdirSync(join(state, "outbox")).sort();
    assert.ok(after.some((f) => !before.includes(f)), "an outbox message was written");
  });
});

test("per-entry cap reached: refused even when global cap has room", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 0.0001 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 0, byModel: { "metered/m": 0.0002 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p");
  });
});

test("new UTC day resets the spend", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: "2020-01-01", usd: 0.5, byModel: {} }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "m");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.day, today());
  });
});

test("unknown price counts as metered: refused by default", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["price/p", "plan/p"], []);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p");
    assert.equal(res.model.provider, "plan"); // price/p and plan/p share id "p"; only the plan is allowlisted
  });
});

test("no plan or free model available: the route stops instead of spending", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "metered/m2"], [{ key: "metered/m", capUsd: 5 }, { key: "metered/m2", capUsd: 5 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    await assert.rejects(() => def.route(req, ctx()), /daily metered spend cap/);
  });
});

test("retry path still enforces the cap: an unparked metered model at the cap is refused, not returned", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    // stale park entry in the recent past: the retry branch must still route through spendGuard
    writeFileSync(join(state, "cool", "model__metered_m.json"), JSON.stringify({ model: "metered/m", until: Math.floor(Date.now() / 1000) - 60, reason: "old", at: 0, fails: 0 }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p");
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m.json"), "utf8"));
    assert.ok(cool.until > Math.floor(Date.now() / 1000) + 1000, "retry-refused metered_m is parked until midnight UTC");
  });
});
