// Turns a pi session started by `pio` into a named orchestrator: a fixed address, an inbox it answers from, and a live status.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openBoard } from "../lib/board.mjs";
import { ensure, readJson, STATE, toOutbox, writeJson } from "../lib/home.mjs";
import { appendLedger } from "../lib/ledger.mjs";
import { orchestratorName } from "../lib/session.mjs";

type Message = { from: string; text: string; route?: unknown };
type Text = { type: string; text?: string };

// Many hosts give /tmp a small quota, and pi keeps subagent transcripts in the temp folder.
if (!process.env.TMPDIR) {
  const dir = join(homedir(), ".cache/orchestra/tmp");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.TMPDIR = dir;
  } catch {}
}

function seats(): string | undefined {
  const d = readJson(join(STATE, "availability.json"), undefined);
  if (!d?.seats) return undefined;
  const now = Date.now() / 1000;
  const rows = Object.entries(d.seats as Record<string, { ok?: boolean }>).filter(([k]) => !k.startsWith("api:"));
  const parked = (k: string) => (readJson(join(STATE, "cool", `${k}.json`), {}).until ?? 0) > now;
  const live = rows.filter(([k, r]) => r.ok && !parked(k)).length;
  return `seats ${live}/${rows.length}${now - d.generated_at > 1800 ? " (stale)" : ""}`;
}

