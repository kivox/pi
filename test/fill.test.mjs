// bin/fill ships no private worker brief path and reads it from ORCH_WORKER_BRIEF or config.json fill.workerBrief.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withBrief, workerBrief } from "../lib/fill.mjs";

const root = join(import.meta.dirname, "..");
const fill = readFileSync(join(root, "bin", "fill"), "utf8");
const fillLib = readFileSync(join(root, "lib", "fill.mjs"), "utf8");

test("bin/fill and lib/fill.mjs carry no private worker brief path", () => {
  for (const src of [fill, fillLib]) assert.doesNotMatch(src, /~\/src\/|\/home\//);
  assert.match(fill, /workerBrief\(process\.env, config\(\)\)/);
});

test("workerBrief reads ORCH_WORKER_BRIEF, then config.json fill.workerBrief, else empty", () => {
  assert.equal(workerBrief({}, {}), "");
  assert.equal(workerBrief({ ORCH_WORKER_BRIEF: "Read AGENTS.md first." }, { fill: { workerBrief: "from config" } }), "Read AGENTS.md first.");
  assert.equal(workerBrief({}, { fill: { workerBrief: "Read AGENTS.md first." } }), "Read AGENTS.md first.");
  assert.equal(workerBrief({ ORCH_WORKER_BRIEF: "" }, { fill: { workerBrief: "from config" } }), "");
  assert.equal(workerBrief({}, { fill: { workerBrief: "  Read AGENTS.md first.  " } }), "Read AGENTS.md first.");
  assert.equal(workerBrief({}, { fill: { workerBrief: 42 } }), "");
});

test("withBrief prepends the configured line followed by one newline, or leaves the prompt alone", () => {
  assert.equal(withBrief("Investigate #1", ""), "Investigate #1");
  assert.equal(withBrief("Investigate #1", "Read worker.md first."), "Read worker.md first.\nInvestigate #1");
});
