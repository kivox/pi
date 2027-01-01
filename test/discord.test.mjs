import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ChannelType, Collection, MessageFlags } from "discord.js";
import { create } from "../daemon/channels/discord.mjs";
import { commands, slash } from "../daemon/discord-commands.mjs";
import { card, format, messageText, preview, summary } from "../daemon/discord-format.mjs";
import { mention, pingOnSay, publish, reconcile, renderBoard, snapshot, syncCards } from "../daemon/discord-layout.mjs";

const save = () => {};
test("Discord migrates only scoped channels and archives and restores by ID", async () => {
  const all = new Collection();
  const g = {
    id: "guild",
    client: { user: { id: "bot" } },
    channels: {
      fetch: () => all,
      create(opts) {
        const c = {
          ...opts,
          id: String(all.size + 1),
          parentId: opts.parent,
          setParent(id, options) {
            assert.equal(options.lockPermissions, true);
            this.parentId = id;
          },
        };
        all.set(c.id, c);
        return c;
      },
    },
  };
  const old = g.channels.create({ name: "ORCHESTRA", type: ChannelType.GuildCategory });
  const other = g.channels.create({ name: "fleet", parent: "other", type: 0 });
  const fleet = g.channels.create({ name: "fleet", parent: old.id, type: 0 });
  const watch = g.channels.create({ name: "watch", parent: old.id, type: 0 });
  const state = {};
  const tick = (names) => reconcile(g, ["owner"], "ORCHESTRA", names, state, save);
  const first = await tick(["fleet", "hq"]);
  assert.equal(first.projects.fleet, fleet);
  assert.equal(fleet.parentId, state.ids.PROJECTS);
  assert.equal(watch.parentId, state.ids.PLATFORM);
  assert.notEqual(first.rooms["COMMAND/hq"], first.projects.hq);
  assert.equal(all.get(state.ids.COMMAND).permissionOverwrites[0].id, "guild");
  const count = all.size;
  await tick(["hq"]);
  assert.equal(fleet.parentId, state.ids.ARCHIVE);
  await tick(["hq", "fleet", "app"]);
  assert.equal(fleet.parentId, state.ids.PROJECTS);
  assert.equal(other.parentId, "other");
  assert.equal(all.size, count + 1);
});
test("Discord card events reuse one thread through completion", async () => {
  const sent = [],
    s = { cursor: 0 };
  const t = {
    id: "thread",
    send: (x) => sent.push(x),
    setArchived: (x) => {
      t.archived = x;
    },
  };
  const g = {
    channels: {
      fetch: (id) => {
        assert.equal(id, t.id);
        return t;
      },
    },
  };
  let created = 0;
  const projects = {
    app: {
      threads: {
        create: ({ name }) => {
          assert.equal(name, "#7 Fix (app)");
          created++;
          return t;
        },
      },
    },
  };
  const card = { id: 7, title: "Fix", project: "app", col: "doing" };
  const tick = (seq, text, cards) => syncCards(g, projects, s, save, { events: [{ ...card, who: "app", seq, text }], cards, end: seq });
  await tick(1, "taken", [card]);
  assert.equal(s.threads[7], t.id);
  await tick(2, "tested", [card]);
  await tick(3, "doing -> done", []);
  assert.ok(sent.every((m) => m.flags & MessageFlags.SuppressNotifications));
  assert.deepEqual(
    sent.map((m) => m.content),
    ["app · taken", "app · tested", "app · doing -> done"],
  );
  assert.equal(created, 1);
  assert.equal(t.archived, true);
  assert.equal(s.cursor, 3);
});

