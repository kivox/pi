import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { ChannelType, Client, Collection } from "discord.js";
import { messageText } from "../daemon/discord-format.mjs";

const root = mkdtempSync(join(tmpdir(), "reminders-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.TZ = "Europe/London"; // a zone with daylight saving
process.env.ORCHESTRA_HOME = join(root, "home");
process.env.ORCH_STATE = join(root, "state");
mkdirSync(process.env.ORCHESTRA_HOME);
mkdirSync(process.env.ORCH_STATE);
writeFileSync(join(root, "home/projects.json"), JSON.stringify({ orchestrators: { hq: {} } }));
const { asReminder, run, stamp } = await import("../lib/reminders.mjs");
const { createCore } = await import("../daemon/core.mjs");
const FILE = join(root, "state/reminders.json");
const IMPORT = join(root, "state/reminders-import.json");
beforeEach(() => {
  for (const f of [FILE, IMPORT]) rmSync(f, { force: true });
});

const HOUR = 3_600_000;
const at = (...parts) => new Date(...parts).getTime();
const NOW = at(2026, 11, 27, 12, 0);
const items = () => (existsSync(FILE) ? Object.values(JSON.parse(readFileSync(FILE, "utf8")).items) : []);
const hand = (data) => writeFileSync(IMPORT, typeof data === "string" ? data : JSON.stringify(data));
/** A clock the test moves by hand. */
function clock(t, start = NOW) {
  const c = { now: start };
  t.mock.method(Date, "now", () => c.now);
  return c;
}
/** A daemon with these channels; returns one pass of its reminder job. A second call is a restart. */
function daemon(...channels) {
  const core = createCore();
  for (const c of channels) core.addChannel(c);
  let pass;
  core.every = (_, job, name) => {
    if (name === "reminders") pass = job;
  };
  core.start();
  // The job does not wait for the sends, so let those that can finish do so.
  return async () => {
    pass();
    await settle();
  };
}
const settle = () => new Promise(setImmediate);
const lines = (seen) => seen.map((x) => x.text.split("\n")[0]);
const channel = (name, seen, down = () => false) => ({
  name,
  quiet: true,
  async say(agent, text, o) {
    if (down()) throw Error("offline");
    seen.push({ name, agent, text, ...o });
  },
});

test("the three forms resolve to a full date that the reply repeats", () => {
  const say = (arg) => run("remind", arg, NOW).text;
  assert.equal(say("14 Jan 09:00 test revision"), "Reminder 1 set for Thu 14 Jan 2027 09:00 GMT: test revision");
  assert.equal(say("in 2h call the bank"), "Reminder 2 set for Sun 27 Dec 2026 14:00 GMT: call the bank");
  assert.equal(say("tomorrow 08:00 water the plants"), "Reminder 3 set for Mon 28 Dec 2026 08:00 GMT: water the plants");
  assert.match(say("me in 30 minutes stretch"), /12:30 GMT: stretch$/);
  assert.match(say("in 2 weeks x"), /Sun 10 Jan 2027 12:00/);
  assert.match(say("1st December at 9:00 next year"), /Wed 1 Dec 2027 09:00/);
  assert.match(say("29 Feb 09:00 leap"), /Tue 29 Feb 2028/);
  assert.match(say("3 sept 2028 10:00 x"), /3 Sep 2028 10:00 BST/);
  assert.match(say("2027-03-01 07:05 x"), /Mon 1 Mar 2027 07:05/);
});

test("wrong input gets a short answer and stores nothing", () => {
  for (const arg of ["", "soon", "14 Jan 09:00", "14 Foo 09:00 x", "31 Apr 09:00 x", "tomorrow x", "tomorrow 25:00 x", "in 0h x", "in 2x y"]) {
    const r = run("remind", arg, NOW);
    assert.equal(r.ok, false, arg);
    assert.match(r.text, /Like this:\nremind 14 Jan 09:00/);
    assert.ok(r.text.length < 300);
  }
  assert.match(run("remind", "today 08:00 x", NOW).text, /Sun 27 Dec 2026 08:00 GMT has already passed/);
  assert.match(run("remind", "14 Jan 2020 09:00 x", NOW).text, /already passed/);
  assert.match(run("remind", `in 1h ${"x".repeat(1001)}`, NOW).text, /under 1000/);
  assert.match(run("forget", "x", NOW).text, /Like this: forget 3/);
  assert.match(run("forget", "9", NOW).text, /No reminder 9/);
  assert.equal(items().length, 0);
  assert.equal(run("reminders", "", NOW).text, "No reminders.");
});

test("daylight saving: days keep the clock time, hours are elapsed, a skipped time moves on, a repeated one fires once", async (t) => {
  const c = clock(t, at(2027, 2, 27, 12, 0)); // the clocks go forward at 01:00 on 28 March
  const when = (arg) => run("remind", arg).text.replace(/^.*set for (.*): x$/, "$1");
  assert.equal(when("in 24h x"), "Sun 28 Mar 2027 13:00 BST");
  assert.equal(when("in 1d x"), "Sun 28 Mar 2027 12:00 BST");
  assert.equal(when("tomorrow 09:00 x"), "Sun 28 Mar 2027 09:00 BST");
  assert.equal(when("tomorrow 01:30 x"), "Sun 28 Mar 2027 02:30 BST");
  assert.equal(items().find((r) => stamp(r.at).includes("09:00")).at - c.now, 20 * HOUR);
  rmSync(FILE);
  c.now = at(2027, 9, 30, 12, 0); // and back at 02:00 on 31 October, so 01:30 comes twice
  assert.equal(when("31 Oct 01:30 x"), "Sun 31 Oct 2027 01:30 BST");
  const seen = [];
  const pass = daemon(channel("desk", seen));
  c.now = items()[0].at;
  await pass();
  c.now += HOUR;
  await pass();
  assert.equal(seen.length, 1);
});

test("sent once when due, also after a restart; one missed while down is sent late and says so", async (t) => {
  const c = clock(t);
  const seen = [];
  const phone = channel("phone", seen);
  let pass = daemon(phone);
  run("remind", "in 2h call the bank");
  await pass();
  assert.equal(seen.length, 0);
  c.now += 2 * HOUR;
  await pass();
  await pass();
  assert.deepEqual(seen, [{ name: "phone", agent: "", text: "Reminder: call the bank", loud: true, mention: true }]);
  await daemon(phone)();
  assert.equal(seen.length, 1);
  run("remind", "in 1h stretch");
  c.now += 30 * HOUR; // the daemon is down meanwhile
  pass = daemon(phone);
  await pass();
  await pass();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].text, "Reminder: stretch\n(late: it was due Sun 27 Dec 2026 15:00 GMT)");
  assert.equal(items().length, 0);
});