export default function (pi: ExtensionAPI) {
  // A shell without a timeout blocked an orchestrator for 12 minutes ('find /'). Give every shell call a
  // default ceiling, in every session; a command that needs longer asks for it (or runs in the background)
  // explicitly. Registered before the orchestrator gate so the owner's terminal is covered too.
  pi.on("tool_call", (event) => {
    if ((event as { toolName?: string }).toolName === "bash") {
      const input = (event as { input: { command: string; timeout?: number } }).input;
      if (input.timeout === undefined) input.timeout = 600; // seconds; pi caps at 2^31 ms
    }
  });
  const name = orchestratorName();
  const actor = name ?? (process.env.PI_SUBAGENT_CHILD ? "subagent" : "owner");
  const tools = new Map<string, { start: number; card?: number; tool: string }>();
  const inherited = process.env.PI_SUBAGENT_CHILD && process.env.ORCH_TRACE;
  let toolSeq = 0;
  let turn = "",
    session = "",
    start = 0,
    trace: string | undefined;
  const context = () => ({ actor, project: name, session, correlation_id: trace });
  pi.on("agent_start", (_e, ctx) => {
    turn = randomUUID();
    trace = process.env.ORCH_TRACE || turn;
    process.env.ORCH_TRACE = trace;
    session = ctx.sessionManager.getSessionId();
    start = Date.now();
  });
  pi.on("tool_call", (e) => {
    tools.set(e.toolCallId, { start: Date.now(), tool: e.toolName, card: e.toolName === "board" ? (e.input as { id?: number }).id : undefined });
  });
  const finishTool = (id: string, ok: boolean) => {
    const t = tools.get(id);
    if (!t) return;
    tools.delete(id);
    appendLedger({
      ...context(),
      kind: "tool",
      source: "tool",
      source_id: `${turn}:${id}:${++toolSeq}`,
      card: t.card,
      ok,
      ms: Date.now() - t.start,
      meta: { turn, tool: t.tool },
    });
  };
  pi.on("tool_execution_end", (e) => finishTool(e.toolCallId, !e.isError));
  pi.on("agent_end", (e) => {
    for (const id of tools.keys()) finishTool(id, false);
    const messages = e.messages.filter((m) => m.role === "assistant");
    const last = messages.at(-1);
    if (!turn) return;
    // Account each model separately, even when the final response came from another provider.
    for (const [i, m] of messages.entries()) {
      if (m.usage)
        appendLedger({
          ...context(),
          kind: "turn",
          source: "usage",
          source_id: `${turn}:${i}`,
          provider: m.provider,
          model: m.model,
          tokens_in: m.usage.input,
          tokens_out: m.usage.output,
          cost_usd: m.usage.cost?.total,
          meta: { turn, cacheRead: m.usage.cacheRead, cacheWrite: m.usage.cacheWrite },
        });
    }
    appendLedger({
      ...context(),
      kind: "turn",
      source: "turn",
      source_id: turn,
      provider: last?.provider,
      model: last?.model,
      ok: !!last && last.stopReason !== "error" && last.stopReason !== "aborted",
      ms: Date.now() - start,
    });
  });
  pi.on("agent_settled", () => {
    if (!inherited && process.env.ORCH_TRACE === trace) delete process.env.ORCH_TRACE;
  });
  if (!name) return;
  pi.events.on("intercom:session-identity", (r) => (r as { claim(id: string): void }).claim(name));

  const inbox = ensure("inbox", name);
  const statusFile = join(ensure("live"), `${name}.json`);
  let status: Record<string, unknown> = {};
  const live = (change: object) => {
    status = { ...status, ...change, pid: process.pid, at: Date.now() };
    try {
      writeJson(statusFile, status);
    } catch {}
  };

  let routes: unknown[] = [];
  let loop = false;
  let last = "";
  let failed = false;
  let reading = false;
  // A turn leaves through the outbox. When writing it fails (a full disk, for instance), it is kept here and
  // retried: the text, the reply routes and the ROUND decision are all in it, and a drop loses them for good.
  let pending: { trace?: string; text: string; failed: boolean; loop: boolean; routes: unknown[] }[] = [];
  const flush = () => {
    for (const t of [...pending]) {
      try {
        const { trace, ...payload } = t;
        toOutbox({ kind: "turn", agent: name, ...payload }, trace);
        pending = pending.filter((x) => x !== t);
      } catch {}
    }
  };
  let timers: ReturnType<typeof setInterval>[] = [];

  // Work rounds run on the loop route; a message from the owner moves the session back to the best models.
  const route = async (id: string, ctx: ExtensionContext) => {
    if (ctx.model?.provider !== "auto" || ctx.model.id === id) return;
    const model = ctx.modelRegistry.find("auto", id);
    if (model) await pi.setModel(model);
  };

  const readInbox = async (ctx: ExtensionContext) => {
    if (reading) return;
    reading = true;
    try {
      for (const f of fs
        .readdirSync(inbox)
        .filter((x) => x.endsWith(".json"))
        .sort()) {
        const file = join(inbox, f);
        const m: Message | undefined = readJson(file, undefined);
        const idle = ctx.isIdle();
        if (!m?.text || (m.from === "loop" && !idle)) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (idle) await route(m.from === "owner" ? "smart" : "loop", ctx);
        pi.sendUserMessage(m.text, idle ? undefined : { deliverAs: "steer" });
        if (m.from === "loop") loop = true;
        else if (m.route) routes.push(m.route);
        fs.rmSync(file, { force: true });
        if (idle) break; // the next one goes in once this run is streaming
      }
    } catch {
    } finally {
      reading = false;
    }
  };

  const footer = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus("seats", seats());
    try {
      const board = openBoard({ me: name });
      const mine = board.cards({ project: name });
      board.close();
      const doing = mine.filter((c) => c.col === "doing").map((c) => `#${c.id} ${c.title}`);
      const count = (col: string) => mine.filter((c) => c.col === col).length;
      ctx.ui.setStatus("board", `${doing[0] ? `${doing[0].slice(0, 60)}  ` : ""}${count("ready")} ready, ${count("blocked")} blocked`);
    } catch {}
  };

  pi.on("session_start", (_e, ctx) => {
    if (pi.getSessionName() !== name) pi.setSessionName(name);
    live({ busy: false, up: true });
    for (const t of timers) clearInterval(t);
    timers = [setInterval(() => void readInbox(ctx), 1500), setInterval(() => footer(ctx), 60_000), setInterval(flush, 30_000)];
    timers[1].unref?.();
    timers[2].unref?.();
    flush();
    footer(ctx);
  });
  pi.on("session_shutdown", () => {
    for (const t of timers) clearInterval(t);
    flush();
    live({ busy: false, up: false });
  });
  pi.on("agent_start", () => live({ busy: true, since: Date.now(), lastToolAt: Date.now(), toolRunning: false }));
  // A tool that runs for minutes (a seat wait, a CI sleep) is work, not silence. Refresh the stamp while it runs.
  let toolDepth = 0;
  let beat: ReturnType<typeof setInterval> | undefined;
  const touch = () => live({ lastToolAt: Date.now(), toolRunning: toolDepth > 0 });
  pi.on("tool_call", () => {
    toolDepth++;
    touch();
    if (!beat) {
      beat = setInterval(touch, 30_000);
      beat.unref?.();
    }
  });
  pi.on("tool_execution_end", () => {
    toolDepth = Math.max(0, toolDepth - 1);
    touch();
    if (toolDepth === 0 && beat) {
      clearInterval(beat);
      beat = undefined;
    }
  });
  pi.on("agent_end", (e) => {
    const m = [...e.messages].reverse().find((x) => x.role === "assistant") as { content?: Text[]; stopReason?: string; errorMessage?: string } | undefined;
    if (!m) return;
    failed = m.stopReason === "error" || m.stopReason === "aborted";
    last = failed
      ? `Stopped: ${m.errorMessage ?? m.stopReason}`
      : (m.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n")
          .trim();
  });
  // agent_end can be followed by a retry or a queued message; settled means it is really finished.
  pi.on("agent_settled", (_e, ctx) => {
    toolDepth = 0;
    if (beat) {
      clearInterval(beat);
      beat = undefined;
    }
    live({ busy: false, toolRunning: false });
    footer(ctx);
    if (routes.length || loop) pending.push({ trace, text: last, failed, loop, routes: [...routes] });
    flush();
    routes = [];
    loop = false;
    last = "";
    failed = false;
  });
}
