import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBoard } from "../lib/board.mjs";
import { doneClaim, textIsProven } from "../lib/proof.mjs";

process.env.ORCH_STATE = mkdtempSync(join(tmpdir(), "orch-"));

test("doneClaim marks COMPLETE/done/pass claims", (t) => {
  assert.equal(doneClaim("Web agency: ten companies COMPLETE"), true);
  assert.equal(doneClaim("Stripe integration: 172 tests pass"), true);
  assert.equal(doneClaim("just a status note"), false);
});

test("textIsProven needs a commit sha or https link for done claims", (t) => {
  assert.equal(textIsProven("ten companies COMPLETE: acme, globex"), false);
  assert.equal(textIsProven("ten companies COMPLETE https://example.com/report"), true);
  assert.equal(textIsProven("commit b2c7d6cd6a209da4cbaa87a0d09ec70b361367d6"), true);
  assert.equal(textIsProven("http://example.com/report"), false); // http not accepted
  assert.equal(textIsProven("just a note"), true); // not a done claim -> nothing to prove
});

const review = (b, id, family = "google", verdict = "pass") =>
  b.review(id, { family, verdict, text: "checked changes" });
const receipt = (b, id, exit = 0, output = "OK", command = "verify") =>
  b.receipt(id, { command, exit, output });

function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "board-")), "b.db");
  const b = openBoard({ me: "app", file, known: () => ["app"] });
  return { b, file };
}

test("typed receipt never counts as proof for code cards (#303)", (t) => {
  const { b } = setup();
  const id = b.add({ title: "typed receipt", kind: "code", ready: true }).card.id;
  b.take(id, "openai");
  // typed receipt: command "recorded", ran nothing -> must NOT pass done
  receipt(b, id, 0, "staged result", "recorded");
  review(b, id);
  assert.throws(() => b.done(id, "worked, typed receipt"), /need a passing board receipt/);
  assert.equal(b.get(id).col, "doing");
  // real tool-run receipt -> passes
  b.receipt(id, { command: "node -e 'ok'", exit: 0, output: "ok" });
  const done = b.done(id, "worked, real receipt ran");
  assert.equal(done.col, "done");
});

test("docs/research done-style claim with commit/link passes", () => {
  const { b } = setup();
  const id = b
    .add({ title: "companies with proof", kind: "research", ready: true })
    .card.id;
  b.take(id, "google");
  review(b, id);
  const done = b.done(
    id,
    "ten companies COMPLETE: acme https://example.com/report b2c7d6cd6a209da4cbaa87a0d09ec70b361367d6",
  );
  assert.equal(done.col, "done");
});

test("artifact alone does not satisfy done without passing receipt (#303)", () => {
  const { b } = setup();
  const id = b.add({ title: "artifact only", kind: "code", ready: true }).card.id;
  b.take(id, "openai");
  const artifact = join(tmpdir(), "art.txt");
  writeFileSync(artifact, "report");
  // artifact recorded but no passing tool-run receipt and no review -> fails
  assert.throws(() => b.done(id, "artifact proves it", artifact), /passing review/);
  assert.equal(b.get(id).col, "doing");
  // receipt runs nothing (recorded) even with artifact -> fails
  receipt(b, id, 0, "staged", "recorded");
  review(b, id);
  assert.throws(() => b.done(id, "still nothing ran", artifact), /passing board receipt/);
  assert.equal(b.get(id).col, "doing");
  // real exit-0 receipt + review -> passes
  b.receipt(id, { command: "cat report", exit: 0, output: "report" });
  const done = b.done(id, "ran the command", artifact);
  assert.equal(done.col, "done");
});
