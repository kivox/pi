// The part of the daemon that does not care which chat app the owner uses: messages in and out, questions, commands and work rounds.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { openBoard } from "../lib/board.mjs";
import { config, ensure, HOME, names, PACKAGE, projects, readJson, STATE, secret, sendable, toInbox, writeJson } from "../lib/home.mjs";
import { redact } from "../lib/redact.mjs";
import * as reminders from "../lib/reminders.mjs";

export const log = (...a) => console.log(...a.map(redact));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Split long text at line ends to fit a chat app's limit. */
export function chunks(text, max) {
  let t = String(text ?? "").trim() || "(no text)";
  const out = [];
  while (t.length > max) {
    let i = t.lastIndexOf("\n", max);
    if (i < max / 2) i = max;
    out.push(t.slice(0, i));
    t = t.slice(i).trimStart();
  }
  return [...out, t];
}
const sh = (cmd, args, timeout = 90_000) =>
  new Promise((ok) => execFile(cmd, args, { timeout, maxBuffer: 4e6 }, (e, out, err) => ok({ ok: !e, text: String(out || err || e?.message || "").trim() })));
const bin = (name) => join(PACKAGE, "bin", name);

export { redact };

/** The promise's outcome, or an error when it has none after ms. */
function within(promise, ms) {
  const late = Promise.withResolvers();
  const timer = setTimeout(() => late.reject(new Error(`no answer in ${ms / 1000} s`)), ms);
  return Promise.race([promise, late.promise]).finally(() => clearTimeout(timer));
}

/** "ROUND: more | wait N | done" on the last line of a work round. Returns the text without it and the minutes to wait. */
export function readRound(text) {
  const m = /(?:^|\n)\W*ROUND:\s*(more|wait|done)\b[^\w\n]*(\d+)?[^\n]*\s*$/i.exec(text);
  const kind = m?.[1].toLowerCase();
  const minutes = kind === "more" ? 2 : kind === "wait" ? Math.min(1440, Math.max(5, Number(m[2]) || 60)) : kind === "done" ? 720 : 45;
  return { text: m ? text.slice(0, m.index).trim() : text.trim(), minutes };
}

