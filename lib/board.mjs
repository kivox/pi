// The kanban board: one SQLite file shared by every orchestrator, the CLI, the pi extension and the web page.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensure, names, STATE, toInbox, whoami } from "./home.mjs";
import { redact } from "./redact.mjs";
import { digest, failure } from "./verify.mjs";

export const COLUMNS = ["inbox", "ready", "doing", "review", "blocked", "done"];
const LEASE = 3 * 3600;
const now = () => Math.floor(Date.now() / 1000);
const fail = (m) => {
  throw new Error(m);
};

function vendor(name) {
  const value = name?.trim().toLowerCase();
  if (!value || value === "unknown") return null;
  return { codex: "openai", claude: "anthropic", gemini: "google" }[value] ?? value;
}

// The first PRAGMA or BEGIN can return SQLITE_BUSY (5), SQLITE_LOCKED (6) or SQLITE_PROTOCOL (15,
// "locking protocol") during a write burst (seen in orchestra-fill at 01:57:28Z and 13:00:17Z).
// Retry with a short synchronous backoff instead of crashing the caller; any other error is thrown at once.
export function retryLocked(fn, { attempts = 6, baseMs = 100 } = {}) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      const lock =
        [5, 6, 15].includes(e?.errcode) ||
        /database( table)? is locked|database is busy|locking protocol|SQLITE_(BUSY|LOCKED|PROTOCOL)/i.test(String(e?.message ?? ""));
      if (attempt >= attempts - 1 || !lock) throw e;
      Atomics.wait(pause, 0, 0, baseMs * 2 ** attempt);
    }
  }
}

// Card columns added after the first schema; checked read-only on every open so the common path does
// not take a write lock (only a real migration does).
const CARD_COLUMNS = { claim: "TEXT", kind: "TEXT NOT NULL DEFAULT 'code'", attempt: "INTEGER NOT NULL DEFAULT 0", author_family: "TEXT" };

// A write transaction holds the SQLite write lock only for its own short statements, but under extreme
// host load a single BEGIN IMMEDIATE can still wait out the whole busy timeout. Every tx() body is
// DB-only (the done check only reads the artifact; notifications and other side effects happen after
// it returns), so tx() can be retried as a whole. Each attempt waits at most 5 s, with up to 6
// attempts and 100..1600 ms backoff: a burst gets
// several fair retries while the worst-case wait stays near the previous single 30 s wait.
const TX_BUSY_TIMEOUT_MS = 5_000;
const TX_RETRY = { attempts: 6, baseMs: 100 };

