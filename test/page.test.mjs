// daemon/page.mjs: the board page puts everything waiting on a human first.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "page-"));
const home = join(root, "home");
const state = join(root, "state");
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = state;
mkdirSync(join(state, "live"), { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(home, "projects.json"), JSON.stringify({ orchestrators: { hq: {}, app: {} } }));
for (const n of ["hq", "app"]) writeFileSync(join(state, "live", `${n}.json`), JSON.stringify({ up: true, busy: false, pid: process.pid, at: Date.now() }));

const { createCore } = await import("../daemon/core.mjs");
const { render } = await import("../daemon/page.mjs");
const { openBoard } = await import("../lib/board.mjs");

test("needsYou orders approvals, questions, blocked cards, stale leases and failed outbox; healthy is quiet", () => {
  const board = openBoard({ me: "app" });
  const normal = board.add({ title: "Normal ready", project: "app", ready: true }).card;
  const blocked = board.add({ title: "Blocked by DNS <token>", project: "app", ready: true }).card;
  board.move(blocked.id, "blocked", "waiting on owner");
  const dep = board.add({ title: "Blocked on dependency", project: "app", prio: 1, after: [normal.id], ready: true }).card;
  board.move(dep.id, "blocked", "waiting on dependency");
  const stale = board.add({ title: "Stale leased", project: "app", ready: true }).card;
  board.take(stale.id, "subq");
  board.close();
  const db = new DatabaseSync(join(state, "board.db"));
  db.prepare("UPDATE card SET lease=? WHERE id=?").run(1, stale.id);
  db.close();

  mkdirSync(join(state, "questions"), { recursive: true });
  const now = Date.now();
  // The approval is newer than one question but older than the other: approvals still come first.
  writeFileSync(
    join(state, "questions", "a1.json"),
    JSON.stringify({
      id: "a1",
      agent: "app",
      question: "Deploy v2?",
      options: ["Approve once", "Always allow", "No"],
      approve: true,
      at: now - 1000,
      refs: {},
    }),
  );
  writeFileSync(
    join(state, "questions", "q1.json"),
    JSON.stringify({ id: "q1", agent: "hq", question: "Which color?", options: ["red", "blue"], approve: false, at: now - 500, refs: {} }),
  );
  writeFileSync(
    join(state, "questions", "q2.json"),
    JSON.stringify({ id: "q2", agent: "app", question: "Answered?", answer: "yes", options: ["Yes"], approve: false, at: now - 2000, refs: {} }),
  );
  writeFileSync(
    join(state, "questions", "q3.json"),
    JSON.stringify({ id: "q3", agent: "hq", question: `Long ${"z".repeat(450)}`, options: [], approve: false, at: now - 3000, refs: {} }),
  );
  mkdirSync(join(state, "outbox"), { recursive: true });
  writeFileSync(join(state, "outbox", "100-1-0.json.failed"), JSON.stringify({ kind: "say", agent: "app", text: "failed delivery", tries: 5 }));
  writeFileSync(join(state, "outbox", "200-1-1.json"), JSON.stringify({ kind: "say", agent: "app", text: "pending delivery" }));

  const core = createCore();
  const needs = core.needsYou();
  assert.deepEqual(
    needs.map((x) => x.kind),
    ["approval", "question", "question", "blocked", "blocked", "stale", "outbox"],
  );
  assert.deepEqual(
    needs.slice(0, 3).map((x) => x.id),
    ["a1", "q3", "q1"],
  );
  assert.deepEqual(
    needs.filter((x) => x.kind === "blocked").map((x) => x.card),
    [dep.id, blocked.id],
    "blocked cards sort by priority",
  );
  assert.equal(needs.find((x) => x.kind === "stale").card, stale.id);
  assert.equal(needs.find((x) => x.kind === "stale").claim, "app");
  assert.equal(needs.find((x) => x.kind === "outbox").text, "failed delivery");
  assert.equal(needs.find((x) => x.kind === "outbox").tries, 5);
  assert.ok(Number.isFinite(needs.find((x) => x.kind === "outbox").at), "outbox timestamp comes from the file");

  const html = render(core);
  assert.match(html, /<h2>Needs you <span>7<\/span><\/h2>/);
  const needsHtml = html.match(/<section class="needs">[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.ok(needsHtml.includes("Deploy v2?"));
  assert.ok(needsHtml.includes("Approve once / Always allow / No"));
  assert.ok(needsHtml.includes("Which color?"));
  assert.ok(needsHtml.indexOf("Deploy v2?") < needsHtml.indexOf("Which color?"), "approval renders before the newer plain question");
  assert.ok(needsHtml.includes("Blocked by DNS &lt;token&gt;"), "text must be escaped");
  assert.ok(needsHtml.includes(`#${blocked.id}`));
  assert.ok(needsHtml.includes(`after #${normal.id}`), "blocked card shows what it waits for");
  assert.ok(needsHtml.includes(`#${stale.id}`));
  assert.ok(needsHtml.includes("claimed by app"), "stale lease shows the claimant");
  assert.ok(needsHtml.includes("failed delivery"));
  assert.ok(needsHtml.includes("5 tries"));
  assert.ok(needsHtml.includes("…"), "long question text is clipped");
  assert.ok(!needsHtml.includes("z".repeat(450)), "long question text is not rendered in full");
  assert.ok(!needsHtml.includes("Normal ready"));
  assert.ok(!needsHtml.includes("Answered?"));
  assert.ok(!needsHtml.includes("pending delivery"));

  // Resolve everything: no Needs you section at all.
  for (const id of ["a1", "q1", "q3"])
    writeFileSync(join(state, "questions", `${id}.json`), JSON.stringify({ id, agent: "app", question: "answered", answer: "Yes", at: now, refs: {} }));
  rmSync(join(state, "outbox", "100-1-0.json.failed"));
  const db2 = new DatabaseSync(join(state, "board.db"));
  db2.prepare("UPDATE card SET col='done' WHERE id IN (?,?,?)").run(blocked.id, dep.id, stale.id);
  db2.close();
  assert.deepEqual(core.needsYou(), []);
  const quiet = render(core);
  assert.doesNotMatch(quiet, /Needs you/);
  assert.match(quiet, /Orchestra board/);
  assert.ok(quiet.includes(`#${normal.id}`));
});