test("a secret in a card title or note never reaches Discord", async () => {
  const sent = [];
  const s = { cursor: 0, threads: {} };
  const t = {
    id: "thread",
    send: (x) => sent.push(x),
    setArchived: () => {},
  };
  const g = { channels: { fetch: () => t } };
  const names = [];
  const projects = { app: { threads: { create: ({ name }) => (names.push(name), t) } } };
  const card = { id: 8, title: "rotate key sk-abcdefghijklmnopqrstuv", project: "app", col: "doing" };
  const tick = (seq, text, cards) => syncCards(g, projects, s, save, { events: [{ ...card, who: "app", seq, text }], cards, end: seq });
  await tick(1, "taken", [card]);
  await tick(2, "used token sk-abcdefghijklmnopqrstuv in a note", [card]);
  assert.match(names[0], /\[hidden\]/);
  assert.ok(!names[0].includes("sk-abcdefghijklmnopqrstuv"));
  for (const m of sent) assert.ok(!m.content.includes("sk-abcdefghijklmnopqrstuv"), m);
});
test("Discord board fixture and durable single message", async () => {
  const result = renderBoard(
    { app: "busy", hq: "up" },
    "live a\nwait b\nqueue 0",
    "hosts ok",
    [{ id: 7, title: "Fix", col: "doing", project: "app", prio: 1 }, { col: "ready" }],
    {},
  );
  assert.equal(
    result,
    "**Orchestra**\napp busy · hq up\n**Seats** 1 live, 1 waiting · queue 0\n**Services** 0 down · hosts ok\n**Cards** 1 doing, 1 ready, 1 urgent\n#7 Fix (app)",
  );
  const calls = [],
    state = {};
  const hq = {
    send: () => {
      calls.push("send");
      return { id: "42" };
    },
    messages: { fetch: ({ message }) => calls.push("fetch " + message), edit: (id) => calls.push(id) },
  };
  await publish(hq, state, save, result);
  await publish(hq, { ...state }, save, result);
  await publish(hq, state, save, "changed");
  assert.deepEqual(calls, ["send", "fetch 42", "42"]);
});
test("Discord owner slash interactions dispatch through core and approve once", async () => {
  const calls = [];
  const core = {
    names: () => ["app"],
    open: () => [{ id: "ab", approve: true }],
    deliver: (...args) => calls.push(args),
    answer: (...args) => {
      calls.push(args);
      return "ok";
    },
    command: (...args) => {
      calls.push(args);
      return "ok";
    },
    chunks: (x) => [x],
  };
  const run = (commandName, id = "owner") =>
    slash(
      {
        id: "interaction",
        commandName,
        user: { id },
        isAutocomplete: () => false,
        reply: save,
        deferReply: save,
        editReply: save,
        options: { getString: (k) => ({ name: "app", id: "ab", question: "Ready?" })[k] },
      },
      core,
      new Set(["owner"]),
      "discord",
    );
  await run("approve", "visitor");
  assert.equal(calls.length, 0);
  for (const c of commands()) await run(c.name);
  assert.deepEqual(calls, [
    ["status", "app"],
    ["board", "app"],
    ["seats", "app"],
    ["app", "owner", "[The owner, on Discord]\nReady?", { via: "discord", id: "interaction" }],
    ["pause", "app"],
    ["ab", { index: 0 }, "discord"],
  ]);
});

test("Discord does not repost the board on transient edit failures", async () => {
  const hq = {
    messages: {
      edit() {
        throw new Error("offline");
      },
    },
    send: () => assert.fail("duplicate"),
  };
  await assert.rejects(publish(hq, { board: "42" }, save, "new"), /offline/);
});
test("Discord completion hides pending approvals and omission never grants one", async () => {
  const core = {
    open: () => [
      { approve: true, id: "ab", question: "Run?" },
      { approve: false, id: "cd", question: "Name?" },
    ],
    chunks: (x) => [x],
  };
  const owners = new Set(["owner"]);
  const i = {
    user: { id: "visitor" },
    commandName: "approve",
    isAutocomplete: () => true,
    respond: (x) => x,
    options: { getFocused: () => "a", getString: () => null },
  };
  assert.deepEqual(await slash(i, core, owners, "discord"), []);
  i.user.id = "owner";
  assert.deepEqual(await slash(i, core, owners, "discord"), [{ name: "ab Run?", value: "ab" }]);
  let reply;
  await slash(
    {
      ...i,
      isAutocomplete: () => false,
      deferReply: save,
      editReply: (x) => {
        reply = x;
      },
    },
    core,
    owners,
    "discord",
  );
  assert.equal(reply, "ab Run?");
});

test("a message that needs the owner pings them and nothing else pings anyone", () => {
  const { prefix, allowedMentions } = mention(["42", "7"]);
  assert.equal(prefix, "<@42> <@7>");
  assert.deepEqual(allowedMentions, { parse: [], users: ["42", "7"] });
  const none = mention([]);
  assert.equal(none.prefix, "");
  assert.deepEqual(none.allowedMentions.users, []);
});