test("a failed send is kept, and retried only where it failed, across a restart", async (t) => {
  const c = clock(t);
  const seen = [];
  let down = true;
  let tries = 0;
  const both = () => [channel("phone", seen), channel("desk", seen, () => ++tries > 0 && down)];
  run("remind", "in 1m call the bank");
  c.now += 60_000;
  const pass = daemon(...both());
  await pass();
  await pass(); // too soon for another try
  assert.deepEqual([seen.map((x) => x.name), tries], [["phone"], 1]);
  assert.match(run("reminders").text, /call the bank \(due, not sent yet\)/);
  c.now += 10_000;
  await daemon(...both())();
  assert.equal(tries, 2);
  down = false;
  c.now += HOUR;
  const again = daemon(...both());
  await again();
  await again();
  assert.deepEqual(
    seen.map((x) => x.name),
    ["phone", "desk"],
  );
  assert.match(seen[1].text, /late: it was due/);
  assert.equal(run("reminders").text, "No reminders.");
});

test("with no channel up, a due reminder waits", async (t) => {
  const c = clock(t);
  run("remind", "in 1m x");
  c.now += 60_000;
  await daemon()();
  const seen = [];
  c.now += HOUR;
  await daemon(channel("desk", seen))();
  assert.equal(seen.length, 1);
});

