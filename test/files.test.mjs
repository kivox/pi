import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

test("workflow scripts parse and describe themselves", () => {
  for (const f of readdirSync(`${root}workflows`)) {
    const s = readFileSync(`${root}workflows/${f}`, "utf8");
    const [name, args] = s.split("\n");
    assert.ok(name.startsWith(`// ${f.slice(0, -3)} - `), f);
    JSON.parse(/^\/\/ args: (.*)$/.exec(args)[1]);
    new AsyncFunction("args", "runs", "emit", s);
  }
});

test("a workflow stops when its input is missing", async () => {
  for (const f of readdirSync(`${root}workflows`))
    await assert.rejects(
      new AsyncFunction("args", "runs", "emit", readFileSync(`${root}workflows/${f}`, "utf8"))({}, {}, () => {}),
      /required/,
    );
});

test("ultracode loops until the proof passes, and reports honestly when it does not", async () => {
  const run = new AsyncFunction("args", "runs", "emit", readFileSync(`${root}workflows/ultracode.js`, "utf8"));
  const fake = (passes) => {
    const keys = [];
    const answer = ({ key, ...o }) => {
      keys.push(key);
      const structuredOutput =
        key === "plan"
          ? { verdict: "go", reason: "r", steps: ["a"], tests: ["t"] }
          : key.startsWith("prove")
            ? { passed: key === `prove-${passes}`, evidence: key }
            : undefined;
      return { ok: true, output: key === "write" ? "done [seat x | vendor google]" : `${key} ${o.task}`, structuredOutput };
    };
    return { keys, runs: { run: async (key, o) => answer({ key, ...o }), all: async (list) => list.map(answer) } };
  };
  const good = fake(2);
  const r = await run({ task: "t", check: "c" }, good.runs, () => {});
  assert.equal(r.passed, true);
  assert.equal(r.author, "google");
  assert.ok(good.keys.includes("prove-2") && !good.keys.includes("prove-3"));
  assert.equal((await run({ task: "t", check: "c" }, fake(9).runs, () => {})).passed, false);
});

test("nothing personal is in the package", () => {
  const files = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f && f !== "package-lock.json" && !f.startsWith("test/"));
  const bad = /\/home\/\w|\b10\.\d+\.\d+\.\d+\b|@gmail|@[a-z]+\.co\.uk|\b\d{17,20}\b|tcp\.systems/i;
  for (const f of files) assert.doesNotMatch(readFileSync(root + f, "utf8"), bad, f);
});
