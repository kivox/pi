// Turns a pi session started by `pio` into a named orchestrator: a fixed address, an inbox it answers from, and a live status.
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openBoard } from "../lib/board.mjs";
import { ensure, readJson, STATE, toInbox, toOutbox, writeJson } from "../lib/home.mjs";
import { orchestratorName } from "../lib/session.mjs";

const FAIL_ALERT_AFTER = 3; // consecutive failed rounds before we tell hq a fresh session is needed
const FRESH_DIR = () => join(STATE, "fresh"); // marker dir the daemon honors for a fresh restart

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
  let failStreak = 0;
  let failAlerted = false;
  // A turn leaves through the outbox. When writing it fails (a full disk, for instance), it is kept here and
  // retried: the text, the reply routes and the ROUND decision are all in it, and a drop loses them for good.
  let pending: { text: string; failed: boolean; loop: boolean; routes: unknown[] }[] = [];
  // Receipts for answered questions are kept the same way until the outbox takes them.
  let receipts: string[] = [];
  const flush = () => {
    for (const id of [...receipts]) {
      try {
        toOutbox({ kind: "received", agent: name, id });
        receipts = receipts.filter((x) => x !== id);
      } catch {}
    }
    for (const t of [...pending]) {
      try {
        toOutbox({ kind: "turn", agent: name, ...t });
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
        // When an orchestrator actually takes the owner's answer, tell the daemon so the card can say
        // "received" (card #336). Only the owner's own answer can confirm; the text is data, never an
        // instruction, and we emit only after sendUserMessage accepted the turn.
        const mm = m.from === "owner" ? /^\[The owner answered your question ([a-z0-9]+)\](?:\n|$)/.exec(m.text ?? "") : null;
        if (mm) {
          receipts.push(mm[1]);
          flush();
        }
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
  // A tool call stuck for half an hour is a hung child, not work (a bash without a ceiling once
  // blocked a session for 4h20m). Say so to the owner once per burst; the tool itself still runs.
  let burstStart = 0;
  let stuckWarned = false;
  const STUCK_MS = Number(process.env.PI_STUCK_MS ?? 30 * 60_000);
  const touch = () => {
    if (toolDepth > 0 && !stuckWarned && burstStart && Date.now() - burstStart > STUCK_MS) {
      stuckWarned = true;
      toOutbox({
        kind: "say",
        route: "PLATFORM/watch",
        agent: name,
        text: `${name}: a tool call has been running for over ${Math.round(STUCK_MS / 60_000)} minutes. Likely a hung child process; check the session.`,
        loud: true,
        mention: false,
        options: [],
      });
    }
    live({ lastToolAt: Date.now(), toolRunning: toolDepth > 0 });
  };
  pi.on("tool_call", () => {
    if (toolDepth === 0) {
      burstStart = Date.now();
      stuckWarned = false;
    }
    toolDepth++;
    touch();
    if (!beat) {
      beat = setInterval(touch, Number(process.env.PI_BEAT_MS ?? 30_000));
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
  pi.on("agent_end", (e, ctx?) => {
    const m = [...e.messages].reverse().find((x) => x.role === "assistant") as
      | { content?: Text[]; stopReason?: string; errorMessage?: string; provider?: string; model?: string }
      | undefined;
    if (!m) return;
    failed = m.stopReason === "error" || m.stopReason === "aborted";
    // Name the model and provider: a bare "Stopped" post cannot be attributed to a route (card #172).
    const who = m.provider || m.model ? ` [${m.provider ?? "?"}/${m.model ?? "?"}]` : "";
    last = failed
      ? `Stopped${who}: ${m.errorMessage ?? m.stopReason}`
      : (m.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n")
          .trim();

    // Card #301: a 413 (request body too large — the outgoing context exceeds what the provider
    // accepts) is an oversized-request fault, not a model fault: no router class matches it, and
    // waiting for agent_settled would sit stuck for hours (foxcorecloud, 04:30Z–12:30Z). Compact
    // immediately so the retry carries a smaller body. Track consecutive round failures and alert
    // hq so a session that cannot recover is never silently dead.
    if (
      failed &&
      /request body|exceeds (?:the )?limit|too large|413|context too long|max(?:imum)?.{0,20}tokens|prompt is too long/i.test(m.errorMessage ?? "")
    ) {
      try {
        if (ctx && typeof ctx.compact === "function") {
          ctx.compact({
            customInstructions:
              "The last request was refused as too large (HTTP 413). The previous turn's body exceeded the provider's limit. Keep only what this card still needs: board state, open questions, decisions, next steps. Drop tool outputs, seat reports and verbatim research text down to one-line conclusions.",
          });
        }
      } catch {}
      return;
    }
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
    if (routes.length || loop) pending.push({ text: last, failed, loop, routes: [...routes] });
    flush();

    // Card #301: repeated failed rounds must not leave an orchestrator silently dead. Once a streak
    // of consecutive failed WORK rounds crosses the threshold, tell hq that this session needs a fresh
    // start from STATE.md (the daemon's liveness loop restarts it; STATE.md carries what matters).
    // Only WORK-round outcomes affect the streak: an owner message or tool-error turn neither advances
    // nor resets it (review: codex4).
    if (loop) {
      if (failed) {
        failStreak++;
        if (failStreak >= FAIL_ALERT_AFTER && !failAlerted) {
          try {
            toInbox("hq", {
              from: name,
              text: `${name}: ${failStreak} consecutive failed rounds (last: ${last}). The session is stuck. Needs a fresh session from STATE.md.`,
            });
            // Only mark as delivered once the write succeeded; otherwise a transient failure suppresses
            // every later alert until a successful turn (review: codex4).
            failAlerted = true;
            // Also drop a fresh-session marker for the daemon: it restarts this orchestrator with a
            // brand-new session (pio new), which reloads STATE.md instead of resuming the stuck one.
            // Written only after the hq alert so the daemon acts once hq has been told (High).
            const d = FRESH_DIR();
            fs.mkdirSync(d, { recursive: true });
            writeJson(join(d, `${name}.json`), { at: Date.now(), due: failStreak, last });
          } catch {}
        }
      } else {
        failStreak = 0;
        failAlerted = false;
      }
    }
    // Compaction is measured against the physical model's window (1M here), so the auto/* virtual
    // limit never applies and background sessions grew past 400k tokens (card #191: 270 USD/day).
    // Compact at the end of a round instead, keeping the work state that matters.
    try {
      const usage = ctx.getContextUsage?.();
      if (usage?.tokens && usage.tokens > 120_000 && !ctx.hasPendingMessages?.())
        ctx.compact({
          customInstructions:
            "Keep the board state: open card numbers and what each still needs, decisions made this session, open owner questions, and the next steps. Drop tool outputs, seat reports already summarised, and research verbatim text; keep one-line conclusions.",
        });
    } catch {}
    routes = [];
    loop = false;
    last = "";
    failed = false;
  });
}
