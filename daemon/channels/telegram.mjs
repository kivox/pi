// Telegram: one private chat with your own bot. Text, photos, files, voice notes, buttons.
// options: token_file, chat_file, owners_file (user ids, comma separated), quiet (default true: only replies, questions and loud messages)

import { basename } from "node:path";
import { attachment } from "../../lib/home.mjs";
import { redact } from "../../lib/redact.mjs";
import { asReminder } from "../../lib/reminders.mjs";
import { intake } from "../../lib/secrets.mjs";
import { longmsg, longFile } from "../../lib/longmsg.mjs";

export function create(core, o) {
  const token = core.secret(o.token_file);
  const chatId = core.secret(o.chat_file);
  const owners = new Set(
    core
      .secret(o.owners_file)
      .split(/[,\s]+/)
      .filter(Boolean),
  );
  const NAME = o.name ?? "telegram";

  const failure = (method, j) =>
    Object.assign(new Error(`${method}: ${j.description}`), {
      permanent: j.error_code >= 400 && j.error_code < 500 && ![408, 429].includes(j.error_code),
    });
  async function call(method, body = {}, ms = 30_000) {
    for (let i = 0; ; i++) {
      let j;
      try {
        const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(ms),
        });
        j = await r.json();
      } catch (e) {
        j = { ok: false, description: `network: ${e.name}` }; // never e.message: it can hold the address with the token
      }
      if (j.ok) return j.result;
      const error = failure(method, j);
      if (i >= 3 || error.permanent) throw error;
      await new Promise((r) => setTimeout(r, Math.min(30, j.parameters?.retry_after ?? 2 ** i) * 1000));
    }
  }
  async function send(agent, text, extra = {}, progress = {}) {
    const parts = core.chunks(redact(`${agent ? `[${agent}] ` : ""}${text}`), 4000);
    let m;
    for (const [i, t] of parts.entries()) {
      if (i < progress.parts) continue;
      m = await call("sendMessage", { chat_id: chatId, text: t, link_preview_options: { is_disabled: true }, ...(i === parts.length - 1 ? extra : {}) });
      progress.parts = i + 1;
      if (agent) core.remember(NAME, m.message_id, agent);
    }
    return m?.message_id;
  }
  async function upload(agent, path, caption) {
    const video = /\.(mp4|mov|webm)$/i.test(path);
    const form = new FormData();
    form.set("chat_id", chatId);
    if (caption) form.set("caption", caption);
    if (video) form.set("supports_streaming", "true");
    form.set(video ? "video" : "document", new Blob([attachment(path)]), basename(path));
    const r = await fetch(`https://api.telegram.org/bot${token}/${video ? "sendVideo" : "sendDocument"}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(180_000),
    }).catch((e) => ({ json: () => ({ ok: false, description: `network: ${e.name}` }) }));
    const j = await r.json();
    if (!j.ok) throw failure("upload", j);
    core.remember(NAME, j.result.message_id, agent);
  }
  async function download(id, name, secrets) {
    const f = await call("getFile", { file_id: id });
    const r = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!r?.ok) throw new Error("download failed");
    return core.save(secrets.clean(name || basename(f.file_path)), secrets.file(Buffer.from(await r.arrayBuffer())));
  }

  async function onMessage(m) {
    if (m.chat.type !== "private" || !owners.has(String(m.from?.id))) return core.log("telegram: ignored a message from someone else");
    const secrets = intake(NAME);
    let text = secrets.clean(m.text ?? m.caption);
    let heard;
    try {
      if (m.voice) {
        heard = secrets.clean(await core.hear(await download(m.voice.file_id, "voice.ogg", secrets)));
        text += `\n${heard}`;
      }
      const file = m.document ?? m.photo?.at(-1) ?? m.video ?? m.audio;
      if (file) text += `\n[attached file: ${await download(file.file_id, m.document?.file_name, secrets)}]`;
    } finally {
      await secrets.finish(
        () => call("deleteMessage", { chat_id: m.chat.id, message_id: m.message_id }),
        (line) => send("", line, { disable_notification: true }),
      );
    }
    if (heard && !secrets.notice()) await send("", `Heard: ${heard}`);
    text = text.trim();
    if (!text) return send("", "I can read text, photos, files and voice notes.");
    const from = core.origin(NAME, m.reply_to_message?.message_id);
    if (from?.startsWith("q:")) return send("", await core.answer(from.slice(2), { text }, NAME));
    const reminder = asReminder(text);
    if (reminder) return send("", await core.command(...reminder));
    let to = from || core.chat.target;
    const c = /^[/@]([a-z0-9_]+)(?:@\w+)?[:,]?\s*([\s\S]*)$/i.exec(text);
    if (c) {
      const word = c[1].toLowerCase();
      if (core.names().includes(word)) {
        if (!c[2].trim()) return send("", await core.command("use", word));
        to = word;
        text = c[2].trim();
      } else if (text[0] === "/") return send("", await core.command(word, c[2]));
    }
    await call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    // The owner needs the orchestrator to know WHERE it was addressed and to WHAT (card #179).
    const when = new Date((m.date ?? 0) * 1000).toISOString().slice(0, 16).replace("T", " ") + "Z";
    let reply = "";
    if (m.reply_to_message) {
      const r = m.reply_to_message;
      const who = r.from?.username ?? r.from?.first_name ?? "?";
      const at = new Date((r.date ?? 0) * 1000).toISOString().slice(11, 16) + "Z";
      reply = ` (reply to ${who} at ${at}: "${redact(r.text ?? r.caption)
        .replace(/\s+/g, " ")
        .slice(0, 160)}")`;
    }
    let header = `[The owner, on Telegram, talking to ${to}${reply}, at ${when}]`;
    if (!reply && text.length < 25) {
      // Only this addressee's questions, capped at five (review finding 8: no cross-project leak).
      const open = core
        .open()
        .filter((q) => !to || q.agent === to)
        .slice(-5)
        .map((q) => `${q.id}: ${redact(q.question).replace(/\s+/g, " ").slice(0, 120)}`);
      header += open.length
        ? `\nNo reply target. Open questions:\n${open.join("\n")}\nDo not guess which one it answers; ask with option buttons.`
        : "\nNo reply target and no open questions.";
    }
    await core.deliver(to, "owner", `${redact(header)}\n${text}`, { via: NAME, id: m.message_id });
  }
  async function onButton(q) {
    if (!owners.has(String(q.from.id))) return;
    const m = /^q:([a-z0-9]+):(\d+)$/.exec(q.data ?? "");
    const said = m ? await core.answer(m[1], { index: Number(m[2]) }, NAME) : "Unknown button";
    await call("answerCallbackQuery", { callback_query_id: q.id, text: redact(said).slice(0, 190) });
  }

  return {
    onMessage,
    name: NAME,
    quiet: o.quiet ?? true,
    async say(agent, text, { replyTo, files = [], progress = {} } = {}) {
      // Split long messages: redact first, send a safely cut head, attach the full text
      // as an .md document so nothing is lost (card #247, traps 1-3).
      const split = longmsg(text, 4000);
      let msg = text;
      let extra = files;
      if (typeof split === "object") {
        msg = split.head;
        extra = files ? [...files, longFile(split.full)] : [longFile(split.full)];
      }
      // a short text travels as the first file's caption, so it can be copied together with the clip
      const caption = extra.length && msg.length <= 1024 ? msg : "";
      const sent = (progress[NAME] ??= {});
      if (!caption) await send(agent, msg, replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}, sent);
      for (const [i, p] of extra.entries()) {
        if (i < sent.files) continue;
        await upload(agent, p, i === 0 ? redact(caption) : "");
        sent.files = i + 1;
      }
    },
    ask: (q) =>
      send(
        "",
        `[${q.agent}] ${q.approve ? "needs your approval" : "asks"}:\n${q.question}${q.options.length ? "" : "\n\nReply to this message to answer."}`,
        q.options.length
          ? { reply_markup: { inline_keyboard: q.options.map((x, i) => [{ text: redact(x).slice(0, 60), callback_data: `q:${q.id}:${i}` }]) } }
          : {},
      ),
    settle: (q, ref, said) =>
      call("editMessageText", {
        chat_id: chatId,
        message_id: ref,
        text: `${`[${q.agent}] ${redact(q.question)}`.slice(0, 3800)}\n\nYour answer: ${redact(said)}`,
      }),
    async start() {
      const menu = [...core.commands(), { name: "help", about: "How this works" }, ...core.names().map((n) => ({ name: n, about: `Message ${n}` }))];
      await call("setMyCommands", {
        scope: { type: "chat", chat_id: Number(chatId) },
        commands: menu
          .filter((c) => /^[a-z0-9_]{1,32}$/.test(c.name))
          .slice(0, 100)
          .map((c) => ({ command: c.name, description: c.about.slice(0, 250) })),
      }).catch((e) => core.log(e.message));
      for (;;) {
        let updates;
        try {
          updates = await call("getUpdates", { offset: core.chat.offset ?? 0, timeout: 50, allowed_updates: ["message", "callback_query"] }, 65_000);
        } catch (e) {
          core.log("telegram", e.message);
          await new Promise((r) => setTimeout(r, 10_000));
          continue;
        }
        for (const u of updates) {
          core.chat.offset = u.update_id + 1;
          core.saveChat();
          try {
            if (u.callback_query) await onButton(u.callback_query);
            else if (u.message) await onMessage(u.message);
          } catch {
            core.log("telegram message failed");
            await send("", "That did not work. Check the message and delete any secrets.").catch(() => {});
          }
        }
      }
    },
  };
}
