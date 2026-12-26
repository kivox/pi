import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const dir = new URL("../workflows/", import.meta.url);
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const read = (name) => readFileSync(new URL(`${name}.js`, dir), "utf8");
const run = (name, args) => new AsyncFunction("args", "emit", read(name))(args, () => {});

test("library entries expose loader metadata and parse", () => {
  const files = readdirSync(dir);
  for (const name of ["audit", "cross-review", "research", "ultracode", "job-drift", "migration-slices", "release-check"])
    assert.ok(files.includes(`${name}.js`), name);
  for (const file of files.filter((f) => f.endsWith(".js"))) {
    const source = read(file.slice(0, -3));
    const header = source.split("\n", 6);
    assert.match(header[0], /^\/\/ .+ - \S/);
    const args = JSON.parse(header.find((line) => line.startsWith("// args: ")).slice(9));
    assert.ok(Object.keys(args).length);
    new AsyncFunction("args", "runs", "emit", "state", source);
  }
});
test("migration resumes only on a contiguous chain", async () => {
  const input = { base: 1, target: 4, width: 2, verifiedThrough: 3 };
  assert.ok((await run("migration-slices", { ...input, versions: [2, 2, 4] })).blocked);
  assert.deepEqual((await run("migration-slices", { ...input, versions: [2, 3, 4] })).next, [4]);
});
test("conflicting ownership stays unresolved", async () => {
  assert.deepEqual(await run("job-drift", { live: ["a", "b", "c", "d"], declared: ["d"], owned: ["a", "b"], orphaned: ["a", "c"] }), {
    investigate: ["a"],
    draftHcl: ["b"],
    confirmRetirement: ["c"],
  });
});
test("stale and conflicting evidence block release", async () => {
  const pass = { revision: "a", name: "build", ok: true, proof: "log" };
  for (const results of [[pass, pass], [{ ...pass, revision: "b" }], [{ ...pass, ok: false }], [{ ...pass, proof: " " }], [pass]])
    assert.equal((await run("release-check", { revision: "a", required: ["build"], results })).evidenceComplete, results.length === 1 && results[0] === pass);
});
