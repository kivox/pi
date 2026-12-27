import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create as discord } from "../daemon/channels/discord.mjs";
import { create as telegram } from "../daemon/channels/telegram.mjs";
import { slash } from "../daemon/discord-commands.mjs";
import { redact } from "../lib/redact.mjs";

const fake = "Demo9_".repeat(6);
const key = `nvapi-${fake}`;
test("credentials are hidden in full and ordinary chat survives", () => {
  for (const prefix of "nvapi- sk-ant- sk- sk_live_ rk_test_ xai- gsk_ AIza ghp_ github_pat_ hf_ cfut_ cfat_ cfk_ 123456789:".split(" "))
    assert.equal(redact(prefix + fake), "[hidden]");
  for (const label of ["token", "key", "secret", "PASSWORD"]) assert.equal(redact(`${label}: ${fake}`), `${label}: [hidden]`);
  assert.equal(redact(`-----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END RSA PRIVATE KEY-----`), "[hidden]");
  for (const text of ["key: press enter", "task-update-the-roadmap-today", "postgres://db/test", "token: authentication", "sk-short"])
    assert.equal(redact(text), text);
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "intake-"));
  const old = process.env.ORCH_SECRETS;
  process.env.ORCH_SECRETS = dir;
  t.after(() => {
    if (old === undefined) delete process.env.ORCH_SECRETS;
    else process.env.ORCH_SECRETS = old;
    rmSync(dir, { recursive: true });
  });
  const seen = [];
  const record = (...args) => seen.push(args.join(" "));
  const core = {
    secret: () => "1",
    names: () => ["hq"],
    origin: () => null,
    chat: { target: "hq" },
    chunks: (s) => [s],
    save: (name, data) => {
      record(name, data);
      return "file";
    },
    hear: async () => key,
    deliver: record,
    answer: (_, a) => record(a.text),
    log: record,
  };
  function check(count) {
    const index = readFileSync(join(dir, "index.jsonl"), "utf8");
    assert.ok(![...seen, index].join("").includes(fake));
    assert.equal(statSync(dir).mode & 511, 0o700);
    const rows = index
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    assert.equal(rows.length, count);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), ["kind", "path", "when", "channel"]);
      assert.equal(readFileSync(row.path, "utf8"), key);
      assert.equal(statSync(row.path).mode & 511, 0o600);
      assert.ok(seen.some((s) => s.includes(`[secret: nvidia stored at ${row.path}]`)));
    }
  }
  return { core, record, check, seen };
}
test("Discord text alone, files, voice, history, failed deletion, slash and modal", async (t) => {
  const { core, record, check, seen } = setup(t);
  const events = {};
  const channel = {
    id: "room",
    isThread: () => false,
    sendTyping: async () => {},
    send: (o) => {
      assert.deepEqual(o.allowedMentions.parse, []);
      record(o.content);
    },
    messages: { fetch: async () => ({ content: key, createdTimestamp: 0 }) },
  };
  discord(
    core,
    { guild: "g", owners: ["1"] },
    {
      client: {
        once() {},
        on: (k, f) => {
          events[k] = f;
        },
      },
      rooms: { hq: channel },
      state: {},
    },
  );
  t.mock.method(globalThis, "fetch", async (url) => new Response(url === "audio" ? "audio" : key));
  const m = {
    guildId: "g",
    author: { id: "1" },
    channel,
    channelId: "room",
    createdTimestamp: 0,
    attachments: [],
    content: key,
    delete: async () => {
      throw new Error(key);
    },
  };
  await events.messageCreate(m);
  assert.match(seen[0], /Please delete/);
  await events.messageCreate({
    ...m,
    content: "read",
    reference: { messageId: "ref" },
    attachments: [
      { name: "file.txt", url: "text" },
      { name: "file.ogg", url: "audio", contentType: "audio/ogg" },
    ],
  });
  assert.match(seen.at(-1), /hidden/);
  const i = { guildId: "g", user: m.author, isButton: () => false, isAutocomplete: () => false, deferReply: async () => {}, editReply: record };
  await slash({ ...i, commandName: "ask", options: { getString: (k) => (k === "name" ? "hq" : key) } }, core, new Set(["1"]), "discord");
  await events.interactionCreate({ ...i, customId: "words:a", isModalSubmit: () => true, fields: { getTextInputValue: () => key } });
  check(5);
});
test("Telegram text, captions, documents, voice and reply quotes", async (t) => {
  const { core, record, check, seen } = setup(t);
  let deleted = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (!opts.body) return new Response(url.endsWith("audio") ? "audio" : key);
    const body = JSON.parse(opts.body);
    if (url.endsWith("deleteMessage")) deleted++;
    if (body.text) {
      assert.equal(body.disable_notification, true);
      record(body.text);
    }
    return Response.json({ ok: true, result: { file_path: JSON.parse(opts.body).file_id } });
  });
  const bot = telegram(core, {});
  const m = { chat: { type: "private", id: 1 }, from: { id: 1 }, message_id: 1 };
  await bot.onMessage({ ...m, text: key });
  await bot.onMessage({ ...m, caption: key, document: { file_id: "file" }, reply_to_message: { text: key } });
  assert.match(seen.at(-1), /hidden/);
  await bot.onMessage({ ...m, voice: { file_id: "audio" } });
  assert.equal(deleted, 3);
  check(4);
});
