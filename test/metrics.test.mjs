// bin/metrics exporter slice (#202): process-checked up, expected-up, board, question and seat series.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "orch-m-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
const root = join(import.meta.dirname, "..");
const scrape = () => execFileSync("node", [join(root, "bin", "metrics")], { encoding: "utf8" });

test("the exporter reports process-checked up, board, question and seat series", () => {
  mkdirSync(join(home, "state", "live"), { recursive: true });
  mkdirSync(join(home, "state", "questions"), { recursive: true });
  writeFileSync(join(home, "projects.json"), JSON.stringify({ orchestrators: { a: {}, b: {} } }));
  // "a" claims up with a dead pid and is rested; "b" names the test runner's own pid —
  // alive, but comm is node, not pi: a recycled pid must not count as an orchestrator up.
  writeFileSync(join(home, "state", "live", "a.json"), JSON.stringify({ up: true, pid: 999999999, busy: false }));
  writeFileSync(join(home, "state", "live", "b.json"), JSON.stringify({ up: true, pid: process.pid, busy: false }));
  writeFileSync(join(home, "state", "loop.json"), JSON.stringify({ by: { a: { count: 5, fails: 2 } }, rested: { a: 1 }, restarts: { a: 1 } }));
  writeFileSync(join(home, "state", "questions", "q1.json"), JSON.stringify({ id: "q1", question: "ok?", options: ["a|b"], at: Date.now() - 3_600_000 }));
  writeFileSync(
    join(home, "state", "questions", "q2.json"),
    JSON.stringify({ id: "q2", question: "hi?", options: ["a|b"], at: Date.now() - 7_200_000, answer: "yes", answered: Date.now() - 3_500_000 }),
  );
  writeFileSync(
    join(home, "state", "availability.json"),
    JSON.stringify({
      seats: {
        s1: {
          windows: [
            { name: "5h", used_pct: 40 },
            { name: "weekly", used_pct: 5 },
            { name: "nan", used_pct: "NaN" },
            { name: "obj", used_pct: {} },
          ],
        },
      },
    }),
  );
  const out = scrape();
  assert.match(out, /orchestra_up\{orchestrator="a"\} 0/); // live file says up, the pid is dead
  assert.doesNotMatch(out, /orchestra_up\{orchestrator="b"\} 1/); // alive pid but comm is not pi
  assert.equal((out.match(/orchestra_up\{orchestrator="a"\}/g) ?? []).length, 1); // exactly one up series, the trusted one is gone
  assert.match(out, /orchestra_up_expected\{orchestrator="a"\} 0/); // rested: down is correct
  assert.match(out, /orchestra_up_expected\{orchestrator="b"\} 1/);
  assert.match(out, /orchestra_rounds_started_today\{orchestrator="a"\} 5/);
  assert.match(out, /orchestra_round_fail_streak\{orchestrator="a"\} 2/);
  assert.match(out, /orchestra_session_restarts\{orchestrator="a"\} 1/);
  assert.match(out, /orchestra_owner_question_total\{state="open"\} 1/);
  assert.match(out, /orchestra_owner_question_total\{state="answered"\} 1/);
  assert.match(out, /orchestra_owner_answer_seconds 3700/); // answered timestamp minus asked, not mtime
  assert.match(out, /orchestra_seat_window_used_pct\{seat="s1",window="5h"\} 40/);
  assert.doesNotMatch(out, /window="nan"/); // non-finite values are skipped, not exported
  assert.match(out, /# a: live file says up=true but the pid is gone/);
  assert.ok(!existsSync(join(home, "state", "board.db")), "must not create board.db when it is missing");
  // a loop.json without .by must not crash the exporter
  writeFileSync(join(home, "state", "loop.json"), JSON.stringify({ rested: {} }));
  scrape();
  rmSync(home, { recursive: true, force: true });
});

test("a live board.db yields card state, transition and cycle series", () => {
  mkdirSync(join(home, "state"), { recursive: true });
  const db = new DatabaseSync(join(home, "state", "board.db"));
  db.exec(
    "CREATE TABLE card(id INTEGER PRIMARY KEY, title TEXT NOT NULL, why TEXT, project TEXT NOT NULL, asked_by TEXT, col TEXT NOT NULL, prio INTEGER, after TEXT, lease INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL, claim TEXT, kind TEXT, attempt INTEGER, author_family TEXT)",
  );
  db.exec("CREATE TABLE log(card INTEGER NOT NULL, at INTEGER NOT NULL, who TEXT, text TEXT NOT NULL)");
  const t0 = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO card (id, title, project, col, created, updated) VALUES (1, 't', 'a', 'done', ?, ?)").run(t0 - 3600, t0 + 1);
  db.prepare("INSERT INTO card (id, title, project, col, created, updated) VALUES (2, 'old', 'a', 'done', ?, ?)").run(t0 - 30 * 86400, t0 - 8 * 86400); // done 8 days ago: outside the window
  db.prepare("INSERT INTO log (card, at, text) VALUES (1, ?, 'ready -> done: proven')").run(t0 - 3599);
  db.prepare("INSERT INTO log (card, at, text) VALUES (1, ?, 'note: see ready -> done in the log')").run(t0 - 3000); // a note containing " -> done" must not distort the cycle
  db.close();
  const out = scrape();
  assert.match(out, /orchestra_card_state\{orchestrator="a",state="done"\} 2/);
  assert.match(out, /orchestra_card_transitions_total\{orchestrator="a"\} 1/); // the note with "->" does not count
  assert.match(out, /orchestra_card_cycle_seconds\{orchestrator="a"\} 1/); // created -> the done transition; the 8-day-old card is excluded
  rmSync(home, { recursive: true, force: true });
});

const withExclusiveLock = async (file, fn, holdMs = 350) => {
  const code = `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { timeout: 1000 });
    db.exec("PRAGMA locking_mode=EXCLUSIVE");
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO log(card,at,who,text) VALUES (1,0,'holder','lock')");
    console.log("locked");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.argv[2]));`;
  const holder = spawn(process.execPath, ["-e", code, file, String(holdMs)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    let buf = "";
    holder.stdout.on("data", (d) => {
      buf += d;
      if (buf.includes("locked")) resolve();
    });
    holder.once("exit", (c) => reject(new Error(`holder exited ${c}`)));
  });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  try {
    return await fn();
  } finally {
    await exited;
  }
};

test("the exporter waits for a transient SQLite lock instead of skipping card metrics", async () => {
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "projects.json"), JSON.stringify({ orchestrators: { a: {} } }));
  const file = join(home, "state", "board.db");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE card(id INTEGER PRIMARY KEY, title TEXT NOT NULL, project TEXT NOT NULL, col TEXT NOT NULL, prio INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL)",
  );
  db.exec("CREATE TABLE log(card INTEGER, at INTEGER, who TEXT, text TEXT)");
  const t0 = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO card VALUES (1, 't', 'a', 'done', 2, ?, ?)").run(t0 - 3600, t0);
  db.prepare("INSERT INTO log VALUES (1, ?, 'a', 'ready -> done: proven')").run(t0 - 3599);
  db.exec("PRAGMA journal_mode=WAL");
  db.close();
  let out;
  let waited = 0;
  await withExclusiveLock(file, () => {
    const started = Date.now();
    out = scrape();
    waited = Date.now() - started;
  });
  assert.ok(waited >= 250, `metrics waited for the lock to clear (waited ${waited} ms)`);
  assert.match(out, /orchestra_card_state\{orchestrator="a",state="done"\} 1/);
  assert.doesNotMatch(out, /board\.db unreadable/);
  rmSync(home, { recursive: true, force: true });
});
