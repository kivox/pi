import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, Collection } from "discord.js";
import { commands, slash } from "../daemon/discord-commands.mjs";
import { mention, pingOnSay, publish, reconcile, renderBoard, syncCards } from "../daemon/discord-layout.mjs";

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
  assert.deepEqual(sent, ["app · taken", "app · tested", "app · doing -> done"]);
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
  for (const m of sent) assert.ok(!m.includes("sk-abcdefghijklmnopqrstuv"), m);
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
    messages: { edit: (id) => calls.push(id) },
  };
  await publish(hq, state, save, result);
  await publish(hq, { ...state }, save, result);
  assert.deepEqual(calls, ["send", "42"]);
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
