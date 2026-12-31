import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const load = (f) => createJiti(import.meta.url).import(`../extensions/${f}.ts`, { default: true });

function fakePi() {
  const on = {};
  const tools = {};
  return {
    on: (e, f) => {
      (on[e] ??= []).push(f);
    },
    registerTool: (t) => {
      tools[t.name] = t;
    },
    emit: async (e, ev, ctx) => {
      let last;
      for (const f of on[e] ?? []) last = await f(ev, ctx);
      return last;
    },
    tools,
  };
}

function projection() {
  return {
    entries: [
      { sourceEntry: { id: "u1", type: "message" }, messages: [{ role: "user", content: "first question" }] },
      {
        sourceEntry: { id: "a1", type: "message" },
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "checking" },
              { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
            ],
          },
        ],
      },
      {
        sourceEntry: { id: "r1", type: "message" },
        messages: [{ role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "x".repeat(4000) }] }],
      },
      { sourceEntry: { id: "a2", type: "message" }, messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] },
      { sourceEntry: { id: "c1", type: "custom_message" }, messages: [{ role: "custom", content: "note" }] },
      { sourceEntry: { id: "k1", type: "compaction" }, messages: [{ role: "compactionSummary", summary: "earlier work" }] },
    ],
  };
}

function ctxFor(percent = 0.1) {
  const proj = projection();
  return {
    sessionManager: { buildSessionProjection: () => proj },
    getContextUsage: () => ({ tokens: Math.round(4000000 * percent), contextWindow: 4000000, percent: percent * 100 }),
  };
}

test("context_prune list shows visible entries with ids, kinds, sizes and editability", async () => {
  const pi = fakePi();
  (await load("context-prune"))(pi);
  const tool = pi.tools.context_prune;
  assert.ok(tool, "context_prune tool is registered");
  const res = await tool.execute("t1", { action: "list" }, undefined, undefined, ctxFor());
  const text = res.content[0].text;
  assert.match(text, /Context: 6 visible entries/);
  assert.match(text, /\[0\] u1 user .*\[droppable\].*first question/);
  assert.match(text, /\[1\] a1 assistant .*\[droppable\]/);
  assert.match(text, /\[2\] r1 toolResult\(bash\) 1\.0k tok \[clearable\]/);
  assert.match(text, /\[4\] c1 custom .*\[droppable\]/);
  assert.match(text, /\[5\] k1 summary .*earlier work/);
  assert.doesNotMatch(
    text.split("\n").find((l) => l.startsWith("[5]")),
    /clearable|droppable/,
  );
});

test("dropping a tool result clears it with the OpenCode placeholder; dropping a user message omits it", async () => {
  const pi = fakePi();
  (await load("context-prune"))(pi);
  const tool = pi.tools.context_prune;
  const res = await tool.execute("t1", { action: "drop", targets: ["r1", "0"] }, undefined, undefined, ctxFor());
  assert.match(res.content[0].text, /Queued 2 context edit\(s\)/);
  const out = await pi.emit("turn_end", { entries: [] }, ctxFor());
  assert.equal(out.entries.length, 2);
  const byId = Object.fromEntries(out.entries.map((e) => [e.targetId, e]));
  assert.equal(byId.u1.type, "context_edit");
  assert.equal(byId.u1.replacement, null);
  assert.deepEqual(byId.r1.replacement, { content: "[Old tool result content cleared]" });
  // pending cleared after the boundary
  assert.equal(await pi.emit("turn_end", { entries: [] }, ctxFor()), undefined);
});

test("dropping an assistant message with tool calls also omits its tool results", async () => {
  const pi = fakePi();
  (await load("context-prune"))(pi);
  const tool = pi.tools.context_prune;
  await tool.execute("t1", { action: "drop", targets: ["a1"] }, undefined, undefined, ctxFor());
  const out = await pi.emit("agent_before_settle", { entries: [] }, ctxFor());
  const byId = Object.fromEntries(out.entries.map((e) => [e.targetId, e]));
  assert.deepEqual(Object.keys(byId).sort(), ["a1", "r1"]);
  assert.equal(byId.a1.replacement, null);
  assert.equal(byId.r1.replacement, null);
});

test("unknown or non-editable targets change nothing", async () => {
  const pi = fakePi();
  (await load("context-prune"))(pi);
  const tool = pi.tools.context_prune;
  const res = await tool.execute("t1", { action: "drop", targets: ["zzzz", "k1"] }, undefined, undefined, ctxFor());
  assert.match(res.content[0].text, /Nothing done/);
  assert.match(res.content[0].text, /zzzz: not found/);
  assert.match(res.content[0].text, /k1 summary.*: not editable/);
  assert.equal(await pi.emit("turn_end", { entries: [] }, ctxFor()), undefined);
});

test("context_prune hints once per 10% usage milestone", async () => {
  const pi = fakePi();
  (await load("context-prune"))(pi);
  assert.equal(await pi.emit("before_agent_start", {}, ctxFor(0.55)), undefined);
  const first = await pi.emit("before_agent_start", {}, ctxFor(0.61));
  assert.equal(first.message.customType, "context-prune-hint");
  assert.equal(first.message.display, false);
  assert.match(first.message.content, /61%/);
  assert.equal(await pi.emit("before_agent_start", {}, ctxFor(0.68)), undefined);
  assert.ok(await pi.emit("before_agent_start", {}, ctxFor(0.72)));
});