test("imported reminders: one per id, a new date replaces the old one, forgotten and sent ones stay so", async (t) => {
  const c = clock(t);
  const seen = [];
  const pass = daemon(channel("desk", seen));
  const data = { a: { at: "2027-01-14 09:00", text: "first" }, b: { at: "2027-01-15T09:00", text: "second" } };
  hand(data);
  await pass();
  await pass();
  assert.equal(items().length, 2);
  assert.match(run("reminders").text, /^1\. Thu 14 Jan 2027 09:00 GMT: first\n2\. Fri 15 Jan 2027 09:00 GMT: second$/);

  data.a = { at: "2027-01-20 09:00", text: "first, moved" };
  hand(data);
  c.now = at(2027, 0, 14, 9, 0);
  await pass();
  assert.equal(seen.length, 0); // the old date no longer counts
  c.now = at(2027, 0, 15, 9, 0);
  await pass();
  hand(data); // the script runs again
  await pass();
  await daemon(channel("desk", seen))();
  assert.deepEqual(
    seen.map((x) => x.text),
    ["Reminder: second"],
  );
  data.b.at = "2027-01-16 09:00"; // a sent one that moves is due again, under the same number
  hand(data);
  assert.match(run("reminders").text, /^2\. Sat 16 Jan.*\n1\. Wed 20 Jan/);

  assert.match(run("forget", "1").text, /Forgot reminder 1: Wed 20 Jan 2027 09:00 GMT: first, moved/);
  hand(data);
  assert.doesNotMatch(run("reminders").text, /first/);
  delete data.b; // taken out before it was due
  hand(data);
  assert.equal(run("reminders").text, "No reminders.");
  c.now = at(2027, 0, 30);
  await pass();
  assert.equal(seen.length, 1);
});

test("a broken import file loses nothing and says so; bad entries and old history are not sent", async (t) => {
  clock(t);
  const seen = [];
  const pass = daemon(channel("desk", seen));
  hand({ a: { at: "2027-01-14 09:00", text: "kept" } });
  await pass();
  hand('{"a": {"at": ');
  assert.match(run("reminders").text, /kept\n\nreminders-import.json cannot be read/);
  hand([]);
  assert.match(run("reminders").text, /kept\n\nreminders-import.json must be/);
  hand({
    a: { at: "2027-01-14 09:00", text: "kept" },
    nodate: { at: "2027-02-30 09:00", text: "x" },
    empty: null,
    yesterday: { at: "2026-12-26 09:00", text: "late" },
    lastyear: { at: "2025-12-26 09:00", text: "history" },
  });
  await pass();
  assert.deepEqual(
    seen.map((x) => x.text.split("\n")[0]),
    ["Reminder: late"],
  );
  assert.match(run("reminders").text, /skipped:\nnodate: needs "at".*\nempty: needs "at"/);
});

