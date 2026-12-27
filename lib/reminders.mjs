// Reminders for the owner. One state file, written by the daemon and the shell command under one lock. Scripts hand in
// dated items through reminders-import.json next to it: {"some-id": {"at": "2027-01-14 09:00", "text": "..."}}
import * as fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensure, STATE, writeJson } from "./home.mjs";

const FILE = join(STATE, "reminders.json");
const IMPORT = join(STATE, "reminders-import.json");
const MONTHS = "january february march april may june july august september october november december".split(" ");
const DAYS = "Sun Mon Tue Wed Thu Fri Sat".split(" ");
const UNITS = {
  min: ["m", "min", "mins", "minute", "minutes"],
  hour: ["h", "hr", "hrs", "hour", "hours"],
  day: ["d", "day", "days"],
  week: ["w", "week", "weeks"],
};
const LATE = 2 * 60_000;
// An imported item this old when first seen is history: a script that hands in a whole year must not flood the chat.
const STALE = 7 * 86_400_000;
const HELP = `Like this:
remind 14 Jan 09:00 test revision
remind tomorrow 08:00 call the bank
remind in 2h stretch   (m, h, d, w)
reminders lists them, forget N drops one.`;

const two = (n) => String(n).padStart(2, "0");
/** The full date in this machine's time zone, so a mistake shows. */
export function stamp(at) {
  const d = new Date(at);
  const zone = new Intl.DateTimeFormat("en-GB", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
  const month = MONTHS[d.getMonth()];
  return `${DAYS[d.getDay()]} ${d.getDate()} ${month[0].toUpperCase()}${month.slice(1, 3)} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())} ${zone}`;
}

/** Wall-clock time here as epoch ms, or null when there is no such date. A time the spring clock change skips moves forward. */
function local(year, month, day, hour, min) {
  const d = new Date(year, month, day, hour, min);
  return hour < 24 && min < 60 && d.getMonth() === month && d.getDate() === day ? d.getTime() : null;
}

/** "in 2h TEXT", "today|tomorrow HH:MM TEXT", "14 Jan [2027] HH:MM TEXT" or "2027-01-14 HH:MM TEXT". */
export function parseReminder(input, now = Date.now()) {
  const s = input.trim().replace(/^me\s+/i, "");
  let m;
  let at = null;
  let text;
  if ((m = /^in\s+(\d{1,5})\s*([a-z]+)\s+([\s\S]+)$/i.exec(s))) {
    const n = Number(m[1]);
    const unit = Object.keys(UNITS).find((k) => UNITS[k].includes(m[2].toLowerCase()));
    if (!unit || !n) return { error: HELP };
    const d = new Date(now);
    // Minutes and hours are elapsed time; days and weeks keep the time on the clock across a clock change.
    if (unit === "day" || unit === "week") d.setDate(d.getDate() + n * (unit === "week" ? 7 : 1));
    else d.setTime(now + n * (unit === "hour" ? 3_600_000 : 60_000));
    at = d.getTime();
    text = m[3];
  } else if ((m = /^(today|tomorrow)\s+(?:at\s+)?(\d{1,2}):(\d\d)\s+([\s\S]+)$/i.exec(s))) {
    const d = new Date(now);
    d.setDate(d.getDate() + (m[1].toLowerCase() === "tomorrow" ? 1 : 0));
    at = local(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[2]), Number(m[3]));
    text = m[4];
  } else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\s+(?:(\d{4})\s+)?(?:at\s+)?(\d{1,2}):(\d\d)\s+([\s\S]+)$/i.exec(s))) {
    const month = MONTHS.findIndex((x) => x.startsWith(m[2].toLowerCase()));
    if (month < 0) return { error: HELP };
    // Without a year: the next time this date comes round (nine years reaches the next 29 February).
    const years = m[3] ? [Number(m[3])] : Array.from({ length: 9 }, (_, i) => new Date(now).getFullYear() + i);
    const found = years.map((y) => local(y, month, Number(m[1]), Number(m[4]), Number(m[5]))).filter((t) => t !== null);
    at = found.find((t) => t > now) ?? found[0] ?? null;
    text = m[6];
  } else if ((m = /^(\d{4})-(\d\d)-(\d\d)\s+(?:at\s+)?(\d{1,2}):(\d\d)\s+([\s\S]+)$/i.exec(s))) {
    at = local(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    text = m[6];
  } else return { error: HELP };
  if (at === null) return { error: `There is no such date or time.\n\n${HELP}` };
  if (at <= now) return { error: `${stamp(at)} has already passed.` };
  if (at - now > 3660 * 86_400_000) return { error: "That is more than ten years ahead." };
  if (text.trim().length > 1000) return { error: "Keep it under 1000 characters." };
  return { at, text: text.trim() };
}