test("says never ping unless they explicitly ask for the owner; asks always do", () => {
  // The owner was tagged on round reports and plain says that needed nothing from them: never again.
  assert.equal(pingOnSay({ loud: true }), false);
  assert.equal(pingOnSay({ route: "COMMAND/results" }), false);
  assert.equal(pingOnSay({ replyTo: 123 }), false); // a reply says a thing back; it does not demand action
  assert.equal(pingOnSay({ loud: true, route: "COMMAND/alerts", replyTo: 9 }), false);
  assert.equal(pingOnSay({}), false);
  assert.equal(pingOnSay({ mention: true }), true); // the rare explicit case
});

test("Discord formats markdown outside fences and budgets the entire component tree", () => {
  const table = "| Item | Status |\n|---|---|\n| Build | OK |";
  const fence = "```md\n" + table + "\n```";
  assert.equal(format("Final summary - round complete:\n" + table + "\n" + fence, 0), "**Build**: OK\n" + fence);
  assert.equal(format("Item | State | Note\n---|---|---\nA|OK|Ready", 0), "**A**: OK · Ready");
  assert.equal(
    format("#### Check\n/home/user/repo/file.js 1970-01-01T00:01:00Z (next round in 2 min)", 0),
    "**Check**\n`file.js` <t:60:R> (Next round <t:120:R>)",
  );
  assert.equal(preview("Hello\n" + fence, 20), "Hello…");
  const data = { agent: "app", status: "done", footer: "Next round", body: "x".repeat(9000) };
  assert.match(summary(format(data.body + "\nNext: run checks", 0)), /Next:\*\* run checks/);
  const payload = card(data);
  assert.equal(messageText(payload).replaceAll("\n", "").length, 4000);
  assert.throws(() => card({ ...data, rows: Array(6).fill({ toJSON: () => ({ components: Array(5).fill({}) }) }) }), RangeError);
});

test("Discord renders an A2UI surface as markdown through say()", async () => {
  const { channel, sent } = fakeDiscord();
  const surface = [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "board",
        catalogId: "https://ui.tcp.systems/a2ui/catalog/v1",
        components: [
          { id: "root", component: "Column", children: ["t1", "tbl"] },
          { id: "t1", component: "Text", text: "Live board snapshot (first 12 cards)" },
          {
            id: "tbl",
            component: "DataTable",
            columns: [
              { key: "id", label: "Card" },
              { key: "project", label: "Project" },
              { key: "col", label: "Col" },
            ],
            rows: [
              { id: 313, project: "harness", col: "doing", title: "Use the rest of the API" },
              { id: 430, project: "suite", col: "done", title: "Mount Acumen MCP surface in gateway" },
            ],
          },
        ],
      },
    },
  ];
  await channel.say("app", undefined, { surface, route: "COMMAND/results" });
  const mt = messageText(sent[0]);
  assert.ok(mt.includes("Live board snapshot (first 12 cards)"), mt);
  assert.ok(mt.includes("313") && mt.includes("harness") && mt.includes("doing"), mt);
  assert.ok(mt.includes("430") && mt.includes("suite") && mt.includes("done"), mt);
  // Container components (root Column) render no text of their own — no "[Column]" junk line.
  assert.ok(!mt.includes("[Column]"), mt);
  // Table headers use author-provided labels (Card, Project, Col), not raw keys (id, project, col).
  assert.ok(mt.includes("Card") && mt.includes("Project") && mt.includes("Col"), mt);
  assert.ok(!mt.includes("| id |"), mt);
  // Row titles are extra row data, not inline table columns (they live in the full-report attachment).
  assert.ok(!mt.includes("Use the rest of the API"), mt);
});

test("Discord falls back to plain text when a surface renders nothing", async () => {
  const { channel, sent } = fakeDiscord();
  // A surface with no root renders nothing; plain text must be used instead of the "—" placeholder.
  const surface = [{ createSurface: { surfaceId: "x", components: [] } }];
  await channel.say("app", "hello owner", { surface, route: "COMMAND/results" });
  const mt = messageText(sent[0]);
  assert.ok(mt.includes("hello owner"), mt);
  assert.ok(!mt.includes("—"), mt);
});

