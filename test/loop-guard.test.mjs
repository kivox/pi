import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const load = (f) => createJiti(import.meta.url).import(`../extensions/${f}.ts`, { default: true });

function fakePi() {
  const on = {};
  return {
    on: (e, f) => {
      (on[e] ??= []).push(f);
    },
    emit: async (e, ev) => {
      let last;
      for (const f of on[e] ?? []) last = await f(ev);
      return last;
    },
  };
}

test("loop-guard blocks repeated identical tool calls and resets on change or settle", async () => {
  const pi = fakePi();
  (await load("loop-guard"))(pi);

  for (let i = 1; i <= 3; i++) {
    const r = await pi.emit("tool_call", { toolCallId: `c${i}`, toolName: "read", input: { path: "a.ts", start: 1 } });
    assert.equal(r, undefined);
  }
  const blocked = await pi.emit("tool_call", { toolCallId: "c4", toolName: "read", input: { start: 1, path: "a.ts" } });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /Loop guard: read called 4 times/);

  // Different input resets the repeat counter
  const ok = await pi.emit("tool_call", { toolCallId: "c5", toolName: "read", input: { path: "b.ts" } });
  assert.equal(ok, undefined);

  // Settling resets state
  await pi.emit("agent_settled", {});
  const afterSettle = await pi.emit("tool_call", { toolCallId: "c6", toolName: "read", input: { path: "a.ts", start: 1 } });
  assert.equal(afterSettle, undefined);
});

test("loop-guard blocks after 3 consecutive identical tool errors and resets on success", async () => {
  const pi = fakePi();
  (await load("loop-guard"))(pi);

  for (let i = 1; i <= 3; i++) {
    const r = await pi.emit("tool_call", { toolCallId: `e${i}`, toolName: "bash", input: { command: "false" } });
    assert.equal(r, undefined);
    await pi.emit("tool_execution_end", { toolCallId: `e${i}`, toolName: "bash", isError: true });
  }
  const blocked = await pi.emit("tool_call", { toolCallId: "e4", toolName: "bash", input: { command: "false" } });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /failed 3 times consecutively/);

  // A successful tool call clears error streak
  await pi.emit("tool_call", { toolCallId: "ok1", toolName: "bash", input: { command: "true" } });
  await pi.emit("tool_execution_end", { toolCallId: "ok1", toolName: "bash", isError: false });
  const recovered = await pi.emit("tool_call", { toolCallId: "e5", toolName: "bash", input: { command: "false" } });
  assert.equal(recovered, undefined);
});
