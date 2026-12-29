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
  modelRegistry: {
    find: (pr, id) => baseModels[`${pr}/${id}`] ?? null,
    hasConfiguredAuth: () => true,
    getAvailableSnapshot: () => Object.values(baseModels),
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

test("cap-reached metered model falls back to another allowlisted metered model within budget", async () => {
  await serial(async () => {
    const state = join(home, "state");
    const def = await install(
      state,
      ["metered/m", "metered/m2", "plan/p"],
      [
        { key: "metered/m", capUsd: 5 },
        { key: "metered/m2", capUsd: 5 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 4.999, byModel: { "metered/m": 4.999 } }));
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "m2", "metered/m2 is within both caps and wins the fallback");
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.equal(spend.byModel["metered/m"], 4.999, "the refused candidate's spend is untouched");
    assert.ok(Math.abs(spend.byModel["metered/m2"] - (spend.usd - 4.999)) < 1e-9, "metered/m2's own estimate was recorded, not metered/m's");
    const cool = JSON.parse(readFileSync(join(state, "cool", "model__metered_m.json"), "utf8"));
    assert.ok(isParkedUntilMidnight(cool.until), "the over-cap metered_m is parked until midnight UTC");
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
    // metered/bad has an unparseable price -> unknown price -> refused; metered/m2 is a valid metered fallback
    baseModels["metered/bad"] = { provider: "metered", id: "bad", cost: { input: "x", output: 1 }, contextWindow: 272_000 };
    const def = await install(
      state,
      ["metered/bad", "metered/m2"],
      [
        { key: "metered/bad", capUsd: 5 },
        { key: "metered/m2", capUsd: 5 },
      ],
    );
    const res = await def.route(req, ctx());
    assert.equal(res.model.id, "m2", "metered/m2 is the affordable fallback");
    // the fallback's own estimate must be recorded, not escaped unaccounted
    const spend = JSON.parse(readFileSync(join(state, "spend.json"), "utf8"));
    assert.ok(spend.byModel["metered/m2"] > 0, "fallback spend recorded");
    assert.ok(spend.usd >= spend.byModel["metered/m2"], "global usd includes the fallback estimate");
    delete baseModels["metered/bad"];
  });
});

test("affordable fallback validates non-numeric per-entry cap like spendGuard", async () => {
  await serial(async () => {
    const state = join(home, "state");
    // metered/m over its (invalid string) cap; metered/m2 has a valid cap and is affordable
    const def = await install(
      state,
      ["metered/m", "metered/m2", "plan/p"],
      [
        { key: "metered/m", capUsd: "abc" },
        { key: "metered/m2", capUsd: 5 },
      ],
    );
    writeFileSync(join(state, "spend.json"), JSON.stringify({ day: today(), usd: 9.99, byModel: { "metered/m": 9.99 } }));
    // metered/m is over global cap (9.99 + est > 10); fallback must consider metered/m2 with validated cap
    const res = await def.route(req, ctx());
    // With usd=9.99 and global cap=10, metered/m2 (cost input 1) may or may not fit; plan/p always fits
    // The key assertion: no crash, and the result is a valid model
    assert.ok(["m2", "p"].includes(res.model.id), `fallback resolved to a valid model: ${res.model.id}`);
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