function fakeDiscord() {
  const handlers = {},
    state = {},
    sent = [],
    edits = [],
    answers = [],
    remembered = [];
  const client = {
    on: (name, cb) => {
      handlers[name] = cb;
    },
    once() {},
  };
  const messages = new Map();
  const room = {
    id: "results",
    isThread: () => false,
    sendTyping: async () => {},
    messages: {
      async fetch(ref) {
        const m = messages.get(ref.message ?? ref);
        if (!m) throw Object.assign(new Error("deleted"), { code: 10008 });
        return m;
      },
    },
    async send(data) {
      if (room.reject && data.flags & MessageFlags.IsComponentsV2) throw new Error("no components");
      sent.push(data);
      const m = {
        ...data,
        id: String(sent.length),
        createdTimestamp: 0,
        flags: { has: (f) => Boolean(f & data.flags) },
        async edit(next) {
          edits.push(next);
          Object.assign(this, next, { flags: this.flags });
          return this;
        },
      };
      messages.set(m.id, m);
      return m;
    },
  };
  const calls = [];
  const core = {
    log() {},
    remember: (...a) => remembered.push(a),
    answer: (...a) => {
      answers.push(a);
      return "ok";
    },
    origin: () => "app",
    names: () => ["app"],
    deliver: (...a) => calls.push(a),
  };
  const connect = () => create(core, { guild: "g", owners: ["owner"] }, { client, rooms: { "COMMAND/results": room, "COMMAND/approvals": room }, state, save });
  const channel = connect();
  const round = (text, extra = {}) => channel.say("app", text, { result: { text, next: 120000, ...extra } });
  return { channel, connect, room, round, handlers, state, messages, sent, edits, answers, remembered, calls };
}

test("Discord results survive restart, skip unchanged edits, replace deleted cards and keep the full report private", async () => {
  const { round, connect, room, handlers, messages, sent, edits, remembered, calls } = fakeDiscord();
  const text = "x".repeat(9000);
  await round("starting");
  const channel = connect();
  await channel.say("app", "starting", { result: { text: "starting", next: 120000 } });
  assert.equal(edits.length, 0);
  await round("changed");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].flags, MessageFlags.IsComponentsV2, "Discord refuses any other flag on an edit");
  messages.delete("1");
  await round(text);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].flags & MessageFlags.SuppressNotifications);
  assert.equal(sent[1].components[1].components[0].label, "Full report");
  assert.deepEqual(remembered.at(-1), ["discord", "2", "app"]);
  const replies = [];
  const click = {
    guildId: "g",
    user: { id: "other" },
    isButton: () => true,
    customId: "report",
    message: { id: "2" },
    deferReply: (x) => replies.push(x),
    editReply: (x) => replies.push(x),
  };
  await handlers.interactionCreate(click);
  assert.deepEqual(replies, []);
  await handlers.interactionCreate({ ...click, user: { id: "owner" } });
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(replies[1].files[0].attachment.toString(), text);
  await handlers.messageCreate({
    id: "3",
    guildId: "g",
    author: { id: "owner" },
    channel: room,
    channelId: room.id,
    reference: { messageId: "2" },
    content: "explain",
    attachments: new Map(),
    createdTimestamp: 0,
  });
  assert.match(calls[0][2], /reply to .*app · working.*xxx/);
  await round("fixed", { finished: true });
  await round("failed", { failed: true });
  assert.equal(sent.length, 4);
});

test("Discord approval, typed answer and settlement retain owner checks and legacy content", async () => {
  const { channel, handlers, sent, edits, answers, room } = fakeDiscord();
  const q = {
    id: "abc",
    agent: "app",
    approve: true,
    question: "What: restart\nWhy: fix\nProof: pass\nRollback: revert",
    options: ["Approve once", "Always allow", "No"],
  };
  const id = await channel.ask(q);
  assert.match(messageText(sent[0]), /\*\*Rollback:\*\* revert/);
  assert.deepEqual(sent[0].allowedMentions.users, ["owner"]);
  const events = [];
  const click = {
    guildId: "g",
    user: { id: "other" },
    isButton: () => true,
    customId: "q:abc:1",
    showModal: (m) => events.push(m.toJSON()),
    deferUpdate: () => events.push("ack"),
    followUp: async (x) => events.push(x),
    reply: async (x) => events.push(x),
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isStringSelectMenu: () => false,
  };
  await handlers.interactionCreate(click);
  assert.equal(answers.length, 0);
  assert.ok(events.some((e) => e?.content === "Owner only.")); // private reply, no ack
  assert.ok(!events.includes("ack"));
  click.user.id = "owner";
  click.customId = "q:abc:1";
  await handlers.interactionCreate(click);
  assert.deepEqual(answers[0], ["abc", { index: 1 }, "discord"]);
  assert.ok(events.includes("ack"));
  assert.ok(events.some((e) => typeof e === "object" && e?.content === "ok")); // click reply shown
  click.customId = "words:abc";
  await handlers.interactionCreate(click);
  assert.ok(events.some((e) => e?.custom_id === click.customId)); // modal shown
  const submit = {
    ...click,
    isButton: () => false,
    isModalSubmit: () => true,
    fields: { getTextInputValue: () => "No" },
    deferReply: (x) => events.push(x),
    editReply: (x) => events.push(x),
  };
  await handlers.interactionCreate({ ...submit, user: { id: "other" } });
  assert.equal(answers.length, 1);
  await handlers.interactionCreate(submit);
  assert.deepEqual(answers[1], ["abc", { text: "No" }, "discord"]);
  await channel.settle(q, id, "No");
  assert.equal(edits[0].components.length, 1);
  assert.match(messageText(edits[0]), /Your answer:\*\* No/);
  room.reject = true;
  const plain = await channel.ask(q);
  assert.match(sent[1].content, /restart/);
  await channel.settle(q, plain, "No");
  assert.deepEqual(edits[1].components, []);
  assert.match(edits[1].content, /No$/);
});

