import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "orch-"));
process.env.ORCHESTRA_HOME = join(root, "home");
process.env.ORCH_STATE = join(root, "state");
mkdirSync(process.env.ORCHESTRA_HOME);
mkdirSync(join(process.env.ORCH_STATE, "live"), { recursive: true });
writeFileSync(join(process.env.ORCHESTRA_HOME, "projects.json"), JSON.stringify({ orchestrators: { hq: {}, app: { loop: true } } }));
// Both count as running, so nothing tries to start pi.
for (const n of ["hq", "app"])
  writeFileSync(join(process.env.ORCH_STATE, "live", `${n}.json`), JSON.stringify({ up: true, busy: false, pid: process.pid, at: Date.now() }));
const { chunks, createCore, readRound, redact } = await import("../daemon/core.mjs");
const { toOutbox } = await import("../lib/home.mjs");
const until = async (f) => {
  for (let i = 0; i < 60; i++) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail("timed out");
};
const inbox = (n) =>
  readdirSync(join(process.env.ORCH_STATE, "inbox", n)).map((f) => JSON.parse(readFileSync(join(process.env.ORCH_STATE, "inbox", n, f), "utf8")));

test("round endings", () => {
  assert.deepEqual(readRound("Did it.\n\nROUND: wait 90"), { text: "Did it.", minutes: 90 });
  assert.deepEqual(readRound("Did it.\n**ROUND: more**"), { text: "Did it.", minutes: 2 });
  assert.equal(readRound("ROUND: done").minutes, 720);
  assert.equal(readRound("ROUND: wait 0").minutes, 60);
  assert.deepEqual(readRound("no ending"), { text: "no ending", minutes: 45 });
  assert.equal(readRound("ROUND: more\nstill talking").minutes, 45);
});

test("secrets never reach a chat", () => {
  const t = redact(`token ghp_${"a".repeat(36)} url postgres://u:hunter2@db/x bot 1234567890:${"A".repeat(35)}`);
  assert.ok(!/ghp_|hunter2|AAAA/.test(t), t);
  assert.equal(t, "token [hidden] url [hidden] bot [hidden]");
});

test("long text is split at line ends and nothing is lost", () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
  const parts = chunks(text, 500);
  assert.ok(parts.every((p) => p.length <= 500));
  assert.equal(parts.join("\n"), text);
});

