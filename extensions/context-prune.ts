// Model-directed context pruning: the model lists what is currently in its context and
// chooses which parts to drop. Drops are persisted as Pi's append-only context_edit entries at
// the turn_end boundary, so they survive restarts and shrink every later request and the input
// to compaction:
//  - a tool result is replaced with "[Old tool result content cleared]" (OpenCode's placeholder),
//    so the assistant tool_call keeps its matching tool result and the request stays valid;
//  - any other message (user, assistant, custom) is omitted from model context.
// The model decides: nothing is dropped unless it calls the tool. A hint is added when the
// context crosses a usage milestone so the model remembers it can prune before compaction runs.
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const CLEARED = "[Old tool result content cleared]";
const DEFAULT_LIMIT = 80;
const PREVIEW_CHARS = 140;
const NUDGE_AFTER = Number(process.env.CONTEXT_PRUNE_NUDGE_AT ?? 0.6);
const NUDGE_STEP = Number(process.env.CONTEXT_PRUNE_NUDGE_STEP ?? 0.1);

type Message = {
  role?: string;
  content?: unknown;
  summary?: string;
  toolName?: string;
  toolCallId?: string;
  [k: string]: unknown;
};
type ProjectedEntry = { sourceEntry: { id: string; type: string; message?: Message }; messages: unknown[] };

type View = {
  index: number;
  id: string;
  kind: "user" | "assistant" | "toolResult" | "custom" | "summary" | "other";
  toolName?: string;
  toolCallIds: string[];
  tokens: number;
  preview: string;
  editable: boolean;
  mode: "omit" | "clear" | "none";
};
type Replacement = { content: string } | null;

export function messageText(message: Message): string {
  if (typeof message?.summary === "string") return message.summary;
  const c = message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b: any) => {
      if (b?.type === "text") return b.text ?? "";
      if (b?.type === "thinking") return b.thinking ?? "";
      if (b?.type === "image") return "[image]";
      return "";
    })
    .join(" ");
}

function messageChars(message: Message): number {
  let chars = messageText(message).length;
  const c = message?.content;
  if (Array.isArray(c))
    for (const b of c as any[]) {
      if (b?.type === "toolCall") chars += (b.name ?? "").length + JSON.stringify(b.arguments ?? {}).length;
    }
  return chars;
}

export function estimateTokens(message: Message): number {
  return Math.ceil(messageChars(message) / 4);
}

function preview(message: Message): string {
  const text = messageText(message).replace(/\s+/g, " ").trim();
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
}

function toolCallIds(message: Message): string[] {
  const c = message?.content;
  if (!Array.isArray(c)) return [];
  return (c as any[]).filter((b) => b?.type === "toolCall" && typeof b.id === "string").map((b) => b.id);
}

/** Visible entries in the model-visible projection, oldest first. */
export function buildViews(projection: { entries: ProjectedEntry[] }): View[] {
  const views: View[] = [];
  for (const pe of projection.entries) {
    const msgs = (pe.messages ?? []) as Message[];
    if (!msgs.length) continue;
    const kindOf = (m: Message): View["kind"] =>
      m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : m.role === "toolResult" ? "toolResult" : m.role === "custom" ? "custom" : "other";
    const first = msgs[0];
    const kind = kindOf(first);
    const sourceType = pe.sourceEntry.type;
    const editable = sourceType === "custom_message" || (sourceType === "message" && (kind === "user" || kind === "assistant" || kind === "toolResult"));
    const tokens = msgs.reduce((sum, m) => sum + estimateTokens(m), 0);
    const calls = msgs.flatMap(toolCallIds);
    views.push({
      index: views.length,
      id: pe.sourceEntry.id,
      kind: sourceType === "compaction" || sourceType === "branch_summary" ? "summary" : kind,
      toolName: first.toolName,
      toolCallIds: calls,
      tokens,
      preview: preview(first),
      editable,
      mode: !editable ? "none" : kind === "toolResult" ? "clear" : "omit",
    });
  }
  return views;
}

