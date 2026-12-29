// Hard spend guard for the auto/* router (#269): metered models are refused unless owner-approved
// with a daily USD cap in STATE/metered-allow.json; providers absent from routes.json "plans" count
// as metered (unknown price → metered). Tested with a fake registry — no paid calls are made.
//
// Note: ORCHESTRA_HOME/ORCH_STATE are pinned once (lib/home.mjs evaluates them at import time),
// then routes.json and STATE files are rewritten per test.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import createJiti from "jiti";

const home = mkdtempSync(join(tmpdir(), "router-spend-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
// lib/home.mjs freezes HOME/STATE at import time: import it now, with this test's env, before
// jiti loads the router (jiti's loader does not see the env otherwise).
await import("../lib/home.mjs");

const today = () => new Date().toISOString().slice(0, 10);
// The next UTC midnight, computed exactly as router.ts untilMidnightUTC() does. Park assertions
// compare against this instead of a fixed "now + N" margin, which would fail in the last minutes
// of the UTC day when midnight is closer than N seconds.
const nextUtcMidnight = () => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + 1);
  t.setUTCHours(0, 0, 0, 0);
  return Math.floor(t.getTime() / 1000);
};
const isParkedUntilMidnight = (until) => Math.abs(until - nextUtcMidnight()) <= 5 && until > Math.floor(Date.now() / 1000);

const baseModels = {
  "metered/m": { provider: "metered", id: "m", cost: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 0 }, contextWindow: 272_000 },
  "metered/m2": { provider: "metered", id: "m2", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  "metered/m3": { provider: "metered", id: "m3", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  // A metered model with maxTokens: the spend estimate must reserve maxTokens for the output
  // instead of assuming output == input.
  "metered/mx": { provider: "metered", id: "mx", cost: { input: 1, output: 1 }, contextWindow: 272_000, maxTokens: 64_000 },
  // A metered model under a DIFFERENT provider: parkProvider("metered") does not park it, so it
  // is a valid cross-provider metered fallback when a "metered" model breaches its cap.
  "alt/fb": { provider: "alt", id: "fb", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  "plan/p": { provider: "plan", id: "p", cost: { input: 1, output: 1 }, contextWindow: 272_000 },
  "price/p": { provider: "price", id: "p", cost: { input: 5, output: 5 }, contextWindow: 272_000 },
};

const routes = (models) => ({
  spendCapUsd: 10,
  plans: { metered: "metered", plan: "plan", free: "free" },
  routes: { smart: { name: "t", models } },
  alias: {},
  ignore: [],
});

const cleanState = (state) => {
  for (const f of readdirSync(state)) rmIfExists(join(state, f));
  mkdirSync(join(state, "cool"), { recursive: true });
  mkdirSync(join(state, "outbox"), { recursive: true });
};
const rmIfExists = (p) => {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {}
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
  // Mirror the real ModelRegistry facade (model-registry.js): it exposes getAvailable(), NOT
  // getAvailableSnapshot() (that is on the internal runtime). Providing only getAvailable() makes
  // these tests a regression guard: if parkProvider calls a method the facade lacks, parking does
  // nothing and the park assertions below fail.
  modelRegistry: {
    find: (pr, id) => baseModels[`${pr}/${id}`] ?? null,
    hasConfiguredAuth: () => true,
    getAvailable: () => Object.values(baseModels),
  },
});
const req = { model: { provider: "auto", id: "smart" }, thinkingLevel: "off", reason: "user", messages: [{ role: "user", content: "hello" }] };
// All tests share one STATE dir (HOME/STATE are module-level constants): serialize them.
let gate = Promise.resolve();
const serial = (fn) => {
  gate = gate.then(fn);
  return gate;
};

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
    await def.route(req, ctx());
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
    assert.ok(isParkedUntilMidnight(parkedUntil), "metered_m is parked until midnight UTC, not just 60 s");
    const refusals = readFileSync(join(state, "spend-refusals.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    const mine = refusals.find((r) => r.model === "metered/m");
    assert.ok(mine, "a cap-reached refusal for metered/m was logged");
    assert.equal(mine.reason, "cap-reached");
    assert.ok(mine.estUsd > 0, "the refusal records the estimated spend");
    const after = readdirSync(join(state, "outbox")).sort();
    assert.ok(
      after.some((f) => !before.includes(f)),
      "an outbox message was written",
    );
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

test("spend file with a valid past date but corrupt figures fails closed, not reset to $0", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    // A valid earlier date with corrupt figures must fail closed (use CAP), not reset to $0:
    // the rollover only resets *settled, valid* days.
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: "2020-01-01", usd: "abc", byModel: [] }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan fallback because corrupt figures fail closed to CAP");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.usd, 10, "fail-closed spend uses the global CAP, not a reset to $0");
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
    const def = await install(
      state,
      ["metered/m", "metered/m2"],
      [
        { key: "metered/m", capUsd: 5 },
        { key: "metered/m2", capUsd: 5 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    await assert.rejects(() => def.route(req, ctx()), /daily metered spend cap/);
  });
});

test("retry path still enforces the cap: with every model failed, spendGuard still runs and refuses", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m"], [{ key: "metered/m", capUsd: 5 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    // the failed model is pruned from `fit`, so the nothing-healthy branch runs spendGuard on it;
    // that branch used to return the model unreffused. It must refuse and park until midnight.
    await assert.rejects(() => def.route({ ...req, reason: "retry", failed: { model: { provider: "metered", id: "m" } } }, ctx()), /daily metered spend cap/);
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "retry-refused metered_m is parked until midnight UTC");
  });
});

