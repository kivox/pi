// Concurrency guard for the hard metered spend cap (#269): with room for exactly one
// estimate under the per-model cap, concurrent calls converge to one spend and one
// refusal; with the daily cap exhausted, all calls refuse without touching spend.json.
// Runs in its own process: ORCH_STATE is pinned before the router loads.
// Each test uses its own provider ("metered"/"metered2") so parking in one cannot leak
// into the other (parkProvider parks every model of a provider).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "router-concurrency-"));
const state = join(home, "state"); // STATE is resolved once at first import: shared
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = state;
process.env.SPEND_CAP_USD = "30000";
await import("../lib/home.mjs");

const meterCost = (cost, inputTokens) => {
  if (!cost) return 0;
  const out = inputTokens;
  return Math.max(0, (Number(cost.input ?? 0) * inputTokens + Number(cost.output ?? 0) * out) / 1e6);
};
// $1 per 1k tokens each way: a 12k-token prompt (needOf's floor) prices at ~$24.
const baseModels = {
  "metered/m2": { provider: "metered", id: "m2", cost: { input: 1e3, output: 1e3 }, contextWindow: 272_000 },
  "metered2/m3": { provider: "metered2", id: "m3", cost: { input: 1e3, output: 1e3 }, contextWindow: 272_000 },
};

const routes = (models) => ({
  spendCapUsd: 30000,
  plans: { metered: "metered", metered2: "metered", plan: "plan", free: "free" },
  routes: { smart: { name: "t", models } },
  alias: {},
  ignore: [],
});

const ctx = () => ({
  sessionManager: { getSessionId: () => "s1" },
  // Mirror the real ModelRegistry facade: it exposes getAvailable(), NOT getAvailableSnapshot().
  modelRegistry: {
    find: (pr, id) => baseModels[`${pr}/${id}`] ?? null,
    hasConfiguredAuth: () => true,
    getAvailable: () => Object.values(baseModels),
  },
});
const req = { model: { provider: "auto", id: "smart" }, thinkingLevel: "off", reason: "user", messages: [{ role: "user", content: "hello" }] };

const install = async (models, allow) => {
  mkdirSync(state, { recursive: true });
  writeFileSync(join(home, "routes.json"), JSON.stringify(routes(models)));
  writeFileSync(join(state, "metered-allow.json"), JSON.stringify(allow));
  const load = (await import("jiti")).default(import.meta.url);
  const mod = await load("../extensions/router.ts");
  const defs = [];
  const pi = {
    registerVirtualModel: (d) => {
      defs.push(d);
      return d;
    },
    on: () => {},
  };
  mod.default(pi);
  return { def: defs[defs.length - 1], mod };
};
const today = new Date().toISOString().slice(0, 10);
// The next UTC midnight, computed exactly as router.ts untilMidnightUTC() does, so the park
// assertion does not fail in the last minutes of the UTC day.
const nextUtcMidnight = () => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + 1);
  t.setUTCHours(0, 0, 0, 0);
  return Math.floor(t.getTime() / 1000);
};
const freshSpend = () => writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today, usd: 0, byModel: {} }));

test("concurrent calls with room for one estimate spend exactly once", async () => {
  const { def, mod } = await install(["metered/m2"], [{ key: "metered/m2" }]); // capUsd written after est is known
  freshSpend();
  const need = mod.needOf(req.messages);
  const est = meterCost(baseModels["metered/m2"].cost, need);
  const cap = Math.ceil(est * 1.5); // per-model cap: room for exactly one estimate
  assert.ok(est > 0 && est < cap && est * 2 > cap, `one estimate fits, two do not: est=${est} cap=${cap}`);
  // allowList() is read fresh on every call, so the cap can be written after install.
  writeFileSync(join(state, "metered-allow.json"), JSON.stringify([{ key: "metered/m2", capUsd: cap }]));
  const results = await Promise.allSettled([def.route(req, ctx()), def.route(req, ctx())]);
  const settled = results.map((r) => (r.status === "fulfilled" ? { ok: true, id: r.value.model.id } : { ok: false, msg: String(r.reason) }));
  const spent = settled.filter((s) => s.ok);
  const refused = settled.filter((s) => !s.ok);
  assert.equal(spent.length, 1, `exactly one call spends: ${JSON.stringify(settled)}`);
  assert.equal(refused.length, 1);
  assert.ok(String(refused[0].msg).includes("every model in this route is metered and refused"), `refusal terminates the route: ${refused[0].msg}`);
  assert.equal(spent[0].id, "m2");
  const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
  assert.ok(Math.abs(spend.usd - est) < 1e-6, `exactly one estimate recorded: ${spend.usd} vs ${est}`);
  assert.deepStrictEqual(spend.byModel, { "metered/m2": est });
  const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m2.json"), "utf8"));
  assert.ok(Math.abs(cool.until - nextUtcMidnight()) <= 5 && cool.until > Math.floor(Date.now() / 1000), "the capped provider is parked until midnight UTC");
});

test("concurrent calls with an exhausted daily cap all refuse and do not corrupt state", async () => {
  const { def } = await install(["metered2/m3"], [{ key: "metered2/m3", capUsd: 1e9 }]);
  writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today, usd: 30000, byModel: {}, cappedAt: today }));
  const before = readFileSync(join(state, "spend.json"), "utf8");
  const results = await Promise.allSettled([def.route(req, ctx()), def.route(req, ctx()), def.route(req, ctx())]);
  const settled = results.map((r) => (r.status === "fulfilled" ? { ok: true, id: r.value.model.id } : { ok: false, msg: String(r.reason) }));
  assert.ok(
    settled.every((s) => !s.ok),
    `all calls refuse when the daily cap is exhausted: ${JSON.stringify(settled)}`,
  );
  assert.ok(
    settled.every((s) => String(s.msg).includes("daily metered spend cap")),
    `refusal cites the daily cap: ${JSON.stringify(settled)}`,
  );
  assert.equal(readFileSync(join(state, "spend.json"), "utf8"), before, "spend.json is unchanged by refused calls");
});
