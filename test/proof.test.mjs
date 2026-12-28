import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBoard } from "../lib/board.mjs";
import { checkCommit, doneClaim, textIsProven } from "../lib/proof.mjs";

process.env.ORCH_STATE = mkdtempSync(join(tmpdir(), "orch-"));

test("doneClaim treats one-word claims as claims", (_t) => {
  assert.equal(doneClaim("verified"), true); // one-word claim counts
  assert.equal(doneClaim("done"), true);
  assert.equal(doneClaim("pass"), true);
  assert.equal(doneClaim("passes"), true); // other word form
  assert.equal(doneClaim("COMPLETE"), true); // uppercase claim
  assert.equal(doneClaim("Web agency: ten companies COMPLETE"), true); // substantive claim
  assert.equal(doneClaim("Stripe integration: 172 tests passes"), true);
  assert.equal(doneClaim("just a status note"), false); // no claim keyword
});

test("checkCommit is stateless across consecutive calls", (_t) => {
  // Same SHA queried twice must return the same answer (no global-regex flip).
  const first = checkCommit("/home/kivox/src/kivox/pi", "18a9ab9");
  const second = checkCommit("/home/kivox/src/kivox/pi", "18a9ab9");
  assert.equal(first, second);
  // A garbage hex-looking date token must not validate as a commit.
  assert.equal(checkCommit("/home/kivox/src/kivox/pi", "20261228"), false); // contains '8', not hex
  assert.equal(checkCommit("/home/kivox/src/kivox/pi", "zzzzzzz"), false);
});

test("textIsProven needs a commit sha or https link for done claims", (_t) => {
  assert.equal(textIsProven("ten companies COMPLETE: acme, globex"), false);
  assert.equal(textIsProven("ten companies COMPLETE https://example.com/report"), true);
  assert.equal(textIsProven("ten companies COMPLETE http://example.com/report"), false); // http not accepted
  assert.equal(textIsProven("commit b2c7d6cd6a209da4cbaa87a0d09ec70b361367d6"), true);
  // Form-level gate: an all-hex date token passes presence (it looks like a
  // SHA); real verification is checkCommit(repo, sha) at reader/review time.
  assert.equal(textIsProven("done 20261228"), true);
  assert.equal(textIsProven("just a note"), true); // not a done claim -> nothing to prove
});

const review = (b, id, family = "google", verdict = "pass") => b.review(id, { family, verdict, text: "checked changes" });
const receipt = (b, id, exit = 0, output = "OK", command = "verify") => b.receipt(id, { command, exit, output });

function setup() {
  const file = join(mkdtempSync(join(tmpdir(), "board-")), "b.db");
  const b = openBoard({ me: "app", file, known: () => ["app"] });
  return { b, file };
}

test("typed receipt never counts as proof for code cards (#303)", (_t) => {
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
  const id = b.add({ title: "companies with proof", kind: "research", ready: true }).card.id;
  b.take(id, "google");
  review(b, id);
  const done = b.done(id, "ten companies COMPLETE: acme https://example.com/report b2c7d6cd6a209da4cbaa87a0d09ec70b361367d6");
  assert.equal(done.col, "done");
});

test("typed recorded receipt never counts; artifact is valid proof (#303)", () => {
  const { b } = setup();
  // Card 1: typed receipt (ran nothing) + review -> fails, artifact not given
  const id1 = b.add({ title: "typed receipt", kind: "code", ready: true }).card.id;
  b.take(id1, "openai");
  receipt(b, id1, 0, "staged result", "recorded");
  review(b, id1);
  assert.throws(() => b.done(id1, "worked, typed receipt"), /need a passing board receipt/);
  assert.equal(b.get(id1).col, "doing");
  // real tool-run receipt + review -> passes
  b.receipt(id1, { command: "node -e 'ok'", exit: 0, output: "ok" });
  assert.equal(b.done(id1, "worked, real receipt ran").col, "done");

  // Card 2: artifact (existing non-empty file) + review -> passes (artifact is an
  // alternative to running a command, per board done help). Non-existent/empty
  // artifact is rejected by verify before this point.
  const id2 = b.add({ title: "artifact proof", kind: "code", ready: true }).card.id;
  b.take(id2, "openai");
  const artifact = join(tmpdir(), "art.txt");
  writeFileSync(artifact, "report");
  review(b, id2);
  assert.equal(b.done(id2, "artifact is the proof", artifact).col, "done");
});