test("Discord fallback preserves long redacted text and edits a plain result in place", async () => {
  const { channel, room, sent, round, edits, state } = fakeDiscord();
  room.reject = true;
  const text = "sk-abcdefghijklmnopqrstuv\n" + "x".repeat(9000);
  await channel.say("app", text, { route: "COMMAND/results" });
  assert.equal(sent[0].files.length, 1);
  assert.equal(sent[0].files[0].attachment.toString(), "[hidden]\n" + "x".repeat(9000));
  assert.ok(sent[0].content.length <= 2000);
  await round(text);
  assert.match(state.results.app.text, /^\[hidden\]/);
  await round("different");
  assert.equal(sent.length, 2);
  assert.match(edits[0].content, /different/);
});

test("a plain card keeps one answer block and a receipt line, and a late settle cannot undo a receipt", async () => {
  const { channel, sent, edits, room } = fakeDiscord();
  room.reject = true; // components refused: a plain card
  const q = { id: "pl1", agent: "app", question: "Deploy?", options: ["Yes", "No"] };
  const ref = await channel.ask(q);
  assert.match(sent[0].content, /Deploy\?/);
  await channel.settle(q, ref, "Yes");
  await channel.settle(q, ref, "No");
  const last = edits.at(-1).content;
  assert.equal(last.match(/Your answer/g).length, 1);
  assert.match(last, /No$/);
  await channel.onReceived(q, ref, "No");
  const done = edits.at(-1).content;
  assert.equal(done.match(/Your answer/g).length, 1);
  assert.match(done, /app received it/);
});

test("a settle that starts before the receipt cannot overwrite it, a missing card is an error, and a question may contain the marker text", async () => {
  const { channel, edits, room, messages } = fakeDiscord();
  room.reject = true;
  const q = { id: "pl2", agent: "app", question: "Deploy?\n**Your answer:** is shown below", options: ["Yes", "No"] };
  const ref = await channel.ask(q);
  // Slow the first edit so the receipt overlaps it; serial() must keep them ordered.
  const card = messages.get(ref);
  const edit = card.edit.bind(card);
  let first = true;
  const started = [];
  card.edit = async (next) => {
    started.push(next.content);
    if (first) {
      first = false;
      await new Promise((r) => setTimeout(r, 30));
    }
    return edit(next);
  };
  const settled = channel.settle(q, ref, "Yes");
  const got = channel.onReceived(q, ref, "Yes");
  await Promise.all([settled, got]);
  // serial() runs settle then onReceived one at a time: both edits are complete cards (question + answer),
  // never interleaved partials, and the last edit is the receipt state: settle cannot overwrite "received".
  assert.equal(started.length, 2);
  for (const s of started) {
    assert.match(s, /Deploy\?\n\*\*Your answer:\*\* is shown below/); // the question survives intact in every edit
    assert.match(s, /Your answer:\*\* Yes/); // the answer is present in every edit
  }
  assert.match(started[1], /app received it/);
  const last = edits.at(-1).content;
  assert.match(last, /app received it/);
  await assert.rejects(channel.onReceived(q, "nope", "Yes"), /not found/);
  await assert.rejects(channel.settle(q, "nope", "Yes"), /not found/);
});