test("questions, approvals and routing through channels", async () => {
  const seen = [];
  const channel = (name, quiet) => ({
    name,
    quiet,
    say: async (agent, text, o) => seen.push([name, agent, text, o?.replyTo]),
    ask: async (q) => {
      seen.push([name, "ask", q.question]);
      return `m-${name}`;
    },
  });
  const core = createCore();
  core.addChannel(channel("phone", true));
  core.addChannel(channel("desk", false));
  core.start();

  toOutbox({ kind: "say", agent: "app", text: "small news" });
  toOutbox({ kind: "say", agent: "app", text: "big news", loud: true });
  await until(() => seen.length === 3);
  assert.deepEqual(
    seen.map((x) => `${x[0]}:${x[2]}`),
    ["desk:small news", "phone:big news", "desk:big news"],
  );

  toOutbox({ kind: "ask", agent: "app", text: "Deploy v2?", approve: true });
  await until(() => core.open()[0]?.refs?.desk);
  const q = core.open()[0];
  assert.deepEqual(q.options, ["Approve once", "Always allow", "No"]);
  assert.equal(core.origin("phone", "m-phone"), `q:${q.id}`);
  assert.match(await core.answer(q.id, { index: 1 }, "phone"), /Always allow/);
  assert.match(readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8"), /app: Deploy v2\?/);
  assert.match(await core.answer(q.id, { index: 2 }, "phone"), /Already answered/);
  // A question without options still arrives with buttons: the daemon injects a sane default set.
  toOutbox({ kind: "ask", agent: "app", text: "Continue tonight?" });
  await until(() => core.open().some((x) => x.question === "Continue tonight?"));
  assert.deepEqual(core.open().find((x) => x.question === "Continue tonight?")?.options, ["Yes", "No", "Other (I'll reply)"]);
  assert.match(
    inbox("app")
      .map((m) => m.text)
      .join(),
    /Answer: Always allow/,
  );
  assert.match(await core.answer("../../x", { text: "y" }), /not a question id/);

  seen.length = 0;
  toOutbox({ kind: "turn", agent: "hq", text: "Here you go", routes: [{ via: "phone", id: 7 }] });
  await until(() => seen.length);
  assert.deepEqual(seen, [["phone", "hq", "Here you go", 7]]);

  core.addCommand("ping", "Test", () => "pong");
  assert.equal(await core.command("ping"), "pong");
  assert.match(await core.command("status"), /working|idle/);
  assert.match(await core.command("pause", "app"), /Paused work rounds for app/);
  assert.match(await core.command("nonsense"), /Orchestrators: hq, app/);
  setTimeout(() => process.exit(), 200).unref(); // the timers in core keep running
});

test("a pipe-joined options string splits into real options, and a button click answers with exactly one", async () => {
  const seen = [];
  const channel = { name: "desk", quiet: false, say: async (a, t) => seen.push(t), ask: async (q) => (seen.push(q), `m-${q.id}`) };
  const core = createCore();
  core.addChannel(channel);
  core.start();
  // The garbled-answer bug: a caller passing one pipe-joined string made one giant button.
  toOutbox({ kind: "ask", agent: "app", text: "Which?", options: "Paper-test only|Skip it|Mine it" });
  await until(() => core.open().some((x) => x.question === "Which?"));
  const q = core.open().find((x) => x.question === "Which?");
  assert.deepEqual(q.options, ["Paper-test only", "Skip it", "Mine it"]);
  assert.match(await core.answer(q.id, { index: 2 }, "desk"), /Mine it/);
  const settled = JSON.parse(readFileSync(join(process.env.ORCH_STATE, "questions", `${q.id}.json`), "utf8"));
  assert.equal(settled.answer, "Mine it"); // the settled answer is the one option, not the list
});

test("a typed answer by number or exact label settles like the button, but never widens a mandate", async () => {
  const core = createCore();
  core.addChannel({ name: "desk", quiet: false, say: async () => {}, ask: async (q) => `m-${q.id}` });
  core.start();
  toOutbox({ kind: "ask", agent: "app", text: "Deploy v9?", approve: true });
  await until(() => core.open().some((x) => x.question === "Deploy v9?"));
  const q = core.open().find((x) => x.question === "Deploy v9?");
  // "2" is Always allow; typed, it is capped to Approve once and MANDATES.md stays untouched (owner's rule).
  const before = (() => {
    try {
      return readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8");
    } catch {
      return "";
    }
  })();
  assert.match(await core.answer(q.id, { text: "2" }, "desk"), /standing approval can only be recorded from the button/);
  const settled = JSON.parse(readFileSync(join(process.env.ORCH_STATE, "questions", `${q.id}.json`), "utf8"));
  assert.equal(settled.answer, "Approve once");
  const after = (() => {
    try {
      return readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8");
    } catch {
      return "";
    }
  })();
  assert.equal(after, before);
  // Exact label works for a plain question.
  toOutbox({ kind: "ask", agent: "app", text: "Which colour?", options: ["red", "green", "blue"] });
  await until(() => core.open().some((x) => x.question === "Which colour?"));
  const q2 = core.open().find((x) => x.question === "Which colour?");
  await core.answer(q2.id, { text: "green" }, "desk");
  assert.equal(JSON.parse(readFileSync(join(process.env.ORCH_STATE, "questions", `${q2.id}.json`), "utf8")).answer, "green");
});

test("dangerous approvals are once-only, never a standing mandate", async () => {
  const core = createCore();
  core.addChannel({ name: "desk", quiet: false, say: async () => {}, ask: async (q) => `m-${q.id}` });
  core.start();
  const before = (() => {
    try { return readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8"); } catch { return ""; }
  })();
  // Dangerous text: production deploy via nomad job run.
  toOutbox({ kind: "ask", agent: "app", text: "Deploy v2 to production via nomad job run", approve: true });
  await until(() => core.open().some((x) => x.question.startsWith("Deploy v2")));
  const q = core.open().find((x) => x.question.startsWith("Deploy v2"));
  assert.deepEqual(q.options, ["Approve once", "No"]);
  assert.equal(q.dangerous, true);
  // "No" by button denies; MANDATES untouched.
  assert.equal(await core.answer(q.id, { index: 1 }, "desk"), "Sent to app: No");
  const settled = JSON.parse(readFileSync(join(process.env.ORCH_STATE, "questions", `${q.id}.json`), "utf8"));
  assert.equal(settled.answer, "No");
  assert.equal(readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8"), before);
  // Typed "2" (No) on a dangerous question also denies, never capped to Approve once.
  toOutbox({ kind: "ask", agent: "app", text: "delete database on station", approve: true });
  await until(() => core.open().some((x) => x.question === "delete database on station"));
  const q2 = core.open().find((x) => x.question === "delete database on station");
  assert.deepEqual(q2.options, ["Approve once", "No"]);
  assert.equal(await core.answer(q2.id, { text: "2" }, "desk"), "Sent to app: No");
  assert.equal(readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8"), before);
  // "Approve once" works on a dangerous question; still no standing mandate.
  toOutbox({ kind: "ask", agent: "app", text: "rotate api key on o1", approve: true });
  await until(() => core.open().some((x) => x.question === "rotate api key on o1"));
  const q3 = core.open().find((x) => x.question === "rotate api key on o1");
  assert.deepEqual(q3.options, ["Approve once", "No"]);
  assert.match(await core.answer(q3.id, { index: 0 }, "desk"), /Sent to app: Approve once/);
  assert.equal(readFileSync(join(process.env.ORCHESTRA_HOME, "MANDATES.md"), "utf8"), before);
  // A non-dangerous approval still offers Always allow and can write a mandate.
  toOutbox({ kind: "ask", agent: "app", text: "Deploy v2?", approve: true });
  await until(() => core.open().some((x) => x.question === "Deploy v2?"));
  const q4 = core.open().find((x) => x.question === "Deploy v2?");
  assert.deepEqual(q4.options, ["Approve once", "Always allow", "No"]);
  assert.equal(q4.dangerous, false);
});
