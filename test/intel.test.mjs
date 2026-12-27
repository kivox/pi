import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canon, rank, readBenchmarks, taskCost } from "../lib/intel.mjs";

test("canon normalizes provider paths and variants before looking up aliases", () => {
  for (const id of ["z-ai/GLM-5.3-flash:free", "@cf/zai-org/glm-5_3-flash", "glm-5.3-flash-economy"]) {
    assert.equal(canon(id), "glm-5-3-flash");
    assert.equal(canon(id, { "glm-5-3-flash": "flash" }), "flash");
  }
  assert.equal(canon("provider/flash-latest"), "flash-latest");
});

test("rank favors the relevant benchmark and preserves route order on ties", () => {
  const bench = readBenchmarks([
    { id: "lab/a", benchmarks: { artificial_analysis: { intelligence_index: 60, coding_agent_index: 30 } } },
    { id: "lab/b", benchmarks: { artificial_analysis: { intelligence_index: 30, coding_agent_index: 60 } } },
  ]);
  const models = ["p/a", "z/b:free", "p/b"].map((key) => ({ key }));
  const order = (kind, history) => rank(models, kind, { bench, history }).map((m) => m.key);
  assert.deepEqual(order("plan"), ["p/a", "z/b:free", "p/b"]);
  assert.deepEqual(order("code"), ["z/b:free", "p/b", "p/a"]);
  assert.deepEqual(order("code", { "z/b:free": { bad: 50 } }), ["p/b", "p/a", "z/b:free"]);
});

test("benchmark variants merge complementary and conflicting scores in either order", () => {
  const variants = [
    { id: "p/a", benchmarks: { artificial_analysis: { strategy_and_ops_index: 45, decision_index: 50 } } },
    { id: "z/a:free", benchmarks: { artificial_analysis: { coding_agent_index: 60, decision_index: 40 } } },
  ];
  const bench = readBenchmarks(variants);
  assert.deepEqual(bench, readBenchmarks(variants.reverse()));
  assert.deepEqual(bench.a, { strategy: 45, decision: 50, coding: 60 });
  assert.equal(rank([{ key: "p/a" }], "code", { bench })[0].q, 60);
});

test("cache reads are estimated only when the price is missing", () => {
  const cost = { input: 1, output: 0 };
  assert.equal(taskCost({ ...cost, cacheRead: 0 }), 0.24);
  assert.equal(taskCost(cost), 0.6);
});

function fixture(t, data) {
  const root = mkdtempSync(join(tmpdir(), "intel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "custom");
  mkdirSync(join(root, "dist"));
  mkdirSync(join(root, "intel"));
  mkdirSync(join(agent, "sessions"), { recursive: true });
  writeFileSync(join(root, "routes.json"), JSON.stringify({ routes: { code: { models, pin: true }, loop: { models } } }));
  writeFileSync(join(root, "intel/openrouter.json"), JSON.stringify({ at: Date.now(), data: { data } }));
  writeFileSync(join(root, "pi"), "");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }));
  writeFileSync(
    join(root, "dist/index.js"),
    `export const ModelRuntime = {
    create: () => ({ getAvailable: () => ["a","b","c"].map(id => ({ provider: "p", id, contextWindow: 200000 })) })
  };`,
  );
  const entry = { type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", provider: "p", model: "a" } };
  writeFileSync(join(agent, "sessions/run.jsonl"), JSON.stringify(entry));
  const env = { ...process.env, HOME: root, PATH: root, ORCHESTRA_HOME: root, ORCH_STATE: root, PI_CODING_AGENT_DIR: agent };
  return (command) => JSON.parse(execFileSync(process.execPath, ["bin/intel", command, "--json"], { env, encoding: "utf8" }));
}

const models = ["p/a", "p/b"];

test("refresh honors pins and the agent directory and emits JSON compatible with gaps", (t) => {
  const data = ["a", "b", "c"].map((id, i) => ({ id, benchmarks: { artificial_analysis: { coding_agent_index: 20 * (i + 1) } } }));
  const run = fixture(t, data);
  const { routes, gaps } = run("refresh");
  assert.deepEqual(
    routes.code.models.map((m) => m.key),
    models,
  );
  assert.equal(routes.code.equals, 1);
  assert.equal(routes.loop.models[0].key, "p/b");
  assert.ok(routes.code.models[0].calls > 0);
  assert.equal(gaps.code[0].key, "p/c");
  assert.deepEqual(run("gaps"), gaps);
});

test("refresh pipes a complete large JSON snapshot", (t) => {
  const data = Array.from({ length: 8000 }, (_, i) => ({ id: `model-${i}`, benchmarks: { artificial_analysis: { intelligence_index: 50 } } }));
  const snapshot = fixture(t, data)("refresh");
  assert.equal(Object.keys(snapshot.quality).length, data.length);
});

test("snapshot quality matches ranked quality for an Arena-only model", (t) => {
  const arena = (elo) => [{ arena: "agents", category: "fullstack", elo }];
  const data = Array.from({ length: 5 }, (_, i) => ({
    id: `sample-${i}`,
    benchmarks: { design_arena: arena(1000 + i * 100), artificial_analysis: { intelligence_index: 20 + i * 10 } },
  }));
  const run = fixture(t, [...data, { id: "a", benchmarks: { design_arena: arena(1400) } }]);
  const { quality, routes } = run("refresh");
  const ranked = routes.code.models[0];
  assert.equal(ranked.basis, "arena");
  assert.equal(ranked.q, 57);
  assert.equal(quality.a.code, ranked.q);
});