test("pio runs the same three from the shell, and writers at the same time lose nothing", async () => {
  const pio = (...args) => promisify(execFile)(new URL("../bin/pio", import.meta.url).pathname, args, { env: process.env });
  await Promise.all(Array.from({ length: 8 }, (_, i) => pio("remind", "in", "2h", `item ${i}`)));
  assert.deepEqual(
    items()
      .map((r) => r.n)
      .sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.match((await pio("reminders")).stdout, /item 7/);
  assert.match((await pio("forget", "3")).stdout, /^Forgot reminder 3:/);
  assert.equal(items().length, 7);
  await assert.rejects(pio("remind", "whenever"), { code: 2, stderr: /Like this:/ });
});

test("only the three commands are taken from chat", () => {
  assert.deepEqual(asReminder("Remind in 2h call"), ["remind", "in 2h call"]);
  assert.deepEqual(asReminder("Reminders."), ["reminders", ""]);
  assert.deepEqual(asReminder("forget #3"), ["forget", "3"]);
  for (const text of ["remind me tomorrow 08:00 x", "remind 31 Feb 09:00 x", "remind 14 Jan 09:00", "remind 2027-01-14 at 9:00 x"])
    assert.equal(asReminder(text)?.[0], "remind", text);
  for (const text of [
    "forget it",
    "forget 3 of those",
    "reminders are broken",
    "reminded them",
    "remind",
    "Remind me again how this works",
    "remind me what we decided",
    "remind me tomorrow about the release",
    "remind me in 2 words what it does",
    "remind the team that 3 builds failed at 10:00",
    "@hq remind in 1h x",
  ])
    assert.equal(asReminder(text), null, text);
});

test("Telegram answers the commands itself and passes other messages on", async (t) => {
  const { create } = await import("../daemon/channels/telegram.mjs");
  const said = [];
  const passed = [];
  let served = false;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const method = url.split("/").at(-1);
    if (method === "getUpdates") {
      if (served) return new Promise(() => {});
      served = true;
      const texts = ["remind in 2h call the bank", "/reminders", "forget 1", "Remind me again how this works"];
      const result = texts.map((text, i) => ({ update_id: i, message: { chat: { type: "private" }, from: { id: 1 }, message_id: i, text } }));
      return { json: async () => ({ ok: true, result }) };
    }
    if (method === "sendMessage") said.push(JSON.parse(opts.body).text);
    return { json: async () => ({ ok: true, result: { message_id: 100 } }) };
  });
  const core = createCore();
  void create({ ...core, secret: () => "1", deliver: async (...args) => passed.push(args) }, {}).start();
  for (let i = 0; i < 100 && !passed.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(said.length, 3);
  assert.match(said[0], /^Reminder 1 set for .*: call the bank$/);
  assert.match(said[1], /^1\. .*call the bank$/);
  assert.match(said[2], /^Forgot reminder 1/);
  assert.equal(passed[0][0], "hq");
});

test("Discord answers the commands itself, and a due one pings in the alerts room", async (t) => {
  const { create } = await import("../daemon/channels/discord.mjs");
  const on = {};
  const posted = [];
  const all = new Collection();
  const guild = {
    id: "guild",
    client: { user: { id: "bot" } },
    roles: { cache: new Collection(), create: async () => ({ id: "role-viewer" }) },
    commands: { create: async () => {} },
    channels: {
      fetch: async () => all,
      async create(o) {
        const id = String(all.size + 1);
        const c = { ...o, id, parentId: o.parent, setTopic: async () => {}, send: async (m) => ({ id: `${posted.push({ room: id, ...m })}` }) };
        all.set(id, c);
        return c;
      },
    },
  };
  const hook = function (name, handler) {
    on[name] = handler;
    if (name === "clientReady") this.guilds.fetch = async () => guild;
    return this;
  };
  t.mock.method(Client.prototype, "once", hook);
  t.mock.method(Client.prototype, "on", hook);
  const core = createCore();
  const discord = create({ ...core, command: async (w, a) => (w === "seats" ? "" : core.command(w, a)) }, { guild: "guild", owners: ["1"] });
  t.after(() => discord.stop());
  on.clientReady();
  for (let i = 0; i < 100 && !posted.length; i++) await new Promise((r) => setTimeout(r, 20));
  const category = all.find((c) => c.type === ChannelType.GuildCategory && c.name === "COMMAND");
  const alerts = all.find((c) => c.name === "alerts" && c.parentId === category.id).id;

  const replies = [];
  await on.messageCreate({
    guildId: "guild",
    author: { bot: false, id: "1" },
    channelId: alerts,
    channel: { isThread: () => false },
    attachments: new Map(),
    content: "remind in 2h call the bank",
    reply: async (text) => replies.push(text),
  });
  assert.match(replies[0].content, /^Reminder 1 set for .*: call the bank$/);

  clock(t, Date.now() + 2 * HOUR);
  posted.length = 0;
  await daemon(discord)();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].room, alerts);
  assert.deepEqual(posted[0].allowedMentions, { parse: [], users: ["1"] });
  assert.match(messageText(posted[0]), /^### Reminder · needs you <@1>[\s\S]*call the bank/);
});

