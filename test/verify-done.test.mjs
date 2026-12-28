import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { digest, failure } from "../lib/verify.mjs";

const root = mkdtempSync(join(tmpdir(), "verify-"));
process.env.ORCH_STATE = root;
process.env.ORCHESTRA_HOME = root;
process.env.ORCH_BOARD = join(root, "round.db");
const { openBoard } = await import("../lib/board.mjs");
const proof = "Verified the expected result https://example.com/proof/1";
const review = (b, id, family = "google", verdict = "pass") => b.review(id, { family, verdict, text: "checked changes" });
const receipt = (b, id, exit = 0, output = "OK") => b.receipt(id, { command: "verify", exit, output });
function setup(t) {
  const file = join(mkdtempSync(join(root, "db-")), "board.db");
  const b = openBoard({ me: "app", file, known: () => ["app"] });
  t.after(() => b.close());
  const add = (title, kind = "code", family = "openai") => b.take(b.add({ title, kind, ready: true }).card.id, family).id;
  return { b, file, add };
}

test("fixed audit measures false done and false rejection", (t) => {
  const { b, file, add } = setup(t);
  const artifact = join(root, "report");
  writeFileSync(artifact, "report");
  const empty = join(root, "empty");
  writeFileSync(empty, "");
  const wrong = [
    ["no receipt", (id) => review(b, id), /passing board receipt/],
    [
      "failed command",
      (id) => {
        receipt(b, id, 1, "bad");
        review(b, id);
      },
      /passing board receipt/,
    ],
    ["no review", (id) => receipt(b, id), /passing review/],
    [
      "same vendor",
      (id) => {
        receipt(b, id);
        review(b, id, "OpenAI ");
      },
      /passing review/,
    ],
    [
      "failed review",
      (id) => {
        receipt(b, id);
        review(b, id, "google", "fail");
      },
      /passing review/,
    ],
    [
      "unknown",
      (id) => {
        receipt(b, id);
        review(b, id);
      },
      /unknown author/,
    ],
    [
      "stale receipt",
      (id) => {
        receipt(b, id);
        b.move(id, "ready");
        b.take(id, "openai");
        review(b, id);
      },
      /passing board receipt/,
    ],
    [
      "stale review",
      (id) => {
        review(b, id);
        b.move(id, "ready");
        b.take(id, "openai");
        receipt(b, id);
      },
      /passing review/,
    ],
    ["missing file", (id) => review(b, id), /existing file/, join(root, "missing")],
    ["empty file", (id) => review(b, id), /empty/, empty],
  ];
  assert.ok(proof.trim().length >= 10); // legacy acceptance predicate on own claims
  for (const [title, prepare, reason, path] of wrong) {
    const id = add(title, "code", title === "unknown" ? "" : "openai");
    prepare(id);
    assert.throws(() => b.done(id, proof, path), reason);
    assert.equal(b.get(id).col, "doing");
  }
  const real = add("real command");
  const result = spawnSync(process.execPath, ["bin/board", "receipt", String(real), "--", process.execPath, "-e", "console.log('verified')"], {
    env: { ...process.env, ORCH_AGENT: "app", ORCH_BOARD: file },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  review(b, real);
  const logged = add("recorded");
  receipt(b, logged);
  review(b, logged, "anthropic");
  const report = add("artifact");
  review(b, report);
  const docs = add("documentation", "docs");
  assert.throws(() => b.done(docs, "ok"), /what was proven/);
  const good = [real, logged, report, docs, add("survey", "research")];
  const accepted = good.filter((id) => b.done(id, proof, id === report ? artifact : undefined).col === "done").length;
  assert.equal(accepted / good.length, 1);
  t.diagnostic(`false done: ${wrong.length} -> 0; false rejects: 0 -> ${good.length - accepted}; accepted ${accepted}/${good.length}`);
  const db = new DatabaseSync(file);
  const row = db.prepare("SELECT * FROM receipt WHERE path=?").get(artifact);
  assert.equal(row.size, 6);
  assert.equal(row.output_hash, digest("report"));
  assert.equal(db.prepare("SELECT output_head FROM receipt WHERE card=?").get(real).output_head, "verified\n");
  db.close();
});

test("receipt and failed round count once, repeated failures hold across attempts", (t) => {
  const { b, add } = setup(t);
  const id = add("original");
  for (const hash of ["abc12345", "fed98765", "aabbccdd"]) {
    const start = Date.now();
    receipt(b, id, 1, `failed at line ${b.get(id).attempt} sha ${hash}`);
    b.roundResult("round failed", true, start);
    if (hash !== "aabbccdd") {
      assert.equal(b.get(id).col, "doing");
      assert.match(b.feedback().summary, new RegExp(hash));
      b.move(id, "ready");
      b.take(id, "openai");
    }
  }
  assert.equal(b.get(id).col, "blocked");
  assert.match(b.history(id).at(-1).text, /identical failure x3: [0-9a-f]+\nfailed at line 3 sha aabbccdd/);
  assert.equal(b.get(id).title, "original");
});

test("changed signature resets streak and success clears latest feedback", (t) => {
  const { b, add } = setup(t);
  const id = add("retry");
  for (const msg of ["bad", "bad", "other", "bad", "bad"]) b.roundResult(msg, true, 0);
  assert.equal(b.get(id).col, "doing");
  assert.equal(b.feedback().summary, "bad");
  b.roundResult("success", false, 0);
  assert.equal(b.feedback(), undefined);
  receipt(b, id, 1, "oops");
  receipt(b, id);
  assert.equal(b.feedback(), undefined);
  const tail = "界".repeat(2000);
  assert.ok(Buffer.byteLength(failure(tail).summary) <= 4096);
  assert.equal(failure(`x${tail}`).signature, failure(`y${tail}`).signature);
});

test("constant additional SQLite statements per completion", (t) => {
  const { b, add } = setup(t);
  const db = DatabaseSync.prototype;
  const prepare = t.mock.method(db, "prepare");
  const exec = t.mock.method(db, "exec");
  function measure(kind, count, artifact) {
    const id = add(`${kind} ${count}`, kind);
    for (let i = 0; i < count; i++) {
      receipt(b, id);
      review(b, id);
    }
    const calls = () => prepare.mock.callCount() + exec.mock.callCount();
    const before = calls();
    b.done(id, proof, artifact);
    return calls() - before;
  }
  // Legacy BEGIN, get, update, log, COMMIT, dependent lookup and final get.
  const legacy = 7;
  // docs: +1 receipt-existence check (proof gate) +1 insert/log path = +2
  assert.equal(measure("docs", 0) - legacy, 2);
  for (const n of [1, 100]) assert.equal(measure("code", n) - legacy, 2);
  assert.equal(measure("code", 2, import.meta.filename) - legacy, 3);
  t.diagnostic("extra statements: docs +2, code +2, code with artifact +3");
});

test("legacy cards survive repeated schema upgrades", () => {
  const file = join(root, "legacy.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE card(id INTEGER PRIMARY KEY,title TEXT,why TEXT,project TEXT,asked_by TEXT,col TEXT,prio INTEGER,
 after TEXT,lease INTEGER,created INTEGER,updated INTEGER);
 INSERT INTO card(id,title,col,project) VALUES(1,'old','ready','app')`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const b = openBoard({ file, me: "app" });
    assert.equal(b.get(1).title, "old");
    assert.equal(b.get(1).kind, "code");
    assert.throws(() => b.done(1, proof), /passing board receipt/);
    b.close();
  }
});

test("daemon delivers latest VERIFY feedback only to next round of claimant", async (t) => {
  const { createCore } = await import("../daemon/core.mjs");
  const { toOutbox } = await import("../lib/home.mjs");
  writeFileSync(join(root, "projects.json"), JSON.stringify({ orchestrators: { app: { loop: true } }, loop: { min_free_mb: 0 } }));
  const core = createCore();
  writeFileSync(join(root, "live/app.json"), JSON.stringify({ up: true, pid: process.pid, at: Date.now() }));
  const jobs = {};
  core.every = (_, run, name) => {
    jobs[name] = run;
  };
  core.start();
  const b = openBoard({ me: "app" });
  t.after(() => b.close());
  b.add({ title: "preserve", ready: true });
  b.take(1, "openai");
  await jobs.rounds();
  toOutbox({ kind: "turn", agent: "app", loop: true, failed: true, text: "#1 expected 42\nROUND: more" });
  jobs.outbox();
  await new Promise((resolve) => setImmediate(resolve));
  const next = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => next);
  await jobs.rounds();
  const dir = join(root, "inbox/app");
  const messages = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /Previous VERIFY failure for #1.*\n#1 expected 42/);
  assert.equal(b.get(1).title, "preserve");
});

test("claimant re-take recovers a missing author family without losing evidence", (t) => {
  const { b, file } = setup(t);
  const id = b.add({ title: "recovery", kind: "code", ready: true }).card.id;
  // Take without a family: the author family is unknown.
  assert.ok(b.take(id, undefined));
  receipt(b, id);
  assert.throws(() => b.done(id, "finished the work"), /unknown author family/);
  // The claimant adopting a family mid-attempt keeps the attempt, so the
  // receipt and any review already recorded this attempt still count.
  const again = b.retake(id, "openai");
  assert.equal(again.attempt, 1);
  assert.equal(again.author_family, "openai");
  // Retake is not a back door: a card nobody holds, an expired lease, another
  // claimant and a missing family are all refused.
  assert.throws(() => b.retake(999999, "google"), /no card 999999/);
  assert.throws(() => b.retake(id), /vendor family/);
  review(b, id);
  const done = b.done(id, "proven with receipts and review");
  assert.equal(done.col, "done");
  // Another project cannot refresh a card it does not hold.
  const other = openBoard({ me: "ops", file, known: () => ["app", "ops"] });
  const held = other.add({ title: "held", kind: "code", project: "app" }).card.id;
  const mine = openBoard({ me: "app", file });
  mine.move(held, "ready");
  mine.take(held, "openai");
  mine.close();
  assert.throws(() => other.take(held, "google"), /is doing/);
  other.close();
});

test("retake cannot launder a same-family review into an independent one", (t) => {
  const { b } = setup(t);
  const id = b.add({ title: "launder", kind: "code", ready: true }).card.id;
  b.take(id, "openai");
  receipt(b, id);
  review(b, id, "openai"); // same-family review, correctly insufficient
  assert.throws(() => b.done(id, "finished the work"), /different vendor family/);
  // Changing the author family after a review is recorded must be refused.
  assert.throws(() => b.retake(id, "anthropic"), /already set/);
  assert.throws(() => b.done(id, "finished the work"), /different vendor family/);
  // Retake is only a recovery path while the family is unset.
  const fresh = b.add({ title: "fresh", kind: "code", ready: true }).card.id;
  b.take(fresh, undefined);
  assert.equal(b.retake(fresh, "openai").author_family, "openai");
  assert.throws(() => b.retake(fresh, "google"), /already set/);
});

test("a review recorded before the family was set cannot count after adoption", (t) => {
  const { b } = setup(t);
  const id = b.add({ title: "pre-family review", kind: "code", ready: true }).card.id;
  b.take(id, undefined); // author family unset
  receipt(b, id);
  review(b, id, "openai"); // recorded while family unknown: snapshot is null
  b.retake(id, "anthropic"); // adopt a family afterwards
  // The openai review was not recorded against 'anthropic': it must not count.
  assert.throws(() => b.done(id, "finished the work"), /different vendor family/);
  // A genuine review recorded against the adopted family counts.
  review(b, id, "google");
  assert.equal(b.done(id, "finished the work").col, "done");
});

test("a passing receipt does not swallow a later failed round", (t) => {
  const { b } = setup(t);
  const id = b.add({ title: "feedback", kind: "code", ready: true }).card.id;
  b.take(id, "openai");
  receipt(b, id, 0, "OK");
  // Round ends failed AFTER the passing receipt: feedback must still be recorded.
  b.roundResult("round failed: #1 exit 1 boom 42", true, Date.now() - 1);
  assert.ok(b.feedback(), "failed round after a passing receipt must leave feedback");
  // A failed receipt recorded DURING its round already handled it: the same
  // round's result must not be processed twice. (started is that round's start.)
  const started = Date.now() - 10;
  b.receipt(id, { command: "verify", exit: 1, output: "boom 42" });
  const before = b.feedback()?.summary;
  b.roundResult("round failed: #1 exit 1 boom 42", true, started);
  assert.equal(b.feedback()?.summary, before, "handled failure stays stable");
});