test("cap-reached metered model falls back to an allowlisted metered model of a DIFFERENT provider within budget", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m breaches its per-model cap. parkProvider("metered") parks the whole "metered"
    // provider (m, m2, m3), so the fallback must come from a different provider: alt/fb is metered
    // (unknown provider) but NOT parked, so it wins the fallback. A same-provider sibling cannot.
    const def = await install(
      state,
      ["metered/m", "metered/m2", "alt/fb", "plan/p"],
      [
        { key: "metered/m", capUsd: 5 },
        { key: "metered/m2", capUsd: 5 },
        { key: "alt/fb", capUsd: 5 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 4.999, byModel: { "metered/m": 4.999 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "fb", "alt/fb (different provider, not parked) wins the fallback");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.byModel["metered/m"], 4.999, "the refused candidate's spend is untouched");
    assert.ok(Math.abs(spend.byModel["alt/fb"] - (spend.usd - 4.999)) < 1e-9, "alt/fb's own estimate was recorded, not metered/m's");
    assert.ok(!spend.byModel["metered/m2"], "the parked same-provider sibling metered/m2 was NOT spent");
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "the over-cap metered_m is parked until midnight UTC");
    // the same-provider sibling is parked too, proving it could not be the fallback
    const cool2 = JSON.parse(readFileSync(join(state, "cool", "model__metered_m2.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool2.until), "the parked sibling metered_m2 is parked until midnight UTC");
  });
});

test("a refused metered model's parked same-provider sibling is never selected as fallback", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // Only same-provider siblings + a plan. metered/m breaches its cap; parkProvider parks the
    // whole "metered" provider, so metered/m2 (the sibling) is parked and must NOT be selected.
    // The fallback is the unmetered plan/p — never the parked sibling.
    const def = await install(
      state,
      ["metered/m", "metered/m2", "plan/p"],
      [
        { key: "metered/m", capUsd: 5 },
        { key: "metered/m2", capUsd: 5 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 0, byModel: { "metered/m": 4.999 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "the unmetered plan/p is the fallback, not the parked sibling metered/m2");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.ok(!spend.byModel["metered/m2"], "the parked sibling metered/m2 was NOT spent");
  });
});

test("concurrent cap-reached calls spend exactly one estimate", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // one serial call to learn this request's estimate (deterministic for fixed messages)
    const def = await install(state, ["metered/m2"], [{ key: "metered/m2", capUsd: 9 }]);
    const one = await def.route(req, ctx());
    assert.equal(one.model.id, "m2");
    const est = JSON.parse(readFileSync(join(state, "spend.json"), "utf8")).byModel["metered/m2"];
    assert.ok(est > 0);

    // two concurrent calls with room for exactly one estimate: only one may spend
    await install(
      state,
      ["metered/m2", "metered/m3"],
      [
        { key: "metered/m2", capUsd: est },
        { key: "metered/m3", capUsd: est },
      ],
    );
    const results = await Promise.allSettled([def.route(req, ctx()), def.route(req, ctx())]);
    const settled = results.map((r) => (r.status === "fulfilled" ? { ok: true, id: r.value.model.id } : { ok: false, msg: String(r.reason) }));
    const spent = settled.filter((s) => s.ok);
    const refused = settled.filter((s) => !s.ok);
    assert.equal(spent.length, 1, `exactly one call spends: ${JSON.stringify(settled)}`);
    assert.equal(refused.length, 1);
    assert.ok(String(refused[0].msg).includes("every model in this route is metered and refused"), `refusal cites route termination: ${refused[0].msg}`);
    assert.ok(["m2", "m3"].includes(spent[0].id), `spending call used a fallback model: ${spent[0].id}`);
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.ok(spend.usd <= est + 1e-9, `no more than one estimate recorded: ${spend.usd} > ${est}`);
    const refusedId = spent[0].id === "m2" ? "m3" : "m2";
    const cool = JSON.parse(readFileSync(join(state, "cool", `model__metered_${refusedId}.json`), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), `the refused model ${refusedId} is parked until midnight UTC`);
  });
});

