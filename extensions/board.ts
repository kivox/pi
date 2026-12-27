// The kanban board inside pi: a tool for orchestrators, and /board for people.
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Board } from "../lib/board.d.mts";
import { ago, type CardView, COLUMNS, type Column, line, openBoard, render } from "../lib/board.mjs";
import { names } from "../lib/home.mjs";
import { orchestratorName } from "../lib/session.mjs";

type Card = CardView;
type Action = { key: string; card?: Card; all: boolean } | undefined;

const fit = (s: string, width: number) => {
  const t = truncateToWidth(s, width, "…");
  return t + " ".repeat(Math.max(0, width - visibleWidth(t)));
};

class BoardView {
  private col = 0;
  private row = 0;
  constructor(
    private cards: Card[],
    private all: boolean,
    private history: (id: number) => { at: number; who: string; text: string }[],
    private theme: Theme,
    private redraw: () => void,
    private close: (a: Action) => void,
    focus?: number,
  ) {
    const c = cards.find((x) => x.id === focus) ?? cards.find((x) => x.col === "doing") ?? cards[0];
    if (c) {
      this.col = COLUMNS.indexOf(c.col);
      this.row = this.in(c.col).findIndex((x) => x.id === c.id);
    }
  }
  private in = (col: Column) => this.cards.filter((c) => c.col === col);
  private get card(): Card | undefined {
    return this.in(COLUMNS[this.col])[this.row];
  }
  handleInput(k: string) {
    if (matchesKey(k, "escape") || matchesKey(k, "ctrl+c") || k === "q") return this.close(undefined);
    const step = (d: number) => {
      this.col = (this.col + d + COLUMNS.length) % COLUMNS.length;
      this.row = Math.min(this.row, Math.max(0, this.in(COLUMNS[this.col]).length - 1));
    };
    if (matchesKey(k, "left") || k === "h") step(-1);
    else if (matchesKey(k, "right") || k === "l") step(1);
    else if (matchesKey(k, "up") || k === "k") this.row = Math.max(0, this.row - 1);
    else if (matchesKey(k, "down") || k === "j") this.row = Math.min(Math.max(0, this.in(COLUMNS[this.col]).length - 1), this.row + 1);
    else if ("nartvbdx".includes(k)) return this.close({ key: k, card: this.card, all: this.all });
    this.redraw();
  }
  invalidate() {}
  render(width: number): string[] {
    const t = this.theme;
    // On a narrow terminal only the columns around the cursor are shown.
    const shown = Math.max(1, Math.min(COLUMNS.length, Math.floor(width / 24)));
    const from = Math.min(Math.max(0, this.col - Math.floor(shown / 2)), COLUMNS.length - shown);
    const cols = COLUMNS.slice(from, from + shown);
    const w = Math.floor((width - (shown - 1) * 2) / shown);
    const height = 14;
    const first = Math.max(0, this.row - Math.floor(height / 2) + 1);
    const cells = cols.map((col) => {
      const cards = this.in(col);
      const active = col === COLUMNS[this.col];
      const start = active ? first : 0;
      const head = t.fg(active ? "accent" : "muted", fit(`${col} ${cards.length}`, w));
      const body = cards.slice(start, start + height / 2).flatMap((c) => {
        const on = active && c.id === this.card?.id;
        const top = fit(`${on ? "›" : " "}${c.prio === 1 ? "!" : " "}${c.title}`, w);
        const sub = fit(
          `   #${c.id}${this.all ? ` ${c.project}` : ""} ${ago(c.updated)}${c.waits.length ? ` after #${c.waits.join(",")}` : ""}${c.stale ? " lease over" : ""}`,
          w,
        );
        return [on ? t.bg("selectedBg", t.fg("text", top)) : t.fg(c.prio === 1 ? "warning" : "text", top), t.fg("dim", sub)];
      });
      return [head, t.fg("borderMuted", "─".repeat(w)), ...body];
    });
    const rows = Math.max(...cells.map((c) => c.length), 4);
    const out = [t.fg("accent", t.bold(` Board${this.all ? "" : " (mine)"}`)), ""];
    for (let i = 0; i < rows; i++) out.push(cells.map((c) => c[i] ?? " ".repeat(w)).join("  "));
    const c = this.card;
    out.push("", t.fg("borderMuted", "─".repeat(width)));
    if (c) {
      out.push(t.bold(truncateToWidth(`#${c.id} ${c.title}`, width)));
      if (c.why) out.push(t.fg("muted", truncateToWidth(c.why.replace(/\s+/g, " "), width)));
      for (const l of this.history(c.id).slice(-4)) out.push(t.fg("dim", truncateToWidth(`${ago(l.at)} ${l.who}: ${l.text.replace(/\s+/g, " ")}`, width)));
    }
    out.push("", t.fg("dim", truncateToWidth("arrows move   n new   t take   r ready   v review   b blocked   d done   x drop   a all/mine   q close", width)));
    return out.map((l) => truncateToWidth(l, width));
  }
}

