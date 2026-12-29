import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, Collection, MessageFlags } from "discord.js";
import { create } from "../daemon/channels/discord.mjs";
import { commands, slash, menuNames } from "../daemon/discord-commands.mjs";
import { card, format, messageText, preview, summary } from "../daemon/discord-format.mjs";
import { mention, pingOnSay, publish, publishUtilisation, reconcile, renderBoard, renderUtilisation, syncCards } from "../daemon/discord-layout.mjs";

const save = () => {};
test("Discord migrates only scoped channels and archives and restores by ID", async () => {
  const all = new Collection();
  const g = {
    id: "guild",
    client: { user: { id: "bot" } },
    // reconcile() resolves/creates the read-only Orchestra Viewer role; real guilds expose roles.
    roles: { cache: new Collection(), create: async () => ({ id: "role-viewer" }) },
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
        options: { getString: (k) => ({ name: "app", id: commandName === "forget" ? "3" : "ab", question: "Ready?", time: "in 2h", text: "Call Sam" })[k] },
      },
      core,
      new Set(["owner"]),
      "discord",
    );
  await run("approve", "visitor");
  assert.equal(calls.length, 0);
  for (const c of commands()) if (!menuNames().includes(c.name)) await run(c.name);
  assert.deepEqual(calls, [
    ["status", "app"],
    ["board", "app"],
    ["seats", "app"],
    ["app", "owner", "[The owner, on Discord]\nReady?", { via: "discord", id: "interaction" }],
    ["pause", "app"],
    ["ab", { index: 0 }, "discord"],
    ["remind", "in 2h Call Sam"],
    ["reminders", "app"],
    ["forget", "3"],
    ["resume", "app"],
  ]);
});

test("Discord right-click message actions run remind and card add", async () => {
  const calls = [];
  const core = {
    command: (...args) => {
      calls.push(args);
      return "ok";
    },
  };
  const run = (commandName, content, author = "sam") =>
    slash(
      {
        id: "interaction",
        commandName,
        user: { id: "owner" },
        isAutocomplete: () => false,
        isContextMenuCommand: () => true,
        targetMessage: { author: { username: author }, content },
        deferReply: save,
        editReply: save,
      },
      core,
      new Set(["owner"]),
      "discord",
    );
  await run("Remind me about this", "Buy milk");
  await run("Make a card", "Ship the release", "alice");
  assert.deepEqual(calls, [
    ["remind", "now Buy milk"],
    ["add", "alice: Ship the release"],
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
test("Discord utilisation renders live/wait seats, providers and idle quota", () => {
  const availability = {
    generated_at: Math.round(Date.now() / 1000) - 30,
    seats: {
      codex1: { state: "live", windows: [{ name: "5h", used_pct: 15, resets_at: 1 }, { name: "weekly", used_pct: 12, resets_at: 2 }], checked_at: 0, ok: true },
      claude4: { state: "live", windows: [{ name: "5h", used_pct: 0, resets_at: 3 }], checked_at: 0, ok: true },
      agy3: { state: "wait", windows: [], checked_at: 0 },
    },
    providers: { acumen: { working: 1, failing: 0 }, qwencloud: { working: 0, failing: 11 } },
  };
  const out = renderUtilisation("live codex1 5h 85% left, resets 16:10Z | weekly 88% left\nwait agy3 weekly used up\nlive claude4 5h 100% left, resets ?", availability);
  assert.ok(out.includes("**Utilisation**"), out);
  assert.ok(out.includes("avail refreshed 30s ago"), out);
  assert.ok(out.includes("**Live** 2:"), out);
  assert.ok(out.includes("codex1 5h 85% left"), out);
  assert.ok(out.includes("claude4 5h 100% left"), out);
  assert.ok(out.includes("**Wait** 1:"), out);
  assert.ok(out.includes("agy3 weekly used up"), out);
  assert.ok(out.includes("**Providers** 1 working, 11 failing · worst: qwencloud"), out);
  assert.ok(out.includes("**Idle quota**: claude4"), out);
});
test("Discord utilisation publishes once, skips unchanged, edits on change", async () => {
  const sent = [], edits = [];
  const hq = {
    send: (d) => { sent.push(d.content); return { id: String(sent.length), async pin() {} }; },
    messages: { edit: (id, d) => { edits.push([id, d.content]); return {}; }, fetch: () => {} },
  };
  const state = {};
  await publishUtilisation(hq, state, save, "first");
  await publishUtilisation(hq, state, save, "first"); // unchanged -> no send/edit
  await publishUtilisation(hq, state, save, "second"); // changed -> edit
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(edits.length, 1, JSON.stringify(edits));
  assert.equal(state.utilisation, "1");
  assert.equal(state.utilisationContent, "second");
});
test("Discord utilisation resends when its pinned message is deleted", async () => {
  const sent = [];
  const hq = {
    send: (d) => { sent.push(d.content); return { id: String(sent.length), async pin() {} }; },
    messages: { edit: () => { assert.fail("no edit expected"); }, fetch: () => { throw Object.assign(new Error("deleted"), { code: 10008 }); } },
  };
  const state = { utilisation: "99", utilisationContent: "unchanged" };
  await publishUtilisation(hq, state, save, "unchanged"); // content same, message gone -> resend
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(state.utilisationContent, "unchanged");
  assert.notEqual(state.utilisation, "99");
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
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isContextMenuCommand: () => false,
    isStringSelectMenu: () => false,
  };
  await handlers.interactionCreate(click);
  assert.equal(answers.length, 0);
  click.user.id = "owner";
  await handlers.interactionCreate(click);
  assert.deepEqual(answers[0], ["abc", { index: 1 }, "discord"]);
  click.customId = "words:abc";
  await handlers.interactionCreate(click);
  assert.equal(events[1].custom_id, click.customId);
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