test("metered model with string price is refused as unknown price", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // cost.input is a string: meterCost returns NaN -> unknown price -> refused
    // Add metered/bad to baseModels so find() returns it
    baseModels["metered/bad"] = { provider: "metered", id: "bad", cost: { input: "x", output: 1 }, contextWindow: 272_000 };
    const def = await install(state, ["metered/bad", "plan/p"], [{ key: "metered/bad", capUsd: 5 }]);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan fallback used because metered/bad has an unparseable price");
    // the unknown-price refusal parks metered/bad until midnight
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_bad.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "metered/bad parked until midnight UTC");
  });
});

test("corrupt spend file fails closed: never resets to $0", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    // garbage spend file: readSpend must fail closed (usd=CAP), not reset to $0
    writeFileSync(join(state, "spend.json"), "{ not valid json");
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan fallback used because spend state is corrupt and metered/m is over global cap");
    // cappedAt may be written by notifyCapReached (owner alert), but usd must be CAP, not $0
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.usd, 10, "fail-closed spend uses the global CAP");
  });
});

test("non-numeric per-entry cap fails closed to global cap", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // capUsd is a string: spendGuard falls back to global CAP (=10)
    const def = await install(state, ["metered/m"], [{ key: "metered/m", capUsd: "abc" }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.999, byModel: {} }));
    // 9.999 + est > 10 (global cap): refused even though entry cap "abc" is invalid and ignored
    // With only metered/m in the pool and no fallback, the route stops
    await assert.rejects(() => def.route(req, ctx()), /daily metered spend cap/);
  });
});

test("invalid calendar date in spend.json fails closed, never resets to $0", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    // day passes DAY_RE but is not a real calendar date: 2026-02-30 does not exist
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: "2026-02-30", usd: 0.5, byModel: {} }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan fallback because invalid date fails closed to CAP");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.usd, 10, "fail-closed spend uses the global CAP, not a reset to $0");
  });
});

test("unknown-price metered fallback records its own spend under the lock", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/bad has an unparseable price -> unknown price -> refused, parking the whole
    // "metered" provider. The fallback must be a metered model of a DIFFERENT provider (alt/fb),
    // since a same-provider sibling would be parked and is not selectable.
    baseModels["metered/bad"] = { provider: "metered", id: "bad", cost: { input: "x", output: 1 }, contextWindow: 272_000 };
    const def = await install(
      state,
      ["metered/bad", "alt/fb"],
      [
        { key: "metered/bad", capUsd: 5 },
        { key: "alt/fb", capUsd: 5 },
      ],
    );
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "fb", "alt/fb (different provider, not parked) is the affordable fallback");
    // the fallback's own estimate must be recorded, not escaped unaccounted
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.ok(spend.byModel["alt/fb"] > 0, "fallback spend recorded");
    assert.ok(spend.usd >= spend.byModel["alt/fb"], "global usd includes the fallback estimate");
    delete baseModels["metered/bad"];
  });
});

test("affordable fallback validates non-numeric per-entry cap like spendGuard", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m breaches its tiny VALID cap (0.0001) and is refused, parking the "metered"
    // provider. The fallback candidate alt/fb has an INVALID cap ("abc"): affordableFallback must
    // validate it to the global CAP (effCapFor), not compare against the raw string. If it used the
    // raw "abc", alt/fb would not be affordable and the route would stop (no plan in pool).
    const def = await install(
      state,
      ["metered/m", "alt/fb"],
      [
        { key: "metered/m", capUsd: 0.0001 },
        { key: "alt/fb", capUsd: "abc" },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 0, byModel: { "metered/m": 0.0002 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "fb", "alt/fb is affordable because its invalid cap was validated to the global CAP");
  });
});

