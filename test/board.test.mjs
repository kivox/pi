import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

process.env.ORCH_STATE = mkdtempSync(join(tmpdir(), "orch-"));
const { dur, openBoard, render, retryLocked } = await import("../lib/board.mjs");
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

test("health oldest_doing age is a duration, and dur formats it (not a timestamp)", () => {
  const f = file();
  const now = Math.floor(Date.now() / 1000);
  const b = board("app", f);
  const d = b.add({ title: "Old", ready: true }).card;
  b.take(d.id, "openai");
  const db = new DatabaseSync(f);
  db.prepare("UPDATE card SET updated=? WHERE id=?").run(now - 1000, d.id);
  db.close();
  const h = b.health();
  // regression: health() returns age = now - updated (a duration), so the CLI must format it with dur();
  // passing this duration to ago() produced ~20815d (ago(duration) = now - duration = epoch of updated).
  // Upper bound is measured, not fixed: under load the time between setting updated and health() can exceed 50ms.
  const after = Math.floor(Date.now() / 1000);
  assert.ok(h.oldestDoing.age >= 999 && h.oldestDoing.age <= after - now + 1001, String(h.oldestDoing.age));
  assert.equal(dur(1020), "17m");
  assert.equal(dur(0), "0m");
  assert.equal(dur(60 * 60), "1h");
  assert.equal(dur(2 * 24 * 60 * 60), "2d");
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

test("retryLocked retries SQLITE_PROTOCOL and SQLITE_BUSY then succeeds", () => {
  let calls = 0;
  const err = (errcode, message) => Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode });
  const value = retryLocked(
    () => {
      calls++;
      if (calls === 1) throw err(15, "locking protocol");
      if (calls === 2) throw err(5, "database is locked");
      return "ok";
    },
    { baseMs: 1 },
  );
  assert.equal(value, "ok");
  assert.equal(calls, 3);
});

test("retryLocked does not retry other errors and stops after attempts", () => {
  let calls = 0;
  assert.throws(
    () =>
      retryLocked(
        () => {
          calls++;
          throw new Error("no such table");
        },
        { baseMs: 1 },
      ),
    /no such table/,
  );
  assert.equal(calls, 1, "non-lock errors are thrown at once");
  calls = 0;
  assert.throws(
    () =>
      retryLocked(
        () => {
          calls++;
          throw Object.assign(new Error("locking protocol"), { code: "ERR_SQLITE_ERROR", errcode: 15 });
        },
        { attempts: 3, baseMs: 1 },
      ),
    /locking protocol/,
  );
  assert.equal(calls, 3, "retries stop after attempts");
});

test("openBoard does not need a write lock when the schema is current", () => {
  // Before, openBoard always ran BEGIN IMMEDIATE for the migration check, so every open contended
  // with writers (and could wait the full busy timeout). It must open while another connection holds
  // the write lock: the holder is not released until after openBoard returns, so a write-lock need
  // would deadlock until the retry budget ran out and throw.
  const f = file();
  board("app", f).close();
  const holder = new DatabaseSync(f, { timeout: 1000 });
  holder.exec("BEGIN IMMEDIATE");
  try {
    const b = board("app", f);
    b.close();
    assert.equal(holder.prepare("SELECT count(*) AS n FROM card").get().n, 0);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

const withHeldWriteLock = async (file, fn, holdMs = 300) => {
  const code = `const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file, { timeout: 1000 });
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO card(kind,title,project,asked_by,col,prio,created,updated) VALUES ('code','holder','app','app','inbox',2,1,1)");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); parentPort.postMessage("released"); }, workerData.holdMs);`;
  const holder = new Worker(code, { eval: true, workerData: { file, holdMs } });
  const seen = [];
  let wake;
  holder.on("message", (m) => {
    seen.push(m);
    wake?.();
  });
  const exit = new Promise((resolve, reject) => holder.once("exit", (c) => (c === 0 ? resolve() : reject(new Error(`holder exited ${c}`)))));
  const waitFor = async (m) => {
    while (!seen.includes(m)) await new Promise((resolve) => (wake = resolve));
  };
  await waitFor("locked");
  try {
    return await fn();
  } finally {
    await waitFor("released");
    await exit;
  }
};

test("a write transaction retries after a lock error and commits once", async () => {
  // Shared cache makes a held write lock fail immediately with SQLITE_LOCKED (errcode 262), so the test is
  // deterministic without waiting out a 30 s busy timeout. The retry window (~40 s) covers a loaded host.
  const uri = `file:${file()}?cache=shared`;
  const b = openBoard({ me: "app", file: uri, known, notify: () => {}, busyTimeoutMs: 0, txRetry: { attempts: 14, baseMs: 5 } });
  b.add({ title: "Seed" });
  const { card } = await withHeldWriteLock(uri, () => b.add({ title: "retry after lock" }));
  assert.equal(b.cards().filter((c) => c.title === "retry after lock").length, 1);
  assert.equal(b.cards().filter((c) => c.title === "holder").length, 0);
  assert.equal(b.get(card.id).title, "retry after lock");
});

test("a write transaction completes while another connection holds the write lock", async () => {
  const f = file();
  const b = openBoard({ me: "app", file: f, known, notify: () => {}, busyTimeoutMs: 0, txRetry: { attempts: 14, baseMs: 5 } });
  b.add({ title: "Seed" });
  const started = Date.now();
  const { card } = await withHeldWriteLock(f, () => b.add({ title: "retry after busy" }));
  assert.ok(Date.now() - started >= 50, "waited for the write lock to clear");
  assert.equal(b.cards().filter((c) => c.title === "retry after busy").length, 1);
  assert.equal(b.cards().filter((c) => c.title === "holder").length, 0);
  assert.equal(b.get(card.id).title, "retry after busy");
});

test("many parallel writers never see the database locked", async () => {
  const f = file();
  board("app", f).add({ title: "Seed", ready: true });
  // Six real processes hammering add/take/done, like the fleet at its busiest; every write is short, so a
  // busy error would mean an unfair wait or a long transaction — both regressions.
  const code = `import("${new URL("../lib/board.mjs", import.meta.url)}").then(({openBoard})=>{
    const b=openBoard({me:"fleet",file:${JSON.stringify(f)},known:()=>["fleet"],notify:()=>{}});
    const end=Date.now()+2500;let ops=0;const errs=[];
    (async()=>{for(let i=0;(Date.now()<end||ops<4)&&i<60;i++){try{b.add({title:"t"+Math.random()});ops++;}catch(e){errs.push(e.message)}await new Promise(r=>setTimeout(r,2));}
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
  // Each writer finishes at least 4 writes even on a loaded host (wall clock alone can starve them).
  assert.ok(
    out.every((r) => r.ops >= 4),
    `each writer made progress: ${out.map((r) => r.ops).join(",")} ops`,
  );
  assert.ok(total >= 18, `writers made progress: ${total} ops`);
  assert.deepEqual(locked, []);
});
