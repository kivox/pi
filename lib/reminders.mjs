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

/** Every moment the clock here shows this time: two in the repeated autumn hour, none when there is no such date.
 *  A time the spring clock change skips moves forward. */
function instants(year, month, day, hour, min) {
  const d = new Date(year, month, day, hour, min);
  if (hour > 23 || min > 59 || d.getMonth() !== month || d.getDate() !== day) return [];
  const first = d.getTime();
  const again = first + (new Date(first + 86_400_000).getTimezoneOffset() - d.getTimezoneOffset()) * 60_000;
  const e = new Date(again);
  return again > first && e.getHours() === d.getHours() && e.getMinutes() === d.getMinutes() ? [first, again] : [first];
}

/** The scheduling forms, "in 2h", "today|tomorrow HH:MM", "14 Jan [2027] HH:MM" and "2027-01-14 HH:MM", each with the text
 *  after it. Null when the input is none of them, so chat can leave it to an orchestrator. */
function readForm(input, now) {
  const s = input.trim().replace(/^me\s+/i, "");
  const read = (start) => new RegExp(`^${start}\\s+(?:at\\s+)?(\\d{1,2}):(\\d\\d)(?=\\s|$)([\\s\\S]*)$`, "i").exec(s);
  let m;
  if ((m = /^in\s+(\d{1,5})\s*([a-z]+)(?=\s|$)([\s\S]*)$/i.exec(s))) {
    const unit = Object.keys(UNITS).find((k) => UNITS[k].includes(m[2].toLowerCase()));
    if (!unit) return null;
    const n = Number(m[1]);
    const d = new Date(now);
    // Minutes and hours are elapsed time; days and weeks keep the time on the clock across a clock change.
    if (unit === "day" || unit === "week") d.setDate(d.getDate() + n * (unit === "week" ? 7 : 1));
    else d.setTime(now + n * (unit === "hour" ? 3_600_000 : 60_000));
    return { times: n ? [d.getTime()] : [], text: m[3] };
  }
  if ((m = read("(today|tomorrow)"))) {
    const d = new Date(now);
    d.setDate(d.getDate() + (m[1].toLowerCase() === "tomorrow" ? 1 : 0));
    return { times: instants(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[2]), Number(m[3])), text: m[4] };
  }
  if ((m = read(String.raw`(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})(?:\s+(\d{4}))?`))) {
    const month = MONTHS.findIndex((x) => x.startsWith(m[2].toLowerCase()));
    if (month < 0) return null;
    // Without a year: the next time this date comes round (nine years reaches the next 29 February).
    const years = m[3] ? [Number(m[3])] : Array.from({ length: 9 }, (_, i) => new Date(now).getFullYear() + i);
    return { times: years.flatMap((y) => instants(y, month, Number(m[1]), Number(m[4]), Number(m[5]))), text: m[6] };
  }
  if ((m = read(String.raw`(\d{4})-(\d\d)-(\d\d)`))) {
    return { times: instants(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])), text: m[6] };
  }
  return null;
}

export function parseReminder(input, now = Date.now()) {
  const form = readForm(input, now);
  if (!form) return { error: HELP };
  const at = form.times.find((t) => t > now) ?? form.times[0] ?? null;
  const text = form.text.trim();
  if (at === null) return { error: `There is no such date or time.\n\n${HELP}` };
  if (at <= now) return { error: `${stamp(at)} has already passed.` };
  if (at - now > 3660 * 86_400_000) return { error: "That is more than ten years ahead." };
  if (!text) return { error: HELP };
  if (text.length > 1000) return { error: "Keep it under 1000 characters." };
  return { at, text };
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
    // Only strings are read: anything else must not be turned into one, which can throw and stop every reminder.
    const m = typeof item?.at === "string" ? /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(item.at) : null;
    const at = m ? (instants(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))[0] ?? null) : null;
    const text = typeof item?.text === "string" ? item.text.trim().slice(0, 1000) : "";
    if (at === null || !text) {
      skipped.push(`${id.slice(0, 40)}: ${at === null ? 'needs "at": "YYYY-MM-DD HH:MM"' : 'needs "text"'}`);
      continue;
    }
    const key = `import:${id}`;
    const old = state.items[key];
    if (old?.at === at) old.text = text;
    else state.items[key] = { n: old?.n ?? state.next++, at, text, ...(now - at > STALE ? { done: true } : {}) };
  }
  // Taken out of the file: no longer due. What was sent or forgotten stays noted, so putting it back does not send it again.
  for (const [key, r] of Object.entries(state.items)) if (key.startsWith("import:") && !Object.hasOwn(data, key.slice(7)) && !r.done) delete state.items[key];
  if (!skipped.length) return "";
  return `reminders-import.json, skipped:\n${skipped.slice(0, 5).join("\n")}${skipped.length > 5 ? `\nand ${skipped.length - 5} more` : ""}`;
}