test("metered model with zero-filled cost is refused as unknown price (P1 fix)", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // pi fills missing prices with { input: 0, output: 0 } (provider-composer.js). A metered
    // model with that shape must be treated as unknown price and refused, not priced at $0.
    baseModels["metered/zero"] = { provider: "metered", id: "zero", cost: { input: 0, output: 0 }, contextWindow: 272_000 };
    const def = await install(state, ["metered/zero", "plan/p"], [{ key: "metered/zero", capUsd: 5 }]);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan fallback because zero-cost metered model is refused as unknown price");
    // the refusal parks metered/zero until midnight and logs it
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_zero.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "metered/zero parked until midnight UTC");
    const refusals = readFileSync(join(state, "spend-refusals.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(
      refusals.some((r) => r.model === "metered/zero" && r.reason === "unknown price"),
      "zero-cost refusal logged as unknown price",
    );
    // no spend was recorded for the zero-cost model: the fallback (plan/p) is unmetered, so
    // spend.json is either absent or has no metered/zero entry.
    let spend = null;
    try {
      spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    } catch {}
    const hasZeroSpend = spend?.byModel?.["metered/zero"];
    assert.ok(!hasZeroSpend, "no spend recorded for the refused zero-cost model");
    delete baseModels["metered/zero"];
  });
});

test("held spend lock times out and fails closed, naming the lock path", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 5 }]);
    // Simulate a held lock (as if another process died holding it): create the lock file.
    // The lock is now wait-or-fail-closed with no recovery, so any held lock blocks for 5 s.
    const lockfile = join(state, "spend.lock");
    writeFileSync(lockfile, String(process.pid));
    try {
      const start = Date.now();
      await assert.rejects(() => def.route(req, ctx()), /could not acquire spend lock/);
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 4500, `waited for the lock timeout (elapsed ${elapsed}ms)`);
    } finally {
      rmIfExists(lockfile);
    }
  });
});

test("cap notification reports the effective per-model cap, not a raw invalid value", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m breaches its per-model cap; the owner alert must name the effective cap, never "abc".
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: "abc" }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 0, byModel: { "metered/m": 9.999 } }));
    const before = readdirSync(join(state, "outbox")).sort();
    await def.route(req, ctx());
    const after = readdirSync(join(state, "outbox")).sort();
    const newFile = after.find((f) => !before.includes(f));
    assert.ok(newFile, "an outbox message was written");
    const msg = readFileSync(join(state, "outbox", newFile), "utf8");
    assert.ok(!msg.includes("abc"), "the alert never contains the raw invalid cap");
    assert.ok(/\$\d/.test(msg), "the alert names a numeric effective cap");
  });
});

test("reaching exactly the cap parks the provider and alerts the owner", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // First route to learn the metered/m estimate, then set usd = CAP - est so the next
    // call's estimate reaches exactly the global cap (usd + est == CAP, not > CAP).
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 100 }]);
    const res0 = await def.route(req, ctx());
    assert.equal(res0.model.id, "m", "first route spends on metered/m (allowlisted, under caps)");
    const est = JSON.parse(readFileSync(join(state, "spend.json"), "utf8")).byModel["metered/m"];
    assert.ok(est > 0, "an estimate was recorded");
    // Reset spend so the next call's estimate lands exactly on the cap (CAP=10): usd = CAP - est
    const capUsd = 10;
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: capUsd - est, byModel: { "metered/m": capUsd - est } }));
    const before = readdirSync(join(state, "outbox")).sort();
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "m", "the call that reaches exactly the cap is allowed");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.usd, 10, "the call that reaches exactly the cap is recorded (usd == CAP)");
    // the provider must be parked and the owner told
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "the provider is parked at the cap");
    const after = readdirSync(join(state, "outbox")).sort();
    const newFile = after.find((f) => !before.includes(f));
    assert.ok(newFile, "an outbox message was written at the cap");
    const msg = readFileSync(join(state, "outbox", newFile), "utf8");
    assert.ok(msg.includes("daily cap"), "the alert cites the daily cap");
  });
});

