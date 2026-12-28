import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

process.env.ORCH_STATE = mkdtempSync(join(tmpdir(), "orch-"));
const { openBoard, render } = await import("../lib/board.mjs");
const known = () => ["hq", "app", "fleet"];
const board = (me, file, sent = []) => openBoard({ me, file, known, notify: (to, m) => sent.push([to, m.text]) });
const file = () => join(mkdtempSync(join(tmpdir(), "board-")), "b.db");

test("a card for someone else lands in their inbox and they are told", () => {
  const sent = [];
  const b = board("app", file(), sent);
  assert.equal(b.add({ title: "Fix DNS", project: "fleet", ready: true }).card.col, "inbox");
  assert.equal(b.add({ title: "Mine", ready: true }).card.col, "ready");
  assert.deepEqual(
    sent.map((x) => x[0]),
    ["fleet"],
  );
  assert.equal(b.add({ title: "fix dns", project: "fleet" }).isNew, false);
});

test("a card waits for the cards it depends on, and is announced when they finish", () => {
  const f = file();
  const sent = [];
  const a = board("app", f, sent);
  const first = a.add({ title: "First", ready: true }).card;
  const h = board("hq", f);
  const second = h.add({ title: "Second", project: "fleet", after: [first.id], ready: true }).card;
  const fleet = board("fleet", f);
  assert.throws(() => fleet.take(second.id), /waits for #1/);
  assert.equal(fleet.take(), undefined);
  assert.throws(() => a.done(first.id, "ok"), /what was proven/);
  a.take(first.id, "openai");
  a.receipt(first.id, { command: "test", exit: 0, output: "12 passed" });
  a.review(first.id, { family: "google", verdict: "pass", text: "verified" });
  a.done(first.id, "ran the test, 12 passed");
  assert.match(sent.at(-1)[1], /#2 "Second" can start/);
  assert.equal(fleet.take().id, second.id);
});

test("done-style claims without proof are refused or marked UNPROVEN (#303)", () => {
  const f = file();
  const b = board("app", f);
  // Incident 1: invented companies reported COMPLETE, no proof.
  const docs = b.add({ title: "vendor audit", kind: "docs", ready: true }).card.id;
  b.take(docs, "openai");
  assert.throws(() => b.done(docs, "ten companies COMPLETE: acme, globex"), /needs a commit SHA/);
  assert.equal(b.get(docs).col, "doing");
  // same claim as a note is marked UNPROVEN but still recorded.
  assert.equal(b.note(docs, "ten companies COMPLETE: acme, globex").col, "doing");
  assert.match(b.history(docs).at(-1).text, /UNPROVEN: ten companies COMPLETE/);
  // with a https link it passes.
  const after = b.done(docs, "ten companies COMPLETE https://example.com/audit");
  assert.equal(after.col, "done");
  // Incident 2: '172 tests pass' with no commit is refused on code done without a receipt.
  const code = b.add({ title: "stripe", kind: "code", ready: true }).card.id;
  b.take(code, "openai");
  b.review(code, { family: "google", verdict: "pass", text: "checked" });
  assert.throws(() => b.done(code, "stripe: 172 tests pass"), /need a passing board receipt/);
  assert.equal(b.get(code).col, "doing");
  // a research card 'listed' wording is not a claim keyword (by design), so done() proceeds on receipt.
  const res = b.add({ title: "survey", kind: "research", ready: true }).card.id;
  b.take(res, "openai");
  b.receipt(res, { command: "survey", exit: 0, output: "n=10" });
  b.review(res, { family: "google", verdict: "pass", text: "reviewed" });
  assert.equal(b.done(res, "ten companies listed in the report").col, "done");
  // A done-style claim on a docs/research card is satisfied by a passing command receipt too (#303 round-4).
  const doc2 = b.add({ title: "audit2", kind: "docs", ready: true }).card.id;
  b.take(doc2, "openai");
  b.receipt(doc2, { command: "npm test", exit: 0, output: "12 passed" });
  b.review(doc2, { family: "google", verdict: "pass", text: "checked" });
  assert.equal(b.done(doc2, "172 tests pass").col, "done");
});

test("health reports columns, oldest doing, stale leases and repeats", () => {
  const f = file();
  const now = Math.floor(Date.now() / 1000);
  const b = board("app", f);
  const d = b.add({ title: "Dep", ready: true }).card;
  const c = b.add({ title: "Card", after: [d.id], ready: true }).card;
  // d is doing with a stale lease; c is ready.
  b.take(d.id, "openai");
  const db = new DatabaseSync(f);
  // d created 1000s before c, so d is deterministically the oldest doing card.
  db.prepare("UPDATE card SET updated=?, lease=1 WHERE id=?").run(now - 1000, d.id);
  db.prepare("UPDATE card SET lease=1, col='doing', updated=? WHERE id=?").run(now, c.id);
  db.close();
  const h = b.health();
  assert.equal(h.byCol.doing, 2);
  assert.equal(h.staleDoing, 2);
  assert.ok(h.oldestDoing && h.oldestDoing.id === d.id);
  assert.equal(h.byCol.ready, 0);
});

test("health counts repeated failures as holds", () => {
  const F = file();
  const b = board("app", F);
  const d = b.add({ title: "Dep", ready: true }).card;
  b.take(d.id, "openai");
  for (let i = 0; i < 3; i++) {
    const cur = b.get(d.id);
    b.receipt(d.id, { attempt: cur.attempt, command: "run", exit: 1, output: "boom 0x1" });
  }
  const h = b.health();
  assert.equal(h.repeatFails, 1);
  assert.equal(h.holdsNoDep, 1);
  assert.equal(h.byCol.blocked, 1);
});

test("only one of many processes gets a card", async () => {
  const f = file();
  board("app", f).add({ title: "Once", ready: true });
  const code = `import("${new URL("../lib/board.mjs", import.meta.url)}").then(({openBoard})=>{const {parentPort}=require("node:worker_threads");const b=openBoard({me:"app",file:${JSON.stringify(f)},known:()=>["app"]});let r;try{r=!!b.take(1)}catch{r=false}parentPort.postMessage(r)})`;
  const got = await Promise.all(
    Array.from({ length: 8 }, () => new Promise((ok, no) => new Worker(code, { eval: true }).once("message", ok).once("error", no))),
  );
  assert.equal(got.filter(Boolean).length, 1);
});

test("rules for moving", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  assert.throws(() => b.move(id, "blocked"), /what it waits for/);
  assert.throws(() => b.move(id, "done"), /use take, done or drop/);
  assert.throws(() => b.get("7; DROP TABLE card"), /no card/);
  b.move(id, "blocked", "the DNS change");
  assert.match(render(b.cards()), /BLOCKED \(1\)\n {2}#1 T/);
});

test("move accepts --to/--text via flags (CLI fills o.to/o.text) and positionals", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  // CLI form: board move ID --to blocked --text "the DNS change" -> o.to/o.text override positionals
  const col = "blocked";
  const text = "the DNS change";
  b.move(id, col, text);
  const c = b.get(id);
  assert.equal(c.col, "blocked");
  assert.equal(b.history(id).at(-1).text, "ready -> blocked: the DNS change");
  // a validation error is no longer mistaken for a database lock
  assert.throws(() => b.move(id, "nope"), /move to ready, review, blocked or inbox/);
});

test("a claimed card answers only to its claimant until the lease runs out", () => {
  const f = file();
  const app = board("app", f);
  const { id } = app.add({ title: "Claimed", ready: true }).card;
  const fleet = board("fleet", f);
  assert.equal(fleet.take(id).id, id);
  assert.throws(() => app.note(id, "an outsider adds a note"), /claimed by fleet/);
  assert.throws(() => app.done(id, "ran the real thing, it passed"), /claimed by fleet/);
  assert.throws(() => app.move(id, "blocked", "waiting on DNS"), /claimed by fleet/);
  fleet.note(id, "progress: still working"); // the claimant may
  // The owner, a person at a terminal, is never blocked.
  board("owner", f).note(id, "the owner looks in");
  // When the lease lapses, anyone may take the card over, and the claim moves with it.
  const db = new DatabaseSync(f);
  db.prepare("UPDATE card SET lease=? WHERE id=?").run(Math.floor(Date.now() / 1000) - 1, id);
  db.close();
  assert.equal(app.take(id).id, id);
  assert.throws(() => fleet.note(id, "interference after the takeover"), /claimed by app/);
});

test("many parallel writers never see the database locked", async () => {
  const f = file();
  board("app", f).add({ title: "Seed", ready: true });
  // Six real processes hammering add/take/done, like the fleet at its busiest; every write is short, so a
  // busy error would mean an unfair wait or a long transaction — both regressions.
  const code = `import("${new URL("../lib/board.mjs", import.meta.url)}").then(({openBoard})=>{
    const b=openBoard({me:"fleet",file:${JSON.stringify(f)},known:()=>["fleet"],notify:()=>{}});
    const end=Date.now()+2500;let ops=0;const errs=[];
    (async()=>{while(Date.now()<end){try{b.add({title:"t"+Math.random()});ops++;}catch(e){errs.push(e.message)}await new Promise(r=>setTimeout(r,2));}
    const {parentPort}=require("node:worker_threads");parentPort.postMessage({ops,errs:[...new Set(errs)]});b.close();})();
  })`;
  const out = await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise((ok, no) => {
          const w = new Worker(code, { eval: true });
          w.once("message", (m) => ok(m)).once("error", no);
        }),
    ),
  );
  const total = out.reduce((n, r) => n + r.ops, 0);
  const locked = out.flatMap((r) => r.errs).filter((e) => /locked|busy/i.test(e));
  assert.ok(total >= 18, `writers made progress: ${total} ops`);
  assert.deepEqual(locked, []);
});