function resolveView(views: View[], raw: string): View | undefined {
  const t = String(raw).trim();
  if (/^\d+$/.test(t)) return views[Number(t)];
  const hits = views.filter((v) => v.id === t || v.id.startsWith(t));
  return hits.length === 1 ? hits[0] : undefined;
}

function fmt(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export default function (pi: ExtensionAPI) {
  // Pending context_edit drafts, target id -> replacement, applied at the next boundary.
  const pending = new Map<string, Replacement>();
  let lastNudge = 0;

  const usage = (ctx: { getContextUsage?: ExtensionContext["getContextUsage"] }) => {
    try {
      return ctx.getContextUsage?.();
    } catch {
      return undefined;
    }
  };

  function drafts(): SessionBoundaryDraft[] {
    const out = [...pending].map(([targetId, replacement]) => ({ type: "context_edit" as const, targetId, replacement }));
    pending.clear();
    return out;
  }

  const flush = (event: { entries: SessionBoundaryDraft[] }): { entries: SessionBoundaryDraft[] } | undefined => {
    if (!pending.size) return undefined;
    return { entries: [...event.entries, ...drafts()] };
  };

  pi.on("session_start", () => {
    lastNudge = 0;
  });
  pi.on("turn_end", async (event) => flush(event));
  pi.on("agent_before_settle", async (event) => flush(event));

  // A reminder at usage milestones; the model still decides whether to prune.
  pi.on("before_agent_start", (_event, ctx) => {
    const u = usage(ctx);
    if (!u || u.percent == null) return undefined;
    const pct = u.percent / 100;
    if (pct < NUDGE_AFTER) return undefined;
    const mark = Math.floor(pct / NUDGE_STEP) * NUDGE_STEP;
    if (mark <= lastNudge) return undefined;
    lastNudge = mark;
    const tokens = u.tokens != null ? `${u.tokens.toLocaleString()} tokens` : "unknown size";
    return {
      message: {
        customType: "context-prune-hint",
        display: false,
        content:
          `Context is at ${(pct * 100).toFixed(0)}% (${tokens} of ${u.contextWindow.toLocaleString()}). ` +
          `Auto-compaction runs near the limit. If some history is no longer needed, call context_prune with action "list" and drop it (action "drop", targets).`,
      },
    };
  });

  pi.registerTool({
    name: "context_prune",
    label: "Context prune",
    description:
      'Inspect and drop parts of your own context. action "list": show the model-visible entries (index, entry id, kind, size, preview), optionally filtered by minTokens and paged with offset/limit. action "drop": targets are entry ids (or unique prefixes or list indexes); tool results are replaced with "[Old tool result content cleared]" so the tool call stays valid, other messages are omitted. Drops are saved as append-only context edits and applied from the next request on.',
    promptSnippet: "Inspect and drop parts of your own context (list, drop)",
    promptGuidelines: ['When context gets large, call context_prune action "list" and drop entries you no longer need instead of waiting for compaction.'],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("drop")]),
      targets: Type.Optional(Type.Array(Type.String(), { description: "drop: entry ids, unique id prefixes or indexes shown by list" })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "list: first entry index to show" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "list: how many entries to show (default 80)" })),
      minTokens: Type.Optional(Type.Integer({ minimum: 0, description: "list: only entries of at least this estimated size" })),
    }),
    async execute(_toolCallId: string, p: any, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const projection = ctx.sessionManager.buildSessionProjection() as { entries: ProjectedEntry[] };
      const views = buildViews(projection);
      const total = views.reduce((sum, v) => sum + v.tokens, 0);
      const u = usage(ctx);

      if (p.action === "list") {
        const min = p.minTokens ?? 0;
        const filtered = views.filter((v) => v.tokens >= min);
        const offset = p.offset ?? 0;
        const limit = p.limit ?? DEFAULT_LIMIT;
        const shown = filtered.slice(offset, offset + limit);
        const header =
          `Context: ${views.length} visible entries, ~${total.toLocaleString()} tokens (est)` +
          (u?.contextWindow ? ` of ${u.contextWindow.toLocaleString()} (${((total / u.contextWindow) * 100).toFixed(1)}%)` : "") +
          "." +
          (min ? ` Showing entries of at least ${min} tokens.` : "");
        const lines = shown.map(
          (v) =>
            `[${v.index}] ${v.id} ${v.kind}${v.toolName ? `(${v.toolName})` : ""} ${fmt(v.tokens)} tok${v.editable ? (v.mode === "clear" ? " [clearable]" : " [droppable]") : ""} | ${v.preview}`,
        );
        const footer = filtered.length > offset + limit ? `\n… ${filtered.length - offset - limit} more; use offset=${offset + limit}.` : "";
        const howto =
          '\nUse action "drop" with targets (entry ids or indexes): tool results become "[Old tool result content cleared]"; user, assistant and custom messages are omitted. Dropping an assistant message that made tool calls also omits its tool results.';
        return { content: [{ type: "text", text: `${header}\n${lines.join("\n")}${footer}${howto}` }], details: {} };
      }

      const targets = p.targets ?? [];
      if (!Array.isArray(targets) || targets.length === 0) {
        return {
          content: [{ type: "text", text: 'No targets given. Call context_prune with action "list" first, then action "drop" with targets.' }],
          details: {},
        };
      }
      const resultByToolCallId = new Map<string, View[]>();
      for (const pe of projection.entries) {
        const msgs = (pe.messages ?? []) as Message[];
        for (const m of msgs) {
          if (m.role === "toolResult" && typeof m.toolCallId === "string") {
            const view = views.find((v) => v.id === (pe.sourceEntry as { id: string }).id);
            if (view) resultByToolCallId.set(m.toolCallId, [...(resultByToolCallId.get(m.toolCallId) ?? []), view]);
          }
        }
      }
      const drop = new Map<string, Replacement>();
      const problems: string[] = [];
      const describe = (v: View) => `${v.id} ${v.kind}${v.toolName ? `(${v.toolName})` : ""} ${fmt(v.tokens)} tok`;
      for (const raw of targets) {
        const v = resolveView(views, String(raw));
        if (!v) {
          problems.push(`${raw}: not found (use an id or index from action "list")`);
          continue;
        }
        if (!v.editable) {
          problems.push(`${describe(v)}: not editable (only user, assistant, toolResult and custom messages can be dropped)`);
          continue;
        }
        if (v.kind === "assistant" && v.toolCallIds.length) {
          drop.set(v.id, null);
          for (const callId of v.toolCallIds) for (const r of resultByToolCallId.get(callId) ?? []) drop.set(r.id, null);
        } else if (v.kind === "toolResult") {
          drop.set(v.id, { content: CLEARED });
        } else {
          drop.set(v.id, null);
        }
      }
      if (!drop.size) {
        return { content: [{ type: "text", text: `Nothing done. ${problems.join("; ")}` }], details: {} };
      }
      const saved = views.filter((v) => drop.has(v.id)).reduce((sum, v) => sum + v.tokens, 0);
      for (const [id, replacement] of drop) pending.set(id, replacement);
      const lines = views.filter((v) => drop.has(v.id)).map((v) => `${describe(v)} -> ${drop.get(v.id) === null ? "omitted" : "cleared to placeholder"}`);
      const text =
        `Queued ${drop.size} context edit(s), about ${saved.toLocaleString()} tokens (est) freed; context after: ~${Math.max(0, total - saved).toLocaleString()} tokens. ` +
        `Applied at the end of this turn.\n${lines.join("\n")}` +
        (problems.length ? `\nSkipped: ${problems.join("; ")}` : "");
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