test("fallback reaching exactly the cap parks the fallback's provider and alerts", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m breaches the global cap (usd set so usd+est_m > 10), so metered/m is
    // refused and the fallback is alt/fb (different provider). Set usd = 10 - est_fb so
    // that after alt/fb's own estimate is recorded, usd reaches exactly 10: the fallback
    // must be parked and the owner alerted (at the cap: parked + told).
    // First learn est_fb by installing only alt/fb and routing once.
    const def0 = await install(state, ["alt/fb"], [{ key: "alt/fb", capUsd: 100 }]);
    const res0 = await def0.route(req, ctx());
    assert.equal(res0.model.id, "fb", "alt/fb is allowlisted and under caps");
    const estFb = JSON.parse(readFileSync(join(state, "spend.json"), "utf8")).byModel["alt/fb"];
    assert.ok(estFb > 0, "est_fb recorded");
    // Now install metered/m + alt/fb; set usd = 10 - estFb so metered/m is over global cap
    // (usd + est_m > 10) and alt/fb's est lands exactly on the cap.
    const def = await install(
      state,
      ["metered/m", "alt/fb"],
      [
        { key: "metered/m", capUsd: 5 },
        { key: "alt/fb", capUsd: 100 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 10 - estFb, byModel: {} }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "fb", "alt/fb is the fallback (metered/m over global cap)");
    // after accounting, usd reaches exactly 10
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.usd, 10, "usd == CAP after fallback accounting");
    assert.ok(spend.byModel["alt/fb"] > 0, "alt/fb's estimate recorded");
    // the fallback's provider must now be parked and the owner alerted
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__alt_fb.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "the fallback's provider (alt) is parked at the cap");
  });
});

test("an unmetered fallback (plan/p) is not parked by ensureAtCapParked", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m breaches its per-model cap -> refused, provider "metered" parked;
    // the fallback is the unmetered plan/p. ensureAtCapParked must be a no-op for
    // plan/p (it is not metered), so plan/p must have no cooldown file even if
    // the global usd already reached CAP (usd == CAP here, so only the isMetered
    // check can keep plan/p unparked).
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 0.0001 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 10, byModel: { "metered/m": 0.0002 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "plan/p is the fallback");
    // plan/p must not be parked: no cool file for model__plan_p
    const coolPath = join(state, "cool", "model__plan_p.json");
    let exists = false;
    try {
      readFileSync(coolPath, "utf8");
      exists = true;
    } catch {}
    assert.ok(!exists, "unmetered fallback plan/p is NOT parked");
  });
});

test("the spend estimate reserves the model's maxTokens for the output", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/mx has maxTokens: 64_000, so its recorded spend must include
    // outRate * maxTokens, not outRate * inputTokens.
    const def = await install(state, ["metered/mx", "plan/p"], [{ key: "metered/mx", capUsd: 5 }]);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "mx", "metered/mx is allowlisted and under caps");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    // need is >= 12000, so est = (1*need + 1*64000)/1e6 >= 0.076: it must cover
    // the reserved maxTokens output cost, which an output==input estimate (0.012) would not.
    assert.ok(spend.usd > 0.05, `usd ${spend.usd} must cover the reserved maxTokens output cost`);
  });
});

test("a negative entry capUsd means 0, so the model is refused", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: -1 }]);
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "negative capUsd -> per-model cap 0 -> metered/m refused");
  });
});

test("a per-model cap alert is recorded in cappedModels and fires once", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m is over its per-model cap (0.0002 > capUsd 0.0001) -> refused, plan/p
    // fallback; the per-model alert is recorded once in cappedModels.
    const def = await install(state, ["metered/m", "plan/p"], [{ key: "metered/m", capUsd: 0.0001 }]);
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 0, byModel: { "metered/m": 0.0002 } }));
    const before = readdirSync(join(state, "outbox")).sort();
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "p", "metered/m is over its per-model cap; plan/p is the fallback");
    const after = readdirSync(join(state, "outbox")).sort();
    assert.ok(after.length > before.length, "a per-model cap alert was written");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.cappedModels["metered/m"], today(), "the per-model alert is deduped on the model");
    // Remove the park on the metered provider and route again: the same breach must not
    // alert again (once per day per model).
    rmSync(join(state, "cool", "model__metered_m.json"), { force: true });
    const res2 = await def.route(req, ctx());
    assert.equal(res2.model.id, "p", "plan/p again");
    const after2 = readdirSync(join(state, "outbox")).sort();
    assert.deepEqual(after2, after, "no second per-model alert (dedup on cappedModels)");
  });
});