test("move marks a done-style reason UNPROVEN without proof (#303)", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  b.take(id, "openai");
  b.move(id, "blocked", "ten companies COMPLETE: acme, globex");
  assert.match(b.history(id).at(-1).text, /UNPROVEN: ten companies COMPLETE/);
  // a linked reason passes through unmarked.
  b.move(id, "review", "done https://example.com/report");
  assert.equal(b.get(id).col, "review");
  assert.match(b.history(id).at(-1).text, /done https:\/\/example\.com\/report/);
});

test("drop marks a done-style reason UNPROVEN without proof (#303)", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  b.take(id, "openai");
  b.drop(id, "stripe: 172 tests pass");
  assert.match(b.history(id).at(-1).text, /UNPROVEN: stripe: 172 tests pass/);
});

test("drop rejects a too-short claim reason even though UNPROVEN would lengthen it (#303)", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  b.take(id, "openai");
  assert.throws(() => b.drop(id, "done"), /say why/);
  assert.equal(b.get(id).col, "doing");
});

test("review refuses a pass with a done-style claim and no proof (#303)", () => {
  const b = board("app", file());
  const { id } = b.add({ title: "T", ready: true }).card;
  b.take(id, "openai");
  assert.throws(() => b.review(id, { family: "google", verdict: "pass", text: "verified: ten companies complete" }), /needs a commit SHA or an https link/);
  assert.equal(b.get(id).col, "doing");
  // a reviewer sign-off without a done-style claim still passes.
  b.review(id, { family: "google", verdict: "pass", text: "checked the data" });
  assert.equal(b.get(id).col, "doing");
});
