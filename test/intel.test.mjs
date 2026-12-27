import assert from "node:assert/strict";
import { test } from "node:test";
import { canon, rank, readBenchmarks } from "../lib/intel.mjs";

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