/** The saved state. Only a missing file starts an empty one; an empty or damaged file is kept aside, and the owner is told. */
function load(now) {
  let raw;
  try {
    raw = fs.readFileSync(FILE, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return { raw: "", state: { next: 1, items: {} } };
  }
  try {
    const state = JSON.parse(raw);
    const whole = Object.values(state.items).every((r) => Number.isFinite(r?.at) && typeof r.text === "string");
    if (Number.isInteger(state.next) && whole) return { raw, state };
  } catch {} // not JSON, or not this shape
  let aside = `${FILE}.damaged-${now}`;
  while (fs.existsSync(aside)) aside += "+";
  fs.renameSync(FILE, aside);
  const note = `The reminder file was unreadable and is kept as ${aside}. Reminders set before are not active.`;
  // Due at once, so it reaches the chat apps the way every reminder does.
  return { raw: "", state: { next: 2, items: { 1: { n: 1, at: now, text: note } } }, note };
}

/** Read, change and write the state with every other process shut out. */
function locked(now, fn) {
  ensure();
  const db = new DatabaseSync(join(STATE, "reminders.lock.db"), { timeout: 15_000 });
  try {
    db.exec("BEGIN IMMEDIATE"); // the kernel drops the lock if this process dies
    const { raw, state, note } = load(now);
    const result = fn(state, merge(state, now), note);
    if (JSON.stringify(state, null, 1) !== raw) writeJson(FILE, state);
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
  return locked(now, (state, problem, note) => {
    const reply = word === "reminders" ? list(state, problem, now) : word === "forget" ? forget(state, arg) : add(state, arg, now);
    return note ? { ...reply, text: `${reply.text}\n\n${note}` } : reply;
  });
}

/** A chat message that is one of the three commands, as [word, rest]; null when it is meant for an orchestrator. */
export function asReminder(message) {
  if (/^reminders[.!?]?$/i.test(message)) return ["reminders", ""];
  const f = /^forget\s+#?(\d+)[.!]?$/i.exec(message);
  if (f) return ["forget", f[1]];
  // "remind me again how this works" is talk; only a message that starts with a time is a reminder.
  const m = /^remind\s+([\s\S]+)$/i.exec(message);
  return m && readForm(m[1], Date.now()) ? ["remind", m[1]] : null;
}

// ---------- delivery, for the daemon ----------
/** Everything due and not yet sent everywhere, oldest first. */
export const due = (now = Date.now()) =>
  locked(now, (state, problem, note) => ({
    problem: [note, problem].filter(Boolean).join("\n"),
    items: pending(state)
      .filter(([, r]) => r.at <= now)
      .map(([key, r]) => ({ ...r, key }))
      .sort((a, b) => a.at - b.at),
  }));
export const message = (r, now = Date.now()) => `Reminder: ${r.text}${now - r.at > LATE ? `\n(late: it was due ${stamp(r.at)})` : ""}`;
// Each of these applies only while the reminder is still pending for that time: not forgotten, moved or finished.
const change = (key, at, fn) =>
  locked(Date.now(), (state) => {
    const r = state.items[key];
    return r && r.at === at && !r.done ? fn(r, state) : null;
  });
/** The reminder as it is now, or null. */
export const current = (key, at) => change(key, at, (r) => ({ ...r }));
/** One channel took it. When all of them have, it is finished. */
export const sent = (key, at, channel, channels) =>
  change(key, at, (r, state) => {
    r.sentVia = [...new Set([...(r.sentVia ?? []), channel])];
    if (channels.every((c) => r.sentVia.includes(c))) drop(state, key);
  });
export const finish = (key, at) => change(key, at, (_r, state) => drop(state, key));
/** Try this channel again later: 5 s, doubling to a quarter of an hour, for as long as it takes. */
export const retry = (key, at, channel) =>
  change(key, at, (r) => {
    const tries = (r.retry?.[channel]?.tries ?? 0) + 1;
    r.retry = { ...r.retry, [channel]: { tries, at: Date.now() + Math.min(15 * 60_000, 5000 * 2 ** (tries - 1)) } };
  });
