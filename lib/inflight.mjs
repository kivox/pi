// Requests actually in flight, one state file per process: no cross-process read-modify-write, so a
// dozen orchestrators cannot lose each other's counts. Readers ignore dead pids and stale entries, so
// a crashed session gives its slots back at the next read, and a writer only ever rewrites its own file.
import * as fs from "node:fs";
import { dirname, join } from "node:path";

// A request older than this is a lie (a hung call that will never emit message_end): count it as free.
export const SLOT_MS = 15 * 60_000;

const prov = (key) => String(key).split("/")[0];

function alive(pid) {
  try {
    process.kill(pid, 0); // existence; ESRCH = gone
  } catch {
    return false;
  }
  try {
    // A recycled pid is not the session that made the reservation: only pi processes hold slots.
    return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim().startsWith("pi");
  } catch {
    return false;
  }
}

// Every live reservation, from every process.
export function entries(dir, ttl = SLOT_MS) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const cutoff = Date.now() - ttl;
  const out = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(join(dir, f), "utf8"));
      if (j.pid !== process.pid && !alive(j.pid)) continue;
      for (const e of j.entries ?? []) if (e.at > cutoff && e.key) out.push(e);
    } catch {} // half-written or junk: that process's slots are unknown, not fatal
  }
  return out;
}

// Concurrent requests on the account behind a model key. The cap is per provider (one API key),
// so every model of that provider shares the count.
export function busy(dir, key, ttl = SLOT_MS, pending = []) {
  const p = prov(key);
  const fromDir = entries(dir, ttl).filter((e) => prov(e.key) === p).length;
  const fromPending = pending.filter((e) => prov(e.key) === p).length;
  return fromDir + fromPending;
}

export function caps(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

// Learn a provider's cap from its own words ("3 of 3 requests running"). Rare and monotonic, so a
// plain read-merge-write is fine here.
export function learnCap(file, provider, n) {
  // Caps only ever grow: a provider may raise its limit, but a low reading from a smaller
  // account or a fluke must never overwrite a cap the provider itself stated.
  if (!provider || !(n > 0) || (caps(file)[provider] ?? 0) >= n) return;
  try {
    const all = caps(file);
    all[provider] = n;
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all));
    fs.renameSync(tmp, file);
  } catch {}
}

// This process's own reservations, per session. reserve() writes them out so other processes can
// see them; release() takes back exactly the oldest slot of that session, never another's.
export function mine(dir) {
  const file = join(dir, `${process.pid}.json`);
  const held = new Map(); // session id -> [{ key, at }]
  try {
    fs.rmSync(file, { force: true }); // a file left by a crashed earlier process with our pid
  } catch {}
  const flush = () => {
    try {
      const all = [...held.values()].flat();
      if (!all.length) {
        try {
          fs.unlinkSync(file);
        } catch {}
        return;
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, entries: all }));
      fs.renameSync(tmp, file);
    } catch {} // the count is an optimisation; a full disk must not break routing
  };
  return {
    reserve(sid, key) {
      const a = held.get(sid) ?? [];
      a.push({ key, at: Date.now() });
      held.set(sid, a);
      flush();
    },
    release(sid) {
      const a = held.get(sid);
      if (!a?.length) return false;
      a.shift();
      if (!a.length) held.delete(sid);
      flush();
      return true;
    },
    pending() {
      return [...held.values()].flat();
    },
  };
}