export default function (pi: ExtensionAPI) {
  const me = orchestratorName();

  if (me)
    pi.registerTool({
      name: "board",
      label: "Board",
      description:
        'The kanban board all orchestrators share. list: your cards, or project=NAME or "all". add: new card (project=NAME asks another orchestrator). take: claim a card or your best ready one. note: progress, renews your 3 h claim. move: to ready, review, blocked or inbox. Code needs take with author family, shell board receipt ID -- COMMAND (or done artifact), and review logging an independent vendor verdict before done. drop, show.',
      promptSnippet: "Shared kanban board: list, add, take, note, move, review, done, drop, show",
      parameters: Type.Object({
        action: StringEnum(["list", "add", "take", "note", "move", "review", "done", "drop", "show"] as const),
        id: Type.Optional(Type.Integer({ description: "Card number" })),
        kind: Type.Optional(StringEnum(["code", "docs", "research"] as const)),
        family: Type.Optional(Type.String({ description: "Author vendor on take or reviewer vendor on review" })),
        verdict: Type.Optional(StringEnum(["pass", "fail"] as const)),
        artifact: Type.Optional(Type.String()),
        title: Type.Optional(Type.String({ description: "add: one outcome, not an activity" })),
        text: Type.Optional(Type.String({ description: "add: why it matters; note: progress; move/done/drop: reason or proof" })),
        project: Type.Optional(Type.String({ description: "add/list: orchestrator name" })),
        to: Type.Optional(StringEnum(["ready", "review", "blocked", "inbox"] as const)),
        prio: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "1 is urgent" })),
        after: Type.Optional(Type.Array(Type.Integer(), { description: "add: cards that must finish first" })),
      }),
      async execute(_id, p) {
        const b = openBoard({ me });
        try {
          const one = (c: Parameters<typeof b.waits>[0]) => line({ ...c, waits: b.waits(c) }, true);
          const full = (c: Parameters<typeof b.waits>[0]) =>
            [
              one(c),
              c.col,
              ...(c.why ? [`Why: ${c.why}`] : []),
              ...b
                .history(c.id)
                .slice(-12)
                .map((l) => `  ${ago(l.at)} ${l.who}: ${l.text}`),
            ].join("\n");
          let text = "";
          if (p.action === "list")
            text = render(b.cards({ project: p.project === "all" ? undefined : ((p.project as string | undefined) ?? me), days: 2 }), p.project === "all");
          else if (p.action === "add") {
            const { card, isNew } = b.add({
              kind: p.kind as Card["kind"] | undefined,
              title: p.title,
              why: p.text,
              project: p.project as string | undefined,
              prio: p.prio,
              after: p.after,
              ready: true,
            });
            text = `${one(card)}${isNew ? ` in ${card.col}` : " exists already"}`;
          } else if (p.action === "take") {
            let c: ReturnType<Board["take"]>;
            try {
              c = b.take(p.id, p.family);
            } catch (e) {
              const held = p.family && /is doing/.test((e as Error).message) && b.get(p.id!)?.claim === me;
              if (!held) throw e;
              c = b.retake(p.id!, p.family!);
            }
            text = c ? full(c) : "nothing is ready";
          } else if (p.action === "review") {
            b.review(p.id, { family: p.family, text: p.text, verdict: p.verdict as "pass" | "fail" | undefined });
            text = full(b.get(p.id));
          } else if (p.action === "note") text = one(b.note(p.id, p.text));
          else if (p.action === "move") text = `${one(b.move(p.id, p.to as string, p.text))} is in ${p.to}`;
          else if (p.action === "done") text = `${one(b.done(p.id, p.text, p.artifact))} is done`;
          else if (p.action === "drop") text = `${one(b.drop(p.id, p.text))} is dropped`;
          else text = full(b.get(p.id));
          return { content: [{ type: "text", text }], details: {} };
        } finally {
          b.close();
        }
      },
    });

  pi.registerCommand("board", {
    description: "Kanban board: /board, /board all, or /board NAME",
    handler: async (args, ctx) => {
      const who = args.trim();
      let all = !me || who === "all";
      const project = names().includes(who) ? who : me;
      let focus: number | undefined;
      // A person is driving, so the board answers as the owner (never blocked by a claim), except take:
      // claiming as the session keeps the claim with the orchestrator, who then notes and finishes it.
      const b = openBoard({ me: "owner" });
      const asMe = () => openBoard({ me: me ?? "owner" });
      try {
        const cards = () => b.cards({ project: all && !names().includes(who) ? undefined : project });
        if (ctx.mode !== "tui") return ctx.ui.notify(render(cards(), all), "info");
        for (;;) {
          const a = await ctx.ui.custom<Action>(
            (tui, theme, _kb, done) => new BoardView(cards(), all, b.history, theme, () => tui.requestRender(), done, focus),
          );
          if (!a) return;
          focus = a.card?.id;
          try {
            if (a.key === "a") all = !all;
            else if (a.key === "n") {
              const title = await ctx.ui.input("New card", "one outcome");
              const owner = title && (await ctx.ui.select("For", names()));
              if (title && owner) focus = b.add({ title, project: owner, ready: true }).card.id;
            } else if (a.card) {
              const id = a.card.id;
              const say = (q: string) => ctx.ui.input(`#${id} ${q}`);
              if (a.key === "t") {
                const family = a.card.kind === "code" ? (process.env.ORCH_FAMILY ?? (await say("author vendor family"))) : undefined;
                if (family || a.card.kind !== "code") {
                  const tb = asMe();
                  try {
                    tb.take(id, family);
                  } catch (e) {
                    const held = family && /is doing/.test((e as Error).message) && tb.get(id)?.claim === (me ?? "owner");
                    if (!held) throw e;
                    tb.retake(id, family);
                  }
                }
              } else if (a.key === "r") b.move(id, "ready");
              else if (a.key === "v") b.move(id, "review");
              else {
                const text = await say(a.key === "b" ? "waits for" : a.key === "d" ? "what was proven, and how" : "why drop it");
                if (text) a.key === "b" ? b.move(id, "blocked", text) : a.key === "d" ? b.done(id, text) : b.drop(id, text);
              }
            }
          } catch (e) {
            ctx.ui.notify((e as Error).message, "warning");
          }
        }
      } finally {
        b.close();
      }
    },
  });
}
