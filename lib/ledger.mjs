import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, Worker } from "node:worker_threads";
import { redact } from "./redact.mjs";
import { ensure } from "./state.mjs";

let db,
  seq = 0;
export function database(timeout = 30_000) {
  if (db) return db;
  const d = new DatabaseSync(join(ensure(), "ledger.db"), { timeout });
  try {
    if (d.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") d.exec("PRAGMA journal_mode=WAL");
    const schema = `CREATE TABLE IF NOT EXISTS ledger(
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, seq INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('turn','tool','seat','outbox','board','approval','failover')),
      project TEXT, card INTEGER, session TEXT, actor TEXT, provider TEXT, model TEXT,
      ok INTEGER, ms INTEGER, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL, meta JSON NOT NULL,
      correlation_id TEXT NOT NULL, source TEXT NOT NULL, source_id TEXT NOT NULL, UNIQUE(source,source_id));
      CREATE INDEX IF NOT EXISTS ledger_trace ON ledger(correlation_id)`;
    const legacy = () => d.prepare("SELECT sql FROM sqlite_master WHERE name='ledger'").get()?.sql.includes("'failover'") === false;
    if (legacy()) {
      d.exec("BEGIN IMMEDIATE");
      if (legacy()) {
        d.exec("ALTER TABLE ledger RENAME TO old_ledger; DROP INDEX IF EXISTS ledger_trace");
        d.exec(schema);
        d.exec("INSERT INTO ledger SELECT * FROM old_ledger; DROP TABLE old_ledger");
      }
      d.exec("COMMIT");
    } else d.exec(schema);
    db = d;
    return db;
  } catch (e) {
    d.close();
    throw e;
  }
}
const clean = (s) => (s == null ? null : redact(s).slice(0, 2048));
const number = (n) => (Number.isFinite(n) ? n : null);
function sanitize(value, depth = 0) {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "string") return clean(value);
  if (!value || typeof value !== "object") return value;
  if (depth >= 4) return null;
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => sanitize(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 32)
      .map(([k, v]) => [clean(k), sanitize(v, depth + 1)]),
  );
}

// Preserve readable ids unless sanitizing them would merge distinct events.
function identity(id) {
  const value = String(id);
  return clean(value) === value ? value : `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
function deadLetter(row) {
  try {
    const dir = ensure("ledger-dead");
    writeFileSync(join(dir, `${randomUUID()}.json`), JSON.stringify(row), { mode: 0o600, flag: "wx" });
  } catch {
    // The state volume itself may be unavailable.
  }
  console.error("ledger append failed");
}
let writer;
function createWriter() {
  const worker = new Worker(new URL("./ledger-worker.mjs", import.meta.url));
  const requests = [];
  worker.on("message", (failed) => {
    requests.shift().resolve(failed);
    if (!requests.length) worker.unref();
  });
  function stop(error) {
    if (writer === send) writer = undefined;
    for (const request of requests.splice(0)) request.reject(error);
  }
  worker.on("error", stop);
  worker.once("exit", () => stop(new Error("ledger worker exited")));
  function send(rows) {
    return new Promise((resolve, reject) => {
      worker.postMessage(rows);
      worker.ref();
      requests.push({ resolve, reject });
    });
  }
  worker.unref();
  return send;
}
export function flush(rows) {
  writer ??= createWriter();
  return writer(rows);
}
export function ledgerQueue(write = flush) {
  const pending = [];
  let draining;
  let batch = [];
  async function drain() {
    while (pending.length) {
      batch = pending.splice(0, 256);
      let failed;
      try {
        failed = await write(batch);
      } catch {
        failed = batch.keys();
      }
      for (const i of failed) deadLetter(batch[i]);
      batch = [];
    }
    draining = undefined;
  }
  function appendLedger(e) {
    try {
      const trace = e.correlation_id || process.env.ORCH_TRACE || randomUUID();
      const meta = JSON.stringify(sanitize(e.meta ?? {}));
      const row = {
        at: number(e.at) ?? Date.now(),
        seq: number(e.seq) ?? ++seq,
        kind: clean(e.kind),
        project: clean(e.project ?? process.env.ORCH_AGENT),
        card: number(e.card),
        session: clean(e.session),
        actor: clean(e.actor),
        provider: clean(e.provider),
        model: clean(e.model),
        ok: e.ok == null ? null : Number(!!e.ok),
        ms: number(e.ms),
        tokens_in: number(e.tokens_in),
        tokens_out: number(e.tokens_out),
        cost_usd: number(e.cost_usd),
        meta: meta.length <= 16384 ? meta : '{"truncated":true}',
        correlation_id: clean(trace),
        source: identity(e.source),
        source_id: identity(e.source_id ?? randomUUID()),
      };
      if (pending.length >= 2048) deadLetter(pending.shift());
      pending.push(row);
      draining ??= new Promise((resolve) => setImmediate(() => resolve(drain())));
    } catch {
      deadLetter({ invalid: true });
    }
  }
  function savePending() {
    for (const row of [...batch, ...pending]) deadLetter(row);
  }
  return { appendLedger, flushLedger: () => draining, savePending };
}
const queue = ledgerQueue();
export const { flushLedger } = queue;
let listening = false;
export function appendLedger(event) {
  if (isMainThread && !listening) installHandlers();
  queue.appendLedger(event);
}
function installHandlers() {
  listening = true;
  process.once("beforeExit", async () => {
    await flushLedger();
  });
  // Explicit process.exit() cannot wait for a worker, including one already writing.
  process.once("exit", queue.savePending);
  process.once("SIGTERM", async () => {
    const handled = process.listenerCount("SIGTERM") > 0;
    await flushLedger();
    if (!handled) process.exit(143);
  });
}
export function trace(id) {
  return database()
    .prepare("SELECT * FROM ledger WHERE correlation_id=? ORDER BY at,id")
    .all(clean(id))
    .map((r) => ({ ...r, meta: JSON.parse(r.meta) }));
}
export function rollup() {
  return database()
    .prepare(`SELECT date(at/1000,'unixepoch') day,project,provider,model,
    sum(tokens_in) tokens_in,sum(tokens_out) tokens_out,round(sum(cost_usd),12) cost_usd,
    count(*) FILTER(WHERE ok=1) ok,count(*) FILTER(WHERE ok=0 AND source<>'failover') err,
    count(*) FILTER(WHERE source='failover') failovers
    FROM ledger GROUP BY day,project,provider,model ORDER BY day,project,provider,model`)
    .all();
}
