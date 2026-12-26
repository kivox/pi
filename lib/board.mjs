// The kanban board: one SQLite file shared by every orchestrator, the CLI, the pi extension and the web page.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensure, names, STATE, toInbox, whoami } from "./home.mjs";

export const COLUMNS = ["inbox", "ready", "doing", "review", "blocked", "done"];
const LEASE = 3 * 3600;
const now = () => Math.floor(Date.now() / 1000);
const fail = (m) => {
  throw new Error(m);
};

export function openBoard({ me = whoami(), file = process.env.ORCH_BOARD ?? join(STATE, "board.db"), known = names, notify = toInbox } = {}) {
  ensure();
  // Waiting is not a retry: SQLite's default busy handling is not fair under many writers, so give a write
  // long enough to get through a burst (all transactions here are short; a longer hold is a bug elsewhere).
  const db = new DatabaseSync(file, { timeout: 30_000 });
  // journal_mode=WAL takes a lock. Skip it once the file is already WAL, so a footer poll cannot stall a writer.
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") db.exec("PRAGMA journal_mode=WAL");
  db.exec(`CREATE TABLE IF NOT EXISTS card(id INTEGER PRIMARY KEY, title TEXT NOT NULL, why TEXT, project TEXT NOT NULL, asked_by TEXT, col TEXT NOT NULL,
      prio INTEGER NOT NULL DEFAULT 2, after TEXT, claim TEXT, lease INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS log(card INTEGER NOT NULL, at INTEGER NOT NULL, who TEXT, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS log_card ON log(card);`);
  // Boards made before claims existed get the column added in place.
  if (!db.prepare("SELECT name FROM pragma_table_info('card') WHERE name='claim'").get()) db.exec("ALTER TABLE card ADD COLUMN claim TEXT");
  const id = (v) => Number(String(v ?? "").replace("#", ""));
  const get = (v) => db.prepare("SELECT * FROM card WHERE id=?").get(id(v) || -1) ?? fail(`no card ${v}`);
  const log = (card, text) => db.prepare("INSERT INTO log VALUES(?,?,?,?)").run(card, now(), me, text);
  const tx = (f) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = f();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  /** Unfinished cards this one waits for. */
  const waits = (c) =>
    (c.after ? c.after.split(",").map(Number) : []).filter((x) => {
      const d = db.prepare("SELECT col FROM card WHERE id=?").get(x);
      return d && !["done", "dropped"].includes(d.col);
    });
  const free = (c) => (c.col === "ready" || (c.col === "doing" && c.lease < now())) && !waits(c).length;
  // While a card is claimed and being worked on, only its claimant may act on it. Any other state is shared ground:
  // unclaimed cards are sorted by anyone, and a card in review may be moved by the reviewer. The owner, a person
  // at a terminal, is never blocked.
  const guard = (c) => {
    if (c.claim && c.claim !== me && me !== "owner" && c.col === "doing") fail(`#${c.id} is claimed by ${c.claim}`);
  };
  const tell = (name, text) => {
    if (name && name !== me && known().includes(name)) notify(name, { from: "board", text: `[Board, from ${me}] ${text}` });
  };
  const to = (v, col, text) =>
    tx(() => {
      const c = get(v);
      guard(c);
      db.prepare("UPDATE card SET col=?, lease=?, updated=? WHERE id=?").run(col, col === "doing" ? now() + LEASE : null, now(), c.id);
      log(c.id, `${c.col} -> ${col}${text ? `: ${text}` : ""}`);
      return c;
    });
  const finish = (v, col, text) => {
    if (!text || text.trim().length < 10) fail(col === "done" ? "say what was proven and how" : "say why");
    const c = to(v, col, text);
    tell(c.asked_by, `#${c.id} "${c.title}" is ${col}: ${text}`);
    for (const x of db.prepare("SELECT * FROM card WHERE after IS NOT NULL AND col='ready'").all())
      if (x.after.split(",").includes(String(c.id)) && !waits(x).length) tell(x.project, `#${x.id} "${x.title}" can start: #${c.id} is finished.`);
    return get(c.id);
  };

  return {
    me,
    get,
    waits,
    history: (v) => db.prepare("SELECT * FROM log WHERE card=? ORDER BY at, rowid").all(get(v).id),
    add({ title, why, project = me, prio = 2, after = [], ready = false }) {
      if (!title?.trim()) fail("a card needs a title");
      if (!known().includes(project)) fail(`project must be one of ${known().join(", ")}`);
      if (![1, 2, 3].includes(Number(prio))) fail("prio is 1, 2 or 3");
      const deps = after.map((x) => get(x).id);
      const [card, isNew] = tx(() => {
        const same = db.prepare("SELECT * FROM card WHERE project=? AND lower(title)=lower(?) AND col NOT IN ('done','dropped')").get(project, title.trim());
        if (same) return [same, false];
        // Only its own orchestrator, hq or the owner may put a card straight into ready.
        const col = ready && (project === me || me === "owner" || me === "hq") ? "ready" : "inbox";
        const r = db
          .prepare("INSERT INTO card(title,why,project,asked_by,col,prio,after,created,updated) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(title.trim().slice(0, 200), why ?? null, project, me, col, Number(prio), deps.join(",") || null, now(), now());
        log(Number(r.lastInsertRowid), "created");
        return [get(r.lastInsertRowid), true];
      });
      if (isNew)
        tell(
          project,
          `New card #${card.id}${card.prio === 1 ? " (urgent)" : ""}: ${card.title}${why ? `\nWhy: ${why}` : ""}\nSort it into your board when you are done with the current step.`,
        );
      return { card, isNew };
    },
    /** Claim a card, or the best ready one. Exactly one caller wins; the lease ends after three hours without a note. */
    take(v) {
      return tx(() => {
        const c = v ? get(v) : db.prepare("SELECT * FROM card WHERE project=? AND col IN ('ready','doing') ORDER BY prio, created").all(me).find(free);
        if (!c) return undefined;
        if (!free(c)) fail(`#${c.id} is ${c.col}${waits(c).length ? ` and waits for #${waits(c).join(", #")}` : ""}`);
        db.prepare("UPDATE card SET col='doing', claim=?, lease=?, updated=? WHERE id=?").run(me, now() + LEASE, now(), c.id);
        log(c.id, "taken");
        return get(c.id);
      });
    },
    note(v, text) {
      if (!text?.trim()) fail("write the note");
      return tx(() => {
        const c = get(v);
        guard(c);
        db.prepare("UPDATE card SET updated=?, lease=CASE WHEN col='doing' THEN ? END WHERE id=?").run(now(), now() + LEASE, c.id);
        log(c.id, text);
        return c;
      });
    },
    move(v, col, text) {
      if (!["ready", "review", "blocked", "inbox"].includes(col)) fail("move to ready, review, blocked or inbox; use take, done or drop for the rest");
      if (col === "blocked" && !text) fail("say what it waits for");
      to(v, col, text);
      return get(v);
    },
    done: (v, text) => finish(v, "done", text),
    drop: (v, text) => finish(v, "dropped", text),
    /** Open cards, plus those finished in the last `days`. */
    cards({ project, days = 3 } = {}) {
      const rows = db
        .prepare("SELECT * FROM card WHERE (col NOT IN ('done','dropped') OR (col='done' AND updated>?)) ORDER BY prio, updated DESC")
        .all(now() - days * 86400);
      return rows.filter((c) => !project || c.project === project).map((c) => ({ ...c, waits: waits(c), stale: c.col === "doing" && c.lease < now() }));
    },
    close: () => db.close(),
  };
}

export const ago = (t) => {
  const m = Math.round((now() - t) / 60);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
export const line = (c, withProject = false) =>
  `#${c.id} ${c.prio === 1 ? "! " : ""}${withProject ? `[${c.project}] ` : ""}${c.title}${c.waits?.length ? ` (after #${c.waits.join(", #")})` : ""}${c.stale ? " (lease over)" : ""}${c.asked_by && c.asked_by !== c.project ? ` <- ${c.asked_by}` : ""} ${ago(c.updated)}`;
export function render(cards, withProject = false) {
  const order = ["doing", "review", "blocked", "ready", "inbox", "done"];
  const out = order.flatMap((col) => {
    const r = cards.filter((c) => c.col === col);
    return r.length
      ? [
          `${col.toUpperCase()} (${r.length})`,
          ...r.slice(0, 25).map((c) => `  ${line(c, withProject)}`),
          ...(r.length > 25 ? [`  ... ${r.length - 25} more`] : []),
        ]
      : [];
  });
  return out.join("\n") || "The board is empty.";
}