export function openBoard({
  me = whoami(),
  file = process.env.ORCH_BOARD ?? join(STATE, "board.db"),
  known = names,
  notify = toInbox,
  busyTimeoutMs = TX_BUSY_TIMEOUT_MS,
  txRetry = TX_RETRY,
} = {}) {
  ensure();
  const missing = (conn) => {
    const have = new Set(
      conn
        .prepare("PRAGMA table_info(card)")
        .all()
        .map((row) => row.name),
    );
    const out = Object.keys(CARD_COLUMNS).filter((name) => !have.has(name));
    const reviewHave = conn
      .prepare("PRAGMA table_info(review)")
      .all()
      .some((row) => row.name === "author_family");
    if (!reviewHave) out.push("review.author_family");
    return out;
  };
  const init = (conn) => {
    // journal_mode=WAL takes a lock. Skip it once the file is already WAL, so a footer poll cannot stall a writer.
    if (conn.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") conn.exec("PRAGMA journal_mode=WAL");
    conn.exec(`CREATE TABLE IF NOT EXISTS card(id INTEGER PRIMARY KEY, title TEXT NOT NULL, why TEXT, project TEXT NOT NULL, asked_by TEXT, col TEXT NOT NULL,
      prio INTEGER NOT NULL DEFAULT 2, after TEXT, claim TEXT, lease INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS log(card INTEGER NOT NULL, at INTEGER NOT NULL, who TEXT, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS log_card ON log(card);
    CREATE TABLE IF NOT EXISTS receipt(card INTEGER, attempt INTEGER, command TEXT, exit_code INTEGER, output_hash TEXT,
      output_head TEXT, at INTEGER, path TEXT, size INTEGER);
    CREATE INDEX IF NOT EXISTS receipt_attempt ON receipt(card,attempt,exit_code);
    CREATE TABLE IF NOT EXISTS review(card INTEGER, attempt INTEGER, family TEXT, verdict TEXT, note TEXT, at INTEGER, author_family TEXT);
    CREATE INDEX IF NOT EXISTS review_attempt ON review(card,attempt,verdict);
    CREATE TABLE IF NOT EXISTS feedback(card INTEGER PRIMARY KEY, attempt INTEGER, signature TEXT, summary TEXT, repeats INTEGER, at INTEGER);`);
    // The common path (schema already current) is all reads: no write lock, no contention with writers.
    if (!missing(conn).length) return;
    conn.exec("BEGIN IMMEDIATE");
    try {
      // Re-check inside the write lock: another process may have migrated while we waited.
      for (const name of missing(conn)) {
        if (name === "review.author_family") conn.exec("ALTER TABLE review ADD COLUMN author_family TEXT");
        else conn.exec(`ALTER TABLE card ADD COLUMN ${name} ${CARD_COLUMNS[name]}`);
      }
      conn.exec("COMMIT");
    } catch (e) {
      try {
        conn.exec("ROLLBACK");
      } catch {}
      throw e;
    }
  };
  const db = retryLocked(() => {
    // Keep the init wait short (3 s) so a lock burst cannot freeze a caller for long; normal operations
    // get the long wait back below.
    const conn = new DatabaseSync(file, { timeout: 3_000 });
    try {
      init(conn);
      const wait = Number.isFinite(busyTimeoutMs) ? Math.max(0, Math.trunc(busyTimeoutMs)) : TX_BUSY_TIMEOUT_MS;
      conn.exec(`PRAGMA busy_timeout = ${wait}`);
      return conn;
    } catch (e) {
      try {
        conn.close();
      } catch {}
      throw e;
    }
  });
  const id = (v) => Number(String(v ?? "").replace("#", ""));
  const get = (v) => db.prepare("SELECT * FROM card WHERE id=?").get(id(v) || -1) ?? fail(`no card ${v}`);
  const log = (card, text) => db.prepare("INSERT INTO log VALUES(?,?,?,?)").run(card, now(), me, text);
  const tx = (f) =>
    retryLocked(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const r = f();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw e;
      }
    }, txRetry);
  const clear = (card) => db.prepare("DELETE FROM feedback WHERE card=?").run(card);
  function failed(c, output) {
    const { signature, summary } = failure(redact(output));
    const prior = db.prepare("SELECT signature,repeats FROM feedback WHERE card=?").get(c.id);
    const repeats = prior && prior.signature === signature ? prior.repeats + 1 : 1;
    db.prepare("DELETE FROM feedback WHERE card=?").run(c.id);
    db.prepare("INSERT INTO feedback VALUES(?,?,?,?,?,?)").run(c.id, c.attempt, signature, summary, repeats, Date.now());
    if (repeats >= 3) {
      db.prepare("UPDATE card SET col='blocked',lease=NULL,updated=? WHERE id=?").run(now(), c.id);
      log(c.id, `${c.col} -> blocked: identical failure x3: ${signature.slice(0, 12)}\n${summary}`);
    }
  }
  function verify(c, artifact) {
    if (artifact !== undefined) {
      if (!statSync(artifact, { throwIfNoEntry: false })?.isFile()) fail("artifact must be an existing file");
      const data = readFileSync(artifact);
      if (!data.length) fail("artifact is empty");
      db.prepare("INSERT INTO receipt(card,attempt,path,size,output_hash,at) VALUES(?,?,?,?,?,?)").run(
        c.id,
        c.attempt,
        artifact,
        data.length,
        digest(data),
        Date.now(),
      );
    }
    if (c.kind === "code") {
      const proof = db
        .prepare(`SELECT EXISTS(SELECT 1 FROM receipt WHERE card=? AND attempt=? AND exit_code=0) AS passed,
        EXISTS(SELECT 1 FROM review WHERE card=? AND attempt=? AND verdict='pass' AND family<>author_family
               AND author_family=?) AS reviewed`)
        .get(c.id, c.attempt, c.id, c.attempt, c.author_family);
      if (!artifact && !proof.passed) fail("need a passing board receipt this attempt or --artifact PATH");
      if (!c.author_family) fail(`unknown author family: take #${c.id} --family VENDOR while you hold it`);
      if (!proof.reviewed) fail("need a passing review from a different vendor family this attempt");
    }
    clear(c.id);
  }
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
  const to = (v, col, text, artifact) =>
    tx(() => {
      const c = get(v);
      guard(c);
      if (col === "done") verify(c, artifact);
      if (c.col === "blocked" && col === "ready") db.prepare("UPDATE feedback SET repeats=0 WHERE card=?").run(c.id);
      db.prepare("UPDATE card SET col=?, lease=?, updated=? WHERE id=?").run(col, col === "doing" ? now() + LEASE : null, now(), c.id);
      log(c.id, `${c.col} -> ${col}${text ? `: ${text}` : ""}`);
      return c;
    });
  const finish = (v, col, text, artifact) => {
    if (!text || text.trim().length < 10) fail(col === "done" ? "say what was proven and how" : "say why");
    const c = to(v, col, text, artifact);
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
    add({ kind = "code", title, why, project = me, prio = 2, after = [], ready = false }) {
      if (!["code", "docs", "research"].includes(kind)) fail("kind must be code, docs or research");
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
          .prepare("INSERT INTO card(kind,title,why,project,asked_by,col,prio,after,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(kind, title.trim().slice(0, 200), why ?? null, project, me, col, Number(prio), deps.join(",") || null, now(), now());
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
    take(v, family = process.env.ORCH_FAMILY) {
      return tx(() => {
        const c = v ? get(v) : db.prepare("SELECT * FROM card WHERE project=? AND col IN ('ready','doing') ORDER BY prio, created").all(me).find(free);
        if (!c) return undefined;
        if (!free(c)) fail(`#${c.id} is ${c.col}${waits(c).length ? ` and waits for #${waits(c).join(", #")}` : ""}`);
        db.prepare("UPDATE card SET col='doing', attempt=attempt+1, author_family=?, claim=?, lease=?, updated=? WHERE id=?").run(
          vendor(family),
          me,
          now() + LEASE,
          now(),
          c.id,
        );
        log(c.id, "taken");
        return get(c.id);
      });
    },
    /** Recovery path for "took without --family": the live claimant can adopt a
     * vendor family mid-attempt. The attempt is kept, so receipts and reviews
     * already recorded this attempt stay valid. Nobody else can call this. */
    retake(v, family) {
      return tx(() => {
        const c = get(v);
        if (c.col !== "doing" || c.claim !== me || c.lease < now()) fail(`#${c.id} is ${c.col}`);
        if (!vendor(family)) fail("retake needs a vendor family, e.g. take --family openai");
        if (c.author_family) fail("author family already set; retake cannot change it");
        db.prepare("UPDATE card SET author_family=?, updated=? WHERE id=?").run(vendor(family), now(), c.id);
        log(c.id, `family ${vendor(family)}`);
        return get(c.id);
      });
    },
    receipt(v, { command, exit, output, attempt }) {
      if (!Number.isInteger(exit) || exit < 0 || exit > 255 || typeof output !== "string" || !command?.trim())
        fail("receipt needs command, exit code and output");
      return tx(() => {
        const c = get(v);
        guard(c);
        if (attempt !== undefined && attempt !== c.attempt) fail("attempt changed during command");
        if (["done", "dropped", "blocked"].includes(c.col)) fail(`card is ${c.col}`);
        db.prepare("INSERT INTO receipt(card,attempt,command,exit_code,output_hash,output_head,at) VALUES(?,?,?,?,?,?,?)").run(
          c.id,
          c.attempt,
          redact(command),
          exit,
          digest(output),
          redact(output).slice(0, 200),
          Date.now(),
        );
        if (exit) failed(c, output.trim() ? output : `${command} exited ${exit}`);
        else clear(c.id);
      });
    },
    review(v, { family, verdict, text }) {
      const reviewer = vendor(family);
      if (!reviewer || !["pass", "fail"].includes(verdict) || !text?.trim()) fail("review needs family, verdict pass|fail and text");
      tx(() => {
        const c = get(v);
        // Snapshot the author family: a review only counts while the author
        // family it was recorded against still matches, so adopting a family
        // cannot retroactively launder a same-family or family-less review.
        db.prepare("INSERT INTO review VALUES(?,?,?,?,?,?,?)").run(c.id, c.attempt, reviewer, verdict, text, Date.now(), c.author_family ?? null);
        log(c.id, `review ${reviewer} ${verdict}: ${text}`);
      });
    },
    roundResult(text, isFailure, started) {
      tx(() => {
        const active = db.prepare("SELECT * FROM card WHERE claim=? AND col='doing'").all(me);
        const ids = new Set(Array.from(text.matchAll(/#(\d+)/g), (m) => Number(m[1])));
        const matches = ids.size ? active.filter((c) => ids.has(c.id)) : active;
        if (matches.length !== 1) return;
        const [c] = matches;
        // A recorded failed VERIFY already handled this round, including any hold.
        // A passing receipt proves success; it must not swallow a later failure.
        if (started && db.prepare("SELECT 1 FROM receipt WHERE card=? AND attempt=? AND at>=? AND exit_code<>0").get(c.id, c.attempt, started)) return;
        if (!isFailure) clear(c.id);
        else if (text.trim()) failed(c, text);
      });
    },
    feedback() {
      return db
        .prepare(`SELECT card,summary FROM feedback JOIN card ON card.id=feedback.card
        WHERE claim=? AND col IN ('doing','ready') ORDER BY at DESC,feedback.rowid DESC LIMIT 1`)
        .get(me);
    },
    /** Orchestration health line. Returns counts and the oldest/riskiest open
     * cards so a stuck card or a bad run is noticed early (Studio stationscore
     * scorecard port, card #103). Nothing here mutates. */
    health() {
      const rows = db.prepare("SELECT * FROM card WHERE col NOT IN ('done','dropped')").all();
      const byCol = Object.fromEntries(COLUMNS.slice(0, -1).map((c) => [c, 0]));
      let oldestDoing = null;
      let staleDoing = 0;
      let retried = 0;
      let highestAttempt = 0;
      for (const c of rows) {
        byCol[c.col] = (byCol[c.col] ?? 0) + 1;
        if (c.col === "doing") {
          const age = now() - c.updated;
          if (!oldestDoing || age > oldestDoing.age) oldestDoing = { id: c.id, title: c.title, age };
          if (c.lease < now()) staleDoing++;
        }
        if (c.attempt > 1) retried++;
        if (c.attempt > highestAttempt) highestAttempt = c.attempt;
      }
      const holds = db.prepare("SELECT COUNT(*) AS n FROM card WHERE col='blocked' AND after IS NOT NULL").get().n;
      const holdsNoDep = db.prepare("SELECT COUNT(*) AS n FROM card WHERE col='blocked' AND after IS NULL").get().n;
      const repeatFails = db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE repeats>=3").get().n;
      return { byCol, oldestDoing, staleDoing, retried, highestAttempt, holds, holdsNoDep, repeatFails };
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
    done: (v, text, artifact) => finish(v, "done", text, artifact),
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

export const dur = (secs) => {
  const m = Math.round(secs / 60);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
export const ago = (t) => dur(now() - t);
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