test("a send that hangs holds up no other channel, and is tried again after the time limit", async (t) => {
  const c = clock(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  let hung = 0;
  const stuck = {
    name: "desk",
    say() {
      hung++;
      return new Promise(() => {});
    },
  };
  const pass = daemon(stuck, channel("phone", seen));
  run("remind", "in 1m first");
  c.now += 60_000;
  await pass();
  run("remind", "in 1m second");
  c.now += 60_000;
  await pass();
  assert.deepEqual(lines(seen), ["Reminder: first", "Reminder: second"]);
  assert.equal(hung, 1);
  t.mock.timers.tick(4 * 60_000);
  await settle();
  c.now += 4 * 60_000;
  await pass();
  assert.equal(hung, 2);
  assert.equal(seen.length, 2);
  assert.match(run("reminders").text, /first \(due, not sent yet\)\n.*second \(due, not sent yet\)/);
});

test("a send that succeeds after the time limit is noted and not repeated", async (t) => {
  const c = clock(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = Promise.withResolvers();
  let calls = 0;
  const pass = daemon({
    name: "desk",
    say() {
      calls++;
      return slow.promise;
    },
  });
  run("remind", "in 1m x");
  c.now += 60_000;
  await pass();
  t.mock.timers.tick(4 * 60_000);
  await settle();
  slow.resolve();
  await settle();
  c.now += HOUR;
  await pass();
  assert.equal(calls, 1);
  assert.equal(run("reminders").text, "No reminders.");
});

test("an empty or damaged state file is kept aside and the owner is told; only a missing one starts empty", async (t) => {
  clock(t);
  for (const bad of ["", '{"next": 4, "items": ', "[]", '{"next": 2, "items": {"1": null}}']) {
    writeFileSync(FILE, bad);
    const reply = run("reminders").text;
    const aside = /is kept as (\S+)\. Reminders/.exec(reply)?.[1];
    assert.ok(aside, reply);
    assert.equal(readFileSync(aside, "utf8"), bad);
    rmSync(FILE);
  }
  const seen = [];
  const pass = daemon(channel("desk", seen));
  await pass(); // no file at all: nothing to say
  assert.equal(seen.length, 0);
  writeFileSync(FILE, ""); // found by the daemon itself
  await pass();
  await pass();
  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /reminder file was unreadable and is kept as/);
});

test("forgotten or moved while an earlier one is being sent: it does not fire", async (t) => {
  const c = clock(t);
  hand({ a: { at: "2026-12-27 12:03", text: "moved" } });
  run("remind", "in 1m first");
  run("remind", "in 2m forgotten");
  const seen = [];
  const pass = daemon({
    name: "desk",
    async say(_agent, text) {
      if (!seen.length) {
        run("forget", "3");
        hand({ a: { at: "2027-01-14 09:00", text: "moved" } });
      }
      seen.push({ text });
    },
  });
  c.now += 5 * 60_000;
  await pass();
  assert.deepEqual(lines(seen), ["Reminder: first"]);
  assert.match(run("reminders").text, /^1\. Thu 14 Jan 2027 09:00 GMT: moved$/);
});

test("the repeated autumn hour: the second 01:30 comes before next year's", () => {
  const now = Date.UTC(2026, 9, 25, 1, 10); // 01:10 GMT, ten minutes after the clocks went back
  for (const arg of ["25 Oct 01:30 x", "today 01:30 x", "2026-10-25 01:30 x"])
    assert.match(run("remind", arg, now).text, /set for Sun 25 Oct 2026 01:30 GMT/, arg);
  assert.match(run("remind", "25 Oct 01:30 x", Date.UTC(2026, 9, 24, 12)).text, /Sun 25 Oct 2026 01:30 BST/);
});

test("an import entry of the wrong type is skipped and named, and the rest still go out", async (t) => {
  const c = clock(t);
  const due = "2026-12-27 12:01";
  hand({
    object: { at: { toString: 1 }, text: "x" },
    good: { at: due, text: "good" },
    list: { at: [due], text: "x" },
    number: { at: 5, text: "x" },
    word: "x",
    untexted: { at: due, text: { toString: 1 } },
  });
  const listed = run("reminders").text;
  assert.match(listed, /good/);
  for (const id of ["object", "list", "number", "word", "untexted"]) assert.match(listed, new RegExp(`\n${id}: needs`));
  const seen = [];
  c.now += 60_000;
  await daemon(channel("desk", seen))();
  assert.deepEqual(lines(seen), ["Reminder: good"]);
});