test("a question containing U+2063 is not truncated by the answer block", async () => {
  const { channel, edits, room } = fakeDiscord();
  room.reject = true; // plain-card path: show() edits m.content, where bare MARK could cut the question
  const q = { id: "pl3", agent: "app", question: "Deploy?\u2063Is it safe?", options: ["Yes", "No"] };
  const ref = await channel.ask(q);
  await channel.settle(q, ref, "Yes");
  const last = edits.at(-1).content;
  // Both question fragments survive intact, separated by the literal U+2063 (bare U+2063 did not truncate it).
  assert.match(last, /Deploy\?\u2063Is it safe\?/);
  // The answer block separator is the marker + answer heading, not bare U+2063.
  const cut = last.indexOf("\u2063**Your answer:**");
  assert.ok(cut > 0);
  // The full question precedes the block intact.
  assert.ok(last.slice(0, cut).includes("Deploy?\u2063Is it safe?"));
});

test("a click whose answer throws shows the redacted error to the owner, ephemerally", async () => {
  const handlers2 = {},
    answers2 = [];
  const client2 = {
    on: (n, cb) => {
      handlers2[n] = cb;
    },
    once() {},
  };
  let nextId2 = 0;
  const room2 = {
    id: "results",
    isThread: () => false,
    sendTyping: async () => {},
    messages: {
      async fetch() {
        throw Object.assign(new Error("deleted"), { code: 10008 });
      },
    },
    async send(d) {
      nextId2++;
      return { id: String(nextId2), flags: { has: () => false } };
    },
  };
  const core2 = {
    log() {},
    remember() {},
    answer: () => {
      throw new Error("sk-live_51abcdef0123456789");
    },
    origin: () => "app",
    names: () => ["app"],
    deliver: () => {},
  };
  const channel2 = create(
    core2,
    { guild: "g", owners: ["owner"] },
    { client: client2, rooms: { "COMMAND/results": room2, "COMMAND/approvals": room2 }, state: {}, save: () => {} },
  );
  const q = { id: "abc", agent: "app", question: "Approve?", options: ["Yes", "No"] };
  await channel2.ask(q);
  let last;
  const click = {
    guildId: "g",
    user: { id: "owner" },
    isButton: () => true,
    customId: "q:abc:0",
    deferUpdate: () => {},
    followUp: async (x) => {
      last = x;
    },
    reply: async (x) => {
      last = x;
    },
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isStringSelectMenu: () => false,
  };
  await handlers2.interactionCreate(click);
  assert.deepEqual(answers2, []);
  assert.ok(typeof last === "object" && last.content && last.content.includes("That failed: [hidden]."), JSON.stringify(last));
  assert.ok(last.flags & MessageFlags.Ephemeral);
  // the secret is redacted, never echoed verbatim
  assert.ok(!last.content.includes("sk-live"));
});

const withExclusiveLock = async (file, fn, holdMs = 350) => {
  const code = `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { timeout: 1000 });
    db.exec("PRAGMA locking_mode=EXCLUSIVE");
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO log(card,at,who,text) VALUES (7,0,'holder','lock')");
    console.log("locked");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.argv[2]));`;
  const holder = spawn(process.execPath, ["-e", code, file, String(holdMs)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    let buf = "";
    holder.stdout.on("data", (d) => {
      buf += d;
      if (buf.includes("locked")) resolve();
    });
    holder.once("exit", (c) => reject(new Error(`holder exited ${c}`)));
  });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  try {
    return await fn();
  } finally {
    await exited;
  }
};

test("snapshot waits for a transient SQLite lock instead of failing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discord-snapshot-"));
  const file = join(dir, "board.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE card(id INTEGER PRIMARY KEY, title TEXT, project TEXT, col TEXT, prio INTEGER)");
  db.exec("CREATE TABLE log(card INTEGER, at INTEGER, who TEXT, text TEXT)");
  db.prepare("INSERT INTO card VALUES(7,'Fix the thing','app','doing',2)").run();
  db.prepare("INSERT INTO log VALUES(7,0,'app','created')").run();
  db.exec("PRAGMA journal_mode=WAL");
  db.close();
  const old = process.env.ORCH_BOARD;
  process.env.ORCH_BOARD = file;
  try {
    let out;
    let waited = 0;
    await withExclusiveLock(file, () => {
      const started = Date.now();
      out = snapshot();
      waited = Date.now() - started;
    });
    assert.ok(waited >= 250, `snapshot waited for the lock to clear (waited ${waited} ms)`);
    assert.equal(out.cards.length, 1);
    assert.equal(out.cards[0].title, "Fix the thing");
    assert.equal(out.end, 1);
  } finally {
    if (old === undefined) delete process.env.ORCH_BOARD;
    else process.env.ORCH_BOARD = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
