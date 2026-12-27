// bin/metrics exporter slice (#202): process-checked up, expected-up, board, question and seat series.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "orch-m-"));
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
const root = join(import.meta.dirname, "..");

test("the exporter reports process-checked up, board, question and seat series", () => {
  mkdirSync(join(home, "state", "live"), { recursive: true });
  mkdirSync(join(home, "state", "questions"), { recursive: true });
  writeFileSync(join(home, "projects.json"), JSON.stringify({ orchestrators: { a: {}, b: {} } }));
  // "a" claims up with a dead pid and is rested; "b" is up with the live exporter's own pid.
  writeFileSync(join(home, "state", "live", "a.json"), JSON.stringify({ up: true, pid: 999999999, busy: false }));
  writeFileSync(join(home, "state", "live", "b.json"), JSON.stringify({ up: true, pid: process.pid, busy: false }));
  writeFileSync(join(home, "state", "loop.json"), JSON.stringify({ by: { a: { count: 5, fails: 2 } }, rested: { a: 1 }, restarts: { a: 1 } }));
  writeFileSync(join(home, "state", "questions", "q1.json"), JSON.stringify({ id: "q1", question: "ok?", options: ["a|b"], at: Date.now() - 3_600_000 }));
  writeFileSync(
    join(home, "state", "questions", "q2.json"),
    JSON.stringify({ id: "q2", question: "hi?", options: ["a|b"], at: Date.now() - 7_200_000, answer: "yes" }),
  );
  writeFileSync(
    join(home, "state", "availability.json"),
    JSON.stringify({
      seats: {
        s1: {
          windows: [
            { name: "5h", used_pct: 40 },
            { name: "weekly", used_pct: 5 },
          ],
        },
      },
    }),
  );
  const out = execFileSync("node", [join(root, "bin", "metrics")], { encoding: "utf8" });
  assert.match(out, /orchestra_up\{orchestrator="a"\} 0/); // live file says up, the pid is dead
  assert.match(out, /orchestra_up\{orchestrator="b"\} 1/);
  assert.match(out, /orchestra_up_expected\{orchestrator="a"\} 0/); // rested: down is correct
  assert.match(out, /orchestra_up_expected\{orchestrator="b"\} 1/);
  assert.match(out, /orchestra_round_total\{orchestrator="a",outcome="ok"\} 3/);
  assert.match(out, /orchestra_round_total\{orchestrator="a",outcome="fail"\} 2/);
  assert.match(out, /orchestra_session_restart_total\{orchestrator="a"\} 1/);
  assert.match(out, /orchestra_owner_question_total\{state="open"\} 1/);
  assert.match(out, /orchestra_owner_question_total\{state="answered"\} 1/);
  assert.match(out, /orchestra_seat_window_used_pct\{seat="s1",window="5h"\} 40/);
  assert.match(out, /# a: live file says up=true but the pid is gone/);
  rmSync(home, { recursive: true, force: true });
});

test("a live board.db yields card state and cycle series", () => {
  mkdirSync(join(home, "state"), { recursive: true });
  const db = new DatabaseSync(join(home, "state", "board.db"));
  db.exec(
    "CREATE TABLE card(id INTEGER PRIMARY KEY, title TEXT NOT NULL, why TEXT, project TEXT NOT NULL, asked_by TEXT, col TEXT NOT NULL, prio INTEGER, after TEXT, lease INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL, claim TEXT, kind TEXT, attempt INTEGER, author_family TEXT)",
  );
  db.exec("CREATE TABLE log(card INTEGER NOT NULL, at INTEGER NOT NULL, who TEXT, text TEXT NOT NULL)");
  const t0 = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO card (id, title, project, col, created, updated) VALUES (1, 't', 'a', 'done', ?, ?)").run(t0 - 3600, t0);
  db.prepare("INSERT INTO log (card, at, text) VALUES (1, 1000, 'ready -> done: proven')").run();
  db.close();
  const out = execFileSync("node", [join(root, "bin", "metrics")], { encoding: "utf8" });
  assert.match(out, /orchestra_card_state\{orchestrator="a",state="done"\} 1/);
  assert.match(out, /orchestra_card_transitions_total\{orchestrator="a"\} 1/);
  assert.match(out, /orchestra_card_cycle_seconds\{orchestrator="a"\} 3600/);
  rmSync(home, { recursive: true, force: true });
});