/** Bring the import file into the state: the id is the key, a new date makes it due again. Returns what is wrong with the file. */
function merge(state, now) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(IMPORT, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") return "reminders-import.json cannot be read; its reminders wait until it is fixed.";
    data = {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return 'reminders-import.json must be {"id": {"at": ..., "text": ...}}.';
  const skipped = [];
  for (const [id, item] of Object.entries(data)) {
    const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(item?.at);
    const at = m ? local(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : null;
    const text = typeof item?.text === "string" ? item.text.trim().slice(0, 1000) : "";
    if (at === null || !text) {
      skipped.push(id);
      continue;
    }
    const key = `import:${id}`;
    const old = state.items[key];
    if (old?.at === at) old.text = text;
    else state.items[key] = { n: old?.n ?? state.next++, at, text, ...(now - at > STALE ? { done: true } : {}) };
  }
  // Taken out of the file: no longer due. What was sent or forgotten stays noted, so putting it back does not send it again.
  for (const [key, r] of Object.entries(state.items)) if (key.startsWith("import:") && !Object.hasOwn(data, key.slice(7)) && !r.done) delete state.items[key];
  const named = skipped.slice(0, 5).join(", ").slice(0, 200) + (skipped.length > 5 ? ` and ${skipped.length - 5} more` : "");
  return skipped.length ? `reminders-import.json: skipped ${named} (needs "at": "YYYY-MM-DD HH:MM" and "text").` : "";
}

/** Read, change and write the state with every other process shut out. */
function locked(now, fn) {
  ensure();
  const db = new DatabaseSync(join(STATE, "reminders.lock.db"), { timeout: 15_000 });
  try {
    db.exec("BEGIN IMMEDIATE"); // the kernel drops the lock if this process dies
    // An unreadable state file throws here: going on with an empty list would erase every reminder.
    const before = fs.existsSync(FILE) ? fs.readFileSync(FILE, "utf8") : "";
    const state = before ? JSON.parse(before) : { next: 1, items: {} };
    const result = fn(state, merge(state, now));
    if (JSON.stringify(state, null, 1) !== before) writeJson(FILE, state);
    return result;
  } finally {
    db.close();
  }
}

// An imported item stays noted as done, or the next read of the file would bring it back.
function drop(state, key) {
  if (key.startsWith("import:")) state.items[key].done = true;
  else delete state.items[key];
}
const pending = (state) => Object.entries(state.items).filter(([, r]) => !r.done);

function add(state, arg, now) {
  const r = parseReminder(arg, now);
  if (r.error) return { ok: false, text: r.error };
  const n = state.next++;
  state.items[n] = { n, ...r };
  return { ok: true, text: `Reminder ${n} set for ${stamp(r.at)}: ${r.text}` };
}
function list(state, problem, now) {
  const rows = pending(state)
    .map(([, r]) => r)
    .sort((a, b) => a.at - b.at);
  let text = "";
  for (const [i, r] of rows.entries()) {
    const line = `${r.n}. ${stamp(r.at)}: ${r.text.replace(/\s+/g, " ").slice(0, 80)}${r.at <= now ? " (due, not sent yet)" : ""}\n`;
    if (text.length + line.length > 1600) {
      text += `and ${rows.length - i} more\n`;
      break;
    }
    text += line;
  }
  return { ok: true, text: [text.trim() || "No reminders.", problem].filter(Boolean).join("\n\n") };
}
function forget(state, arg) {
  const n = /^#?(\d+)$/.exec(arg.trim())?.[1];
  if (!n) return { ok: false, text: "Like this: forget 3 (reminders shows the numbers)." };
  const hit = pending(state).find(([, r]) => r.n === Number(n));
  if (!hit) return { ok: false, text: `No reminder ${n}. reminders shows the numbers.` };
  drop(state, hit[0]);
  return { ok: true, text: `Forgot reminder ${n}: ${stamp(hit[1].at)}: ${hit[1].text}` };
}

/** The three commands, the same in chat and shell. */
export function run(word, arg = "", now = Date.now()) {
  return locked(now, (state, problem) => {
    if (word === "reminders") return list(state, problem, now);
    if (word === "forget") return forget(state, arg);
    return add(state, arg, now);
  });
}

/** A chat message that is one of the three commands, as [word, rest]; null when it is meant for an orchestrator. */
export function asReminder(message) {
  if (/^reminders[.!?]?$/i.test(message)) return ["reminders", ""];
  const f = /^forget\s+#?(\d+)[.!]?$/i.exec(message);
  if (f) return ["forget", f[1]];
  const m = /^remind(?:\s+([\s\S]*))?$/i.exec(message);
  // "remind me what we decided" is a question for an orchestrator, not a time.
  return m && !/^me\s+(about|how|of|what|when|where|whether|which|who|why)\b/i.test(m[1] ?? "") ? ["remind", m[1] ?? ""] : null;
}

// ---------- delivery, for the daemon ----------
/** What is due and not waiting for a retry, oldest first. */
export const due = (now = Date.now()) =>
  locked(now, (state, problem) => ({
    problem,
    items: pending(state)
      .filter(([, r]) => r.at <= now && !(r.retryAt > now))
      .map(([key, r]) => ({ ...r, key, sentVia: r.sentVia ?? [] }))
      .sort((a, b) => a.at - b.at),
  }));
export const message = (r, now = Date.now()) => `Reminder: ${r.text}${now - r.at > LATE ? `\n(late: it was due ${stamp(r.at)})` : ""}`;
// Each change applies only while the reminder is still the one that was sent: not forgotten or moved in the meantime.
const change = (key, at, fn, now = Date.now()) =>
  locked(now, (state) => {
    const r = state.items[key];
    if (r && r.at === at && !r.done) fn(r, state);
  });
export const sent = (key, at, channel) =>
  change(key, at, (r) => {
    r.sentVia = [...new Set([...(r.sentVia ?? []), channel])];
  });
export const finish = (key, at) => change(key, at, (_r, state) => drop(state, key));
/** Try again later: 5 s, doubling to a quarter of an hour, for as long as it takes. */
export const retry = (key, at) =>
  change(key, at, (r) => {
    r.tries = (r.tries ?? 0) + 1;
    r.retryAt = Date.now() + Math.min(15 * 60_000, 5000 * 2 ** (r.tries - 1));
  });