export function createCore() {
  for (const d of ["inbox", "outbox", "questions", "files", "live"]) ensure(d);
  const CHAT = join(STATE, "chat.json");
  const LOOP = join(STATE, "loop.json");
  const chat = { target: names()[0], sent: {}, ...readJson(CHAT, {}) };
  const loop = { paused: false, off: {}, by: {}, ...readJson(LOOP, {}) };
  const saveLoop = () => writeJson(LOOP, loop);
  const saveChat = () => {
    const keys = Object.keys(chat.sent);
    for (const k of keys.slice(0, Math.max(0, keys.length - 800))) delete chat.sent[k];
    writeJson(CHAT, chat);
  };
  const channels = [];
  const extra = new Map();

  const isUp = (n) => {
    const l = readJson(join(STATE, "live", `${n}.json`), {});
    if (!l.up) return null;
    try {
      process.kill(l.pid, 0);
      return l;
    } catch {
      return null;
    }
  };
  // MCP sidecars stay up for the life of the session. A shell, a seat, or a sleep means a tool is still running.
  const toolInFlight = (pid) => {
    const kids = new Map();
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (!kids.has(ppid)) kids.set(ppid, []);
        kids.get(ppid).push(Number(name));
      } catch {}
    }
    const stack = [...(kids.get(pid) ?? [])];
    while (stack.length) {
      const child = stack.pop();
      stack.push(...(kids.get(child) ?? []));
      let comm = "";
      let cmd = "";
      try {
        comm = fs.readFileSync(`/proc/${child}/comm`, "utf8").trim();
        cmd = fs.readFileSync(`/proc/${child}/cmdline`, "utf8");
      } catch {
        continue;
      }
      if (["bash", "sh", "sleep", "timeout", "ssh", "git", "gh"].includes(comm)) return true;
      if (cmd.includes("/bin/seat") || cmd.includes("seat run")) return true;
    }
    return false;
  };
  // Work rounds an orchestrator has not read yet say the same thing, so only the newest stays.
  const dropUnreadRounds = (n) => {
    const dir = join(STATE, "inbox", n);
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (readJson(join(dir, f))?.from === "loop") fs.rmSync(join(dir, f), { force: true });
  };
  async function deliver(n, from, text, route) {
    if (from === "loop") dropUnreadRounds(n);
    toInbox(n, { from, text, route });
    if (isUp(n)) return;
    const r = await sh(bin("pio"), ["up", n]);
    if (!r.ok) throw new Error(redact(r.text).slice(-300));
  }

  // ---------- questions ----------
  const qfile = (id) => join(STATE, "questions", `${id}.json`);
  const open = () =>
    fs
      .readdirSync(join(STATE, "questions"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJson(join(STATE, "questions", f)))
      .filter((q) => q && !q.answer)
      .sort((a, b) => a.at - b.at);
  // Dangerous actions (owner rule, card #338): these may only be approved once, never granted a
  // standing MANDATES.md permission. Classification is code, not button order: the request text is
  // treated as data. Unknown/ambiguous cases fall through to the normal approval flow (reviewers
  // and the owner still decide); the hard floor here is that clearly dangerous actions can never
  // become a standing approval.
  const DANGEROUS_APPROVAL =
    /\b((?<!pre-)(?<!non-)\b(?:production|prod)[:\s]+(?:deploy|redeploy)|(?:deploy|redeploy)\w*\b.{0,1000}?(?<!pre-)(?<!non-)(?<!leave\s)(?<!not\s)(?<!skip\s)(?<!except\s)\b(?:production|prod)\b|nomad\s+job\s+run|live\s+(db|database)|dns\s+change|\b(?:add|change|update|modify|edit|remove|delete)\b.{0,40}?\bdns\b|\bdns\b.{0,40}?\b(?:change|update)\b|delet\w*\b.{0,1000}?\b(data|database|backup|backups|snapshot|snapshots|volume|customers|users|records|rows|accounts|orders|invoices|sessions|payments|audit_log|logs)\b|remov\w*\b.{0,1000}?\b(data|database|backup|backups|snapshot|snapshots|volume|customers|users|records|rows|accounts|orders|invoices|sessions|payments|audit_log|logs)\b|drop\w*\b.{0,1000}?\b(table|database|schema)\b|truncate\b.{0,1000}?\b(table|database|schema|users|orders|accounts|invoices|customers|sessions|records)\b|rm\s+(?:-[a-z]+\s+)*(?:-[a-z]*r[a-z]*|-[a-z]*f[a-z]*)(?:\s+-[a-z]+\s*)*\s+\S|rm\s+.*?--(?:recursive|force)\b.*?\s+\S|force[- ]push|\bforce\b.{0,10}\bpush\b|\bpush\b.{0,1000}?(?:--force|\s-f\b|\s\+\w)|(?:--force|\s-f\b|\s\+\w).{0,1000}?\bpush\b|rotate\b.{0,40}?\b(key|keys|secret|secrets|credential|token|tokens)\b|\b(spend|billing|charge|invoice|payment)\b.{0,60}?([$\£€]\s*\d+|money|budget|usd|eur|gbp|dollar|dollars)\b|\b(money|budget)\b.{0,60}?(spend|billing|charge)\b|credential|secret\s+leak|(?:leak|expose|rotate)\b.{0,20}?\bapi\s*key\b|(?:rm|restart|reboot|wipe|destroy|deploy|redeploy|upgrade|migrate)\b.{0,40}?\b(station|o1|scaleblade)\b|\b(station|o1|scaleblade)\b.{0,40}?\b(?:nomad|deploy|delete|drop|restart|reboot|wipe|destroy|rm|migrate|upgrade)\b)/is;
  function isDangerousApproval(text) {
    return DANGEROUS_APPROVAL.test(String(text ?? ""));
  }
  // A persisted question may predate the q.dangerous field; recompute from its text so old
  // dangerous questions still keep the once-only guard and can never write a standing mandate.
  function dangerousFlag(q) {
    return q.dangerous ?? isDangerousApproval(q.question ?? q.text ?? "");
  }

  async function ask(o) {
    // Callers pass options as an array or as one pipe-joined string (bin/owner splits, other callers
    // forget); a joined string as a single option makes every button click answer with all of them at
    // once — normalize before anything else.
    const raw = Array.isArray(o.options) ? o.options : String(o.options ?? "").split("|");
    const options = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
    const dangerous = !!o.approve && isDangerousApproval(o.text ?? "");
    if (dangerous) log("ask", `${o.agent}: dangerous approval, once-only (no standing mandate): ${(o.text ?? "").slice(0, 160)}`);
    const q = {
      id: randomBytes(6).toString("hex"),
      agent: o.agent,
      question: o.text,
      // The owner answers from buttons: never a question without them, even when the caller passed none.
      // Dangerous approvals offer only Approve once / No (owner rule: no standing permission for dangerous actions).
      options: o.approve
        ? dangerous
          ? ["Approve once", "No"]
          : ["Approve once", "Always allow", "No"]
        : options.length
          ? options.slice(0, 25)
          : (log("ask", `${o.agent}: no options given, injecting defaults`), ["Yes", "No", "Other (I'll reply)"]),
      approve: !!o.approve,
      dangerous,
      at: Date.now(),
      refs: {},
    };
    writeJson(qfile(q.id), q);
    for (const c of channels) {
      const ref = await c.ask(q).catch((e) => log(`${c.name} ask`, e.message));
      if (!ref) continue;
      core.remember(c.name, ref, `q:${q.id}`);
      const now = readJson(qfile(q.id), q); // it may have been answered in the meantime
      writeJson(qfile(q.id), { ...now, refs: { ...now.refs, [c.name]: ref } });
    }
  }
  async function answer(id, a, via) {
    if (!/^[a-z0-9]+$/.test(id ?? "")) return "That is not a question id.";
    const q = readJson(qfile(id));
    if (!q) return "That question no longer exists.";
    if (q.answer) return `Already answered: ${q.answer}`;
    // A typed answer may name an option by number or exact label, so it settles the same question — but it
    // never stands in for the button's standing-approval line (that boundary is the owner's alone).
    let index = a.index;
    let typedCapped = false;
    // Compute once: dangerous status decides both the typed cap and the button-cap below.
    const dangerous = dangerousFlag(q);
    if (a.text?.trim()) {
      const t = a.text.trim();
      // Label first (finding 6), and only a bare number counts as a number (not "2.", "7" out of range).
      index = q.options.findIndex((o) => o.toLowerCase() === t.toLowerCase());
      if (index < 0 && /^\d+$/.test(t)) {
        const n = Number(t);
        if (n >= 1 && q.options[n - 1] !== undefined) index = n - 1;
      }
      // Approvals stay open unless the text names an option (finding 5); and a typed Always allow is
      // capped to approve-once on APPROVALS ONLY (finding 1: "no" on a plain question must stay "No").
      if (index < 0) {
        if (q.approve) return "That is not one of the options; reply with its number or exact text.";
        index = undefined;
      }
      if (q.approve && index === 1 && !dangerous) {
        index = 0;
        typedCapped = true;
      }
    }
    // Dangerous approvals: never deliver "Always allow" as a standing permission, whether from a
    // button click or a typed answer. Index 1 ("Always allow") is capped to index 0 ("Approve once");
    // index 2 ("No") is left as a denial.
    if (q.approve && index === 1 && dangerous && q.options[index] !== "No") {
      index = 0;
      typedCapped = Boolean(a.text?.trim());
    }
    const said = index !== undefined ? q.options[index] : a.text?.trim();
    if (!said) return a.text ? "That is not one of the options; reply with its number or exact text." : "The answer is empty.";
    Object.assign(q, { answer: said, answered: Date.now() });
    writeJson(qfile(id), q);
    // Only this line, reached only by the owner's button, ever widens what is allowed without asking.
    // A typed "Always allow" is capped to approve-once above, so it cannot reach this write.
    if (q.approve && a.index === 1 && !dangerous)
      fs.appendFileSync(join(HOME, "MANDATES.md"), `- ${new Date().toISOString().slice(0, 10)} ${q.agent}: ${q.question.replace(/\s+/g, " ").slice(0, 400)}\n`);
    for (const c of channels) if (q.refs?.[c.name]) c.settle?.(q, q.refs[c.name], said).catch(() => {});
    await deliver(q.agent, "owner", `[The owner answered your question ${id}]\nQuestion: ${q.question}\nAnswer: ${said}`, { via: via ?? channels[0]?.name });
    if (typedCapped)
      return dangerous
        ? `Sent to ${q.agent}: ${said} — dangerous actions never grant a standing approval, so this was treated as ${q.options[0]}.`
        : `Sent to ${q.agent}: ${said} — a standing approval can only be recorded from the button, so this was treated as ${q.options[0]}.`;
    return `Sent to ${q.agent}: ${said}`;
  }

  // ---------- commands, the same in every channel ----------
  const when = (n) => {
    const b = loop.by[n] ?? {};
    if (!projects().orchestrators[n].loop || loop.off[n]) return "rounds off";
    if (loop.paused) return "paused";
    return b.next > Date.now() ? `next round ${new Date(b.next).toISOString().slice(11, 16)}Z` : "due";
  };
  const COMMANDS = {
    status: [
      "Who is up, working or waiting",
      () => {
        const rows = names().map((x) => {
          const l = isUp(x);
          return `${l ? (l.busy ? "working" : "idle   ") : "off    "}  ${x}  ${l?.busy ? `${Math.round((Date.now() - l.since) / 60000)} min` : when(x)}`;
        });
        return `${rows.join("\n")}\n\nYou are talking to ${chat.target}. ${open().length} open question(s).`;
      },
    ],
    use: [
      "Talk to another orchestrator: use NAME",
      (n) => {
        if (!names().includes(n)) return `Choose one of: ${names().join(", ")}`;
        chat.target = n;
        saveChat();
        return `Now talking to ${n}.`;
      },
    ],
    board: ["Kanban board: all, or one name", async (n) => (await sh(bin("board"), [names().includes(n) ? n : "all"], 10_000)).text],
    add: [
      "New card: add NAME what should be true",
      async (_n, arg) => {
        const m = /^(\S+)\s+([\s\S]+)$/.exec(arg);
        const n = m?.[1].toLowerCase();
        if (!m || !names().includes(n)) return `Like this: add ${names()[0]} Clean up the old images`;
        return `Card ${(await sh(bin("board"), ["add", m[2], "--for", n, "--ready"], 10_000)).text} for ${n}.`;
      },
    ],
    questions: [
      "Open questions for you",
      () =>
        open()
          .map((x) => `[${x.agent}] ${x.question}\nanswer ${x.id} YOUR TEXT`)
          .join("\n\n") || "No open questions.",
    ],
    answer: [
      "Answer a question: answer ID TEXT",
      (_n, arg) => {
        const [id, ...t] = arg.split(/\s+/);
        return answer(id, { text: t.join(" ") });
      },
    ],
    remind: ["Set a reminder: remind tomorrow 08:00 TEXT", (_n, arg) => reminders.run("remind", arg).text],
    reminders: ["List your reminders", () => reminders.run("reminders").text],
    forget: ["Drop a reminder: forget N", (n) => reminders.run("forget", n).text],
    seats: ["Accounts and quota", async () => (await sh(bin("seat"), ["status"], 20_000)).text],
    pause: ["Pause work rounds: all, or one name", (n) => pause(n, true)],
    resume: ["Resume work rounds: all, or one name", (n) => pause(n, false)],
    stop: [
      "Stop an orchestrator: stop NAME",
      async (n) => {
        if (!names().includes(n)) return `Say which one: stop ${names()[0]}`;
        loop.off[n] = true;
        saveLoop();
        return `${(await sh(bin("pio"), ["down", n])).text}. Its work rounds are off until resume ${n}.`;
      },
    ],
  };
  function pause(n, on) {
    if (n && n !== "all" && !names().includes(n)) return `No orchestrator called ${n}.`;
    if (!n || n === "all") {
      loop.paused = on;
      if (!on) loop.off = {};
    } else if (on) loop.off[n] = true;
    else {
      delete loop.off[n];
      loop.paused = false;
    }
    saveLoop();
    return `${on ? "Paused" : "Resumed"} work rounds${n && n !== "all" ? ` for ${n}` : ""}.${on ? " A round that is running finishes; stop NAME ends it now." : ""}`;
  }

  // ---------- from the orchestrators ----------
  async function say(agent, text, { loud = false, files = [], progress, route, result, mention = false } = {}) {
    let sent = 0;
    let error;
    for (const c of channels) {
      if (c.quiet && !loud && !files.length) continue; // a phone gets only what is worth interrupting someone for
      try {
        await c.say(agent, text, { files, progress, loud, route, result, mention });
        sent++;
      } catch (e) {
        error = e;
        log(`${c.name} say`, e.message);
      }
    }
    if (!sent && error) throw error;
  }
  function withBoard(me, run) {
    const board = openBoard({ me });
    try {
      return run(board);
    } finally {
      board.close();
    }
  }
  async function turn(o) {
    const round = o.loop ? readRound(o.text) : { text: o.text };
    // One reply per Discord channel or thread (the route id names it), to the newest message there
    // (card #183: one answer was posted 29 times because every owner message added a route).
    // A failed send must NOT lose the reply: only count a route delivered once its post succeeded.
    // Delivered adapters are tracked by name, not by a raw-route count: coalescing means one send
    // covers several routes, so a count cannot say which raw routes are done. `delivered` only flips
    // to "all" once every adapter has been posted; a partial failure retries the un-sent adapters.
    const sentVia = (o.sentVia ??= []);
    const byChannel = new Map();
    for (const r of o.routes ?? []) {
      if (!r?.via || sentVia.includes(r.via)) continue;
      // Coalesce per ADAPTER (routes carry no channel id; within one adapter the newest message wins).
      // A route without an id (a settled button answer) must not replace one with an id.
      const old = byChannel.get(r.via);
      if (!old || (r.id && !old.id) || (r.id && old.id)) byChannel.set(r.via, r);
    }
    for (const r of byChannel.values()) {
      const c = channels.find((x) => x.name === r.via);
      if (!c) {
        sentVia.push(r.via);
        continue;
      }
      // A throw must propagate (dispatch retries with backoff); the vias before it are recorded,
      // so the retry resumes after them instead of replaying.
      await c.say(o.agent, round.text, { replyTo: r.id });
      sentVia.push(r.via);
    }
    o.delivered = o.routes?.length ?? 0;
    if (!o.loop) return;
    const b = (loop.by[o.agent] ??= {});
    withBoard(o.agent, (board) => board.roundResult(round.text, o.failed, b.running));
    b.fails = o.failed ? (b.fails ?? 0) + 1 : 0;
    // A stopped round retries on the next model within a minute (the router moves families); only repeated
    // failures back off. 15/30/60/120 min of idle after every stop was a stall multiplier (card #172).
    const minutes = o.failed ? Math.min(120, 2 ** (b.fails - 1)) : round.minutes;
    // Floor (card #170): an orchestrator with ready cards or a doing card is never parked more than an hour
    // out — a 505-minute wait with work waiting was how two sessions stayed dead for hours unnoticed.
    const cards = withBoard(o.agent, (board) => board.cards({ project: o.agent }));
    const waiting = cards.some((c) => c.col === "ready" || c.col === "doing");
    const finished = b.running && cards.some((c) => c.col === "done" && c.updated >= Math.floor(b.running / 1000));
    const capped = waiting ? Math.min(minutes ?? 60, 60) : minutes;
    Object.assign(b, { next: Date.now() + capped * 60_000, running: 0 });
    saveLoop();
    if (!o.routes?.length && (round.text || o.failed))
      await say(o.agent, `${round.text}\n(next round in ${capped} min)`, {
        route: o.failed ? "PLATFORM/alerts" : "COMMAND/results",
        result: { text: round.text, next: b.next, failed: o.failed, finished, idle: /(?:^|\n)\W*ROUND:\s*done\b[^\n]*\s*$/i.test(o.text) },
      }).catch(() => {});
  }
  const sending = new Set();
  async function outbox() {
    const pending = new Map();
    const dir = join(STATE, "outbox");
    for (const f of fs
      .readdirSync(dir)
      .filter((x) => x.endsWith(".json"))
      .sort()) {
      const p = join(dir, f);
      const o = readJson(p);
      if (!o || !names().includes(o.agent)) {
        fs.rmSync(p, { force: true });
        continue;
      }
      if (sending.has(o.agent) || o.retryAt > Date.now()) continue;
      if (!pending.has(o.agent)) pending.set(o.agent, []);
      pending.get(o.agent).push({ p, o });
    }
    await Promise.all(
      [...pending].map(async ([agent, items]) => {
        sending.add(agent);
        try {
          for (const { p, o } of items) await dispatch(p, o);
        } finally {
          sending.delete(agent);
        }
      }),
    );
  }
  async function dispatch(p, o) {
    const original = JSON.stringify(o);
    o.text = redact(o.text);
    if (o.options) o.options = Array.isArray(o.options) ? o.options.map(redact) : redact(o.options);
    if (JSON.stringify(o) !== original) writeJson(p, o);
    try {
      if (o.files) o.files = o.files.map(sendable);
    } catch (e) {
      log("outbox attachment", e.message);
      fs.renameSync(p, `${p}.failed`);
      return;
    }
    try {
      if (o.kind === "ask") await ask(o);
      else if (o.kind === "say")
        await say(o.agent, o.text, {
          route: o.route,
          loud: o.loud || o.telegram || o.agent === "hq",
          mention: o.mention,
          files: o.files,
          progress: (o.progress ??= {}),
        });
      else await turn(o);
      fs.rmSync(p, { force: true });
    } catch (e) {
      log("outbox", o.kind, e.message);
      o.tries = (o.tries ?? 0) + 1;
      if (e.permanent || e.code === "ENOENT" || o.tries >= 5) fs.renameSync(p, `${p}.failed`);
      else {
        o.retryAt = Date.now() + 5000 * 2 ** (o.tries - 1);
        writeJson(p, o);
      }
    }
  }

  // ---------- reminders ----------
  // Every channel gets each one once, in a queue of its own: one that hangs or fails holds up no other.
  const SEND_LIMIT = 4 * 60_000; // longer than a chat app's own retries
  const told = new Set(); // so a state file that cannot be written does not repeat a message every pass
  const sendingTo = new Set();
  let reminderProblem = "";
  async function remindOn(c, items) {
    for (const { key, at } of items) {
      // Read again right before sending: it may have been forgotten or moved since this pass began.
      const r = reminders.current(key, at);
      if (!r || r.sentVia?.includes(c.name) || r.retry?.[c.name]?.at > Date.now()) continue;
      const tag = `${key} ${at} ${c.name}`;
      // Noted whenever it succeeds, also after the time limit.
      const send = (async () => {
        if (!told.has(tag)) await c.say("", redact(reminders.message(r)), { loud: true, mention: true });
        told.add(tag);
        reminders.sent(
          key,
          at,
          c.name,
          channels.map((x) => x.name),
        );
      })();
      try {
        await within(send, SEND_LIMIT);
      } catch (e) {
        log(`${c.name} reminder`, e.message);
        reminders.retry(key, at, c.name);
      }
    }
  }
  async function remind() {
    const { items, problem } = reminders.due();
    if (problem && problem !== reminderProblem) log("reminders", problem);
    reminderProblem = problem;
    // All channels noted but not finished: one was taken out of the config since.
    for (const r of items) if (channels.length && channels.every((c) => r.sentVia?.includes(c.name))) reminders.finish(r.key, r.at);
    await Promise.all(
      channels.map(async (c) => {
        if (sendingTo.has(c.name)) return;
        sendingTo.add(c.name);
        try {
          await remindOn(c, items);
        } finally {
          sendingTo.delete(c.name);
        }
      }),
    );
  }

  // ---------- work rounds ----------
  const roundText = (me) => {
    const last = withBoard(me, (board) => board.feedback());
    const feedback = last ? `Previous VERIFY failure for #${last.card} (command output):\n${last.summary}` : "";
    for (const f of [join(HOME, "round.md"), join(PACKAGE, "daemon/round.md")])
      if (fs.existsSync(f)) return [fs.readFileSync(f, "utf8").trim(), estate(), feedback].filter(Boolean).join("\n\n");
  };
  // What is free right now, from "estate"; left out when it has gone stale.
  const estate = () => {
    try {
      const f = join(STATE, "estate.txt");
      return Date.now() - fs.statSync(f).mtimeMs < 30 * 60_000 ? fs.readFileSync(f, "utf8").trim() : "";
    } catch {
      return "";
    }
  };
  async function rounds() {
    const P = projects();
    const cfg = { max_active: 3, max_rounds_per_day: 48, min_free_mb: 2500, ...P.loop };
    const day = new Date().toISOString().slice(0, 10);
    const now = Date.now();
    const free = Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"))[1]) / 1024;
    const up = names()
      .map((n) => [n, isUp(n)])
      .filter(([, l]) => l);
    // Give memory back: an idle orchestrator without a round soon is stopped. Its session continues when it is needed.
    if (free < cfg.min_free_mb + 1000) {
      const rest = up.find(([n, l]) => n !== "hq" && !l.busy && now - l.at > 20 * 60_000 && (loop.by[n]?.next ?? 0) > now + 15 * 60_000);
      if (rest) {
        log("resting", rest[0]);
        (loop.rested ??= {})[rest[0]] = now; // liveness must not undo this within the hour
        saveLoop();
        return void (await sh(bin("pio"), ["down", rest[0]]));
      }
    }
    // Card #301: a fresh-session marker (written by the orchestrator extension after several failed
    // rounds) means the session must be restarted brand-new (pio new), which reloads STATE.md instead
    // of resuming a stuck session. Review (codex4): delete the marker only after a SUCCESSFUL restart,
    // respect pause/off (leave the marker so a later resume acts), and cool down so a persistently
    // failing session cannot trigger a restart storm every 20 s.
    const freshDir = join(STATE, "fresh");
    if (fs.existsSync(freshDir)) {
      for (const f of fs.readdirSync(freshDir).filter((x) => x.endsWith(".json"))) {
        const n = f.slice(0, -5);
        const marker = readJson(join(freshDir, f), undefined);
        if (!names().includes(n) || loop.paused || loop.off[n]) continue; // leave the marker
        const lastFresh = loop.fresh?.[n] ?? 0;
        if (now - lastFresh < 30 * 60_000) continue; // cooldown: at most one fresh restart per 30 min
        // Stamp before the attempt so a failing start cannot retry every pass; the marker is kept on
        // failure and removed only after a successful start, so a later pass after cooldown retries it.
        (loop.fresh ??= {})[n] = now;
        saveLoop();
        log("fresh", n, marker?.due ? `after ${marker.due} failed rounds` : "");
        if (isUp(n)) await sh(bin("pio"), ["down", n]).catch(() => {});
        const started = await sh(bin("pio"), ["fresh", n]).catch(() => ({}));
        if (started?.ok) {
          fs.rmSync(join(freshDir, f), { force: true }); // only clear on success; retry next pass otherwise
          await say(n, `${n} was restarted fresh after repeated failed rounds. Its session reloaded from STATE.md.`, { route: "PLATFORM/daemon" }).catch(
            () => {},
          );
        }
      }
    }
    for (const [n, b] of Object.entries(loop.by)) {
      if (b.running && now - b.running > 3 * 3600_000) b.running = 0; // its answer was lost
      if (b.running && now - b.running > 120_000 && !isUp(n)) {
        // It never started, or it stopped: the round does not count, and the next try waits longer each time.
        b.fails = (b.fails ?? 0) + 1;
        Object.assign(b, { running: 0, count: Math.max(0, b.count - 1), next: now + Math.min(360, 5 * 2 ** (b.fails - 1)) * 60_000 });
        saveLoop();
        log("round lost", n, `try ${b.fails}`);
        if (b.fails === 3)
          await say(n, `${n} did not start for three work rounds. Look at its tab in herdr.`, { loud: true, route: "PLATFORM/daemon", mention: true }).catch(
            () => {},
          );
        continue;
      }
      // A card or message is waiting for one that sleeps: wake it now.
      if ((b.next ?? 0) > now && !b.running && !b.fails && !isUp(n) && fs.existsSync(join(STATE, "inbox", n)) && fs.readdirSync(join(STATE, "inbox", n)).length)
        b.next = now;
    }
    // Liveness (card #170): a session whose pid is gone or whose live record says down for over ten minutes
    // is brought back, unless it is intentionally stopped (loop.off) or memory is short. Two failed
    // restarts escalate to the owner; one is logged only.
    const dead = names().filter((n) => {
      if (loop.paused || loop.off[n] || P.orchestrators[n]?.loop === false) return false;
      const rec = readJson(join(STATE, "live", `${n}.json`), {});
      // The record still claims up:true after a kill -9; the heartbeat stops advancing, so age is the signal.
      // Two tries max, then hands off to the owner (finding 14: no retry storm, no pinging every pass).
      if (isUp(n)) {
        if (loop.rested?.[n]) delete loop.rested[n]; // back on its own: clear the marker
        return false;
      }
      if (loop.rested?.[n] && now - loop.rested[n] < 60 * 60_000) return false;
      return now - (rec.at ?? 0) > 10 * 60_000 && (loop.restarts?.[n] ?? 0) < 2;
    });
    if (dead.length && free >= cfg.min_free_mb) {
      for (const n of dead) {
        const started = await sh(bin("pio"), ["up", n]);
        const tries = ((loop.restarts ??= {})[n] = ((loop.restarts ??= {})[n] ?? 0) + 1);
        saveLoop();
        log("restart", n, `try ${tries} ${started.ok ? "issued" : "failed"}`);
        await say(n, `${n} was down; restart ${started.ok ? "issued" : "failed"} (try ${tries}).`, { route: "PLATFORM/daemon" }).catch(() => {});
        if (tries >= 2 && !started.ok)
          await say(n, `${n} failed to come back after ${tries} restarts. Look at its tab in herdr.`, {
            loud: true,
            route: "PLATFORM/daemon",
            mention: true,
          }).catch(() => {});
      }
    }
    for (const n of names()) if (isUp(n) && loop.restarts?.[n]) delete loop.restarts[n];
    if (loop.paused || free < cfg.min_free_mb) return;
    const busy = new Set([
      ...up.filter(([, l]) => l.busy).map(([n]) => n),
      ...Object.entries(loop.by)
        .filter(([, b]) => b.running)
        .map(([n]) => n),
    ]);
    if (busy.size >= cfg.max_active) return;
    const due = names()
      .filter(
        (n) =>
          P.orchestrators[n].loop &&
          !loop.off[n] &&
          !busy.has(n) &&
          (loop.by[n]?.next ?? 0) <= now &&
          !(loop.by[n]?.day === day && loop.by[n].count >= cfg.max_rounds_per_day),
      )
      .sort((a, b) => (loop.by[a]?.last ?? 0) - (loop.by[b]?.last ?? 0))[0];
    if (!due) return;
    const b = (loop.by[due] ??= {});
    if (b.day !== day) Object.assign(b, { day, count: 0 });
    Object.assign(b, { count: b.count + 1, last: now, running: now });
    saveLoop();
    log("round", due, b.count);
    try {
      await deliver(due, "loop", roundText(due));
    } catch (e) {
      log("round", due, e.message);
      Object.assign(b, { running: 0, next: now + 15 * 60_000 });
      saveLoop();
    }
  }

  // ---------- busy but silent ----------
  // An orchestrator that shows busy but has made no tool call for five minutes is probably stuck (a hung
  // command, a silent provider). Say so once per episode, not again until it either finishes or moves.
  const silentSaid = new Set();
  async function silence() {
    for (const n of names()) {
      const l = isUp(n) || null;
      const stamp = l?.busy ? Math.max(l.lastToolAt ?? 0, l.since ?? 0) : 0;
      const working = l?.busy && (l.toolRunning || toolInFlight(l.pid));
      if (l?.busy && !working && Date.now() - stamp > 5 * 60_000) {
        if (silentSaid.has(n)) continue;
        silentSaid.add(n);
        log("silent", n);
        await say(
          n,
          `${n} has been busy for ${Math.round((Date.now() - stamp) / 60_000)} min without a single tool call — it may be stuck. Look at its tab in herdr, or stop ${n}.`,
        ).catch(() => {});
      } else if (silentSaid.has(n)) silentSaid.delete(n);
    }
  }

  const core = {
    config: config(),
    chat,
    saveChat,
    names,
    isUp,
    estate,
    paused: () => loop.paused,
    log,
    chunks,
    secret,
    deliver,
    say,
    open,
    answer,
    remember: (channel, ref, what) => {
      chat.sent[`${channel}:${ref}`] = what;
      saveChat();
    },
    /** Which orchestrator (or "q:ID" for a question) a message of ours came from. */
    origin: (channel, ref) => (ref ? chat.sent[`${channel}:${ref}`] : undefined),
    save(name, buffer) {
      const p = join(STATE, "files", `${Date.now()}-${name.replace(/[^\w.-]/g, "_").slice(-80)}`);
      fs.writeFileSync(p, buffer, { mode: 0o600 });
      return p;
    },
    /** Speech to text through any OpenAI-compatible transcription endpoint. */
    async hear(path) {
      const v = core.config.voice;
      if (!v) throw new Error("voice notes are not set up (config.json: voice)");
      const f = new FormData();
      f.set("model", v.model);
      f.set("file", new Blob([fs.readFileSync(path)]), "voice.ogg");
      const r = await fetch(v.url, {
        method: "POST",
        headers: { authorization: `Bearer ${secret(v.key_file)}` },
        body: f,
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(`could not transcribe (HTTP ${r.status})`);
      return (await r.json()).text.trim();
    },
    commands: () => [...Object.entries(COMMANDS), ...extra].map(([name, [about]]) => ({ name, about })),
    async command(word, arg = "") {
      const c = COMMANDS[word] ?? extra.get(word);
      if (c) return redact((await c[1](arg.trim().split(/\s+/)[0].toLowerCase(), arg.trim())) || "Nothing to show.");
      return `Write normally to talk to ${chat.target}. Start with /${names()[0]} or @${names()[0]} to reach a specific one, or reply to its message.\n\n${core
        .commands()
        .map((x) => `${x.name}: ${x.about}`)
        .join("\n")}\n\nOrchestrators: ${names().join(", ")}`;
    },
    /** For plugins: a new command in every channel, and a repeating job. */
    addCommand: (name, about, run) => extra.set(name, [about, run]),
    async every(ms, run, label) {
      for (;;) {
        try {
          await run();
        } catch (e) {
          log(label ?? "job", e.message);
        }
        await sleep(ms);
      }
    },
    addChannel: (c) => channels.push(c),
    start() {
      for (const b of Object.values(loop.by)) b.running = 0;
      void core.every(
        1500,
        () => {
          void outbox().catch((e) => log("outbox", e.message));
        },
        "outbox",
      );
      void core.every(
        10_000,
        () => {
          void remind().catch((e) => log("reminders", e.message));
        },
        "reminders",
      );
      void core.every(20_000, rounds, "rounds");
      void core.every(60_000, silence, "silence");
    },
    stop: () => Promise.all(channels.map((c) => c.stop?.())),
  };
  return core;
}
