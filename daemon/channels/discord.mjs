import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
// Discord: one private channel per orchestrator, created on first start, visible to you and the bot only.
// options: token_file, guild, owners (user ids) or owners_file (JSON with owner_ids), category (default "ORCHESTRA")
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { attachment, STATE, writeJson } from "../../lib/home.mjs";
import { redact } from "../../lib/redact.mjs";
import { asReminder } from "../../lib/reminders.mjs";
import { intake } from "../../lib/secrets.mjs";
import { commands, slash } from "../discord-commands.mjs";
import { card, format, messageText, preview, summary, surfaceToMarkdown, timestamp } from "../discord-format.mjs";
import { mention, pingOnSay, projectNames, reconcile, refresh } from "../discord-layout.mjs";

export function create(core, o, deps = {}) {
  const NAME = o.name ?? "discord";
  const owners = new Set((o.owners ?? JSON.parse(core.secret(o.owners_file)).owner_ids).map(String));
  let channels = Object.create(null),
    rooms = deps.rooms ?? {},
    timer,
    running = false,
    registered = false;
  const file = join(STATE, `discord-${o.guild}.json`);
  const state = deps.state ?? (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  const save = deps.save ?? (() => writeJson(file, state));
  const replies = new Map();

  const client =
    deps.client ??
    new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      allowedMentions: { parse: [] },
    });

  // Cards of answered questions: render "answered" or "received" from the current state.
  const MARK = "\u2063"; // invisible; separates the question from our answer block
  const gotReceipt = new Set();
  const chains = new Map();
  function serial(id, run) {
    const p = (chains.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    chains.set(id, p);
    p.then(
      () => chains.get(id) === p && chains.delete(id),
      () => chains.get(id) === p && chains.delete(id),
    );
    return p;
  }
  async function cardOf(q, ref) {
    let m;
    try {
      m = await rooms["COMMAND/approvals"]?.messages.fetch(ref);
    } catch (e) {
      if (e.code !== 10008) throw e;
    }
    if (!m) m = await channels[q.agent]?.messages.fetch(ref).catch((e) => core.log("discord card fetch", e.code ?? e.name));
    // A card that cannot be found is an error: the caller must not count it as shown.
    if (!m) throw new Error(`card for ${q.id} not found`);
    return m;
  }
  async function show(q, ref, said) {
    const m = await cardOf(q, ref);
    const got = gotReceipt.has(q.id) || Boolean(core.question?.(q.id)?.received);
    const answer = `**Your answer:** ${preview(redact(said), 1500)}`;
    if (m.flags?.has(MessageFlags.IsComponentsV2)) {
      const question = preview(format(redact(q.question), Date.now()), 2100);
      // Edits cannot add SuppressNotifications to a message originally sent with a ping.
      const update = card({
        agent: q.agent,
        status: got ? "received" : "answered",
        body: `${question}\n\n${answer}`,
        footer: got ? `${q.agent} received it \u00b7 ${q.id}` : `Answered, sent to ${q.agent} \u00b7 ${q.id}`,
      });
      await m.edit({ components: update.components, allowedMentions: { parse: [] } });
      return;
    }
    // Plain card: keep the question, replace only our own marked block.
    // Our block is always appended last and begins with MARK + "Your answer:". On the first
    // edit there is no block yet, so cut < 0 and the whole question is kept. Matching the full
    // block start (not bare MARK) means a U+2063 that happens to live inside the question is
    // never mistaken for our block and does not truncate the question (codex4).
    const text = redact(m.content);
    const cut = text.lastIndexOf(`${MARK}**Your answer:**`);
    const base = cut < 0 ? text : text.slice(0, cut);
    const block = `${MARK}${answer}${got ? `\n**${redact(q.agent)} received it**` : ""}`;
    await m.edit({ content: `${preview(base, 1996 - block.length)}\n\n${block}`, components: [], allowedMentions: { parse: [] } });
  }

  // The owner mutes every channel except mentions: a message that needs them must ping them.
  const silent = MessageFlags.SuppressNotifications;
  const reportFile = (text) => ({ attachment: Buffer.from(text), name: "report.txt" });
  async function send(
    agent,
    text,
    { target, rows = [], replyTo, files = [], surface = [], needsOwner = false, status = needsOwner ? "needs you" : "done", footer = "Orchestra", result } = {},
  ) {
    const c = target ?? replies.get(replyTo) ?? channels[agent] ?? rooms["COMMAND/hq"];
    if (!c) throw new Error("discord is not connected");
    const ping = needsOwner ? mention(owners) : undefined;
    const attachments = files.map((path) => ({ attachment: attachment(path), name: basename(path) }));
    const common = {
      allowedMentions: ping?.allowedMentions ?? { parse: [] },
      files: attachments,
      ...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
    };
    text = redact(text);
    const previous = result && state.results?.[agent];
    const raw = text || status;
    const rendered = surface.length ? surfaceToMarkdown(surface) : "";
    let body = rendered ? rendered : raw;
    let payload;
    try {
      body = surface.length ? body : (format(raw, Date.now()) || status);
      if (result) body = summary(body);
      const options = { agent: agent || "Reminder", status, body, footer, rows, files: attachments, ping: ping?.prefix };
      payload = card(options);
      if (!result && !messageText(payload).includes(body)) {
        attachments.push(reportFile(raw));
        payload = card(options);
      }
    } catch (e) {
      payload = undefined;
      core.log("discord build", e.name);
    }
    const plain = () => {
      const content = [ping?.prefix, `**${agent || "Reminder"} · ${status}**`, body, footer].filter(Boolean).join("\n");
      return {
        content: preview(content, 2000),
        components: rows,
        flags: ping ? 0 : silent,
        files: content.length > 2000 && !result && attachments.length === files.length ? [...attachments, reportFile(raw)] : attachments,
      };
    };
    let m;
    if (previous) {
      let current;
      try {
        current = await c.messages.fetch({ message: previous.id, force: true });
        // Discord does not allow removing the V2 flag. Keep plain fallback messages editable.
        const update = current.flags.has(MessageFlags.IsComponentsV2) ? payload : plain();
        if (update && messageText(current) === messageText(update)) {
          if (previous.text !== raw) {
            previous.text = raw;
            save();
          }
          core.remember(NAME, current.id, agent);
          return current.id;
        }
        // An edit may only carry the V2 flag; "silent" is refused there, and edits never notify anyway.
        if (update) m = await current.edit({ ...common, ...update, flags: update.flags & MessageFlags.IsComponentsV2 });
      } catch (e) {
        if (e.code !== 10008) {
          if (!current || e.status === 429 || e.status >= 500) throw e;
          core.log("discord edit", e.code ?? e.name);
          payload = null;
        }
      }
    }
    if (!m && payload) {
      try {
        m = await c.send({ ...common, ...payload });
      } catch (e) {
        core.log("discord card", e.code ?? e.name);
      }
    }
    if (!m) m = await c.send({ ...common, ...plain() });
    core.remember(NAME, m.id, agent);
    if (result) {
      (state.results ??= {})[agent] = { id: m.id, text: raw };
      save();
      if (result.failed || result.finished) {
        const event = await c.send({ content: `**${agent} · ${status}**\n${preview(body, 300)}`, flags: silent });
        core.remember(NAME, event.id, agent);
      }
    }
    return m.id;
  }
  async function setup() {
    if (running) return;
    running = true;
    try {
      const g = await client.guilds.fetch(o.guild);
      const layout = await reconcile(g, owners, o.category ?? "ORCHESTRA", projectNames(), state, save);
      channels = layout.projects;
      rooms = layout.rooms;
      if (!registered) {
        try {
          for (const cmd of commands()) await g.commands.create(cmd);
          registered = true;
        } catch (e) {
          core.log("discord commands", e.code ?? e.name);
        }
      }
      await refresh(core, layout, g, state, save);
    } catch (e) {
      core.log("discord refresh", e.code ?? e.name);
    } finally {
      running = false;
    }
  }
  async function onMessage(m) {
    if (m.guildId !== o.guild || m.author.bot || !owners.has(m.author.id)) return;
    const parent = m.channel.isThread() ? m.channel.parentId : m.channelId;
    const from = core.origin(NAME, m.reference?.messageId);
    const shared = Object.values(rooms).some((c) => c.id === parent);
    const n =
      Object.keys(channels).find((k) => channels[k].id === parent) ?? (shared ? (channels[from] ? from : channels.hq ? "hq" : core.names()[0]) : undefined);
    if (!n && !from?.startsWith("q:")) return;
    const secrets = intake(NAME);
    let text = secrets.clean(m.content);
    try {
      for (const a of m.attachments.values()) {
        const name = secrets.clean(a.name);
        if (a.size > 25e6) {
          text += `\n[attached file ${name} is over 25 MB and was not downloaded]`;
          continue;
        }
        const r = await fetch(a.url, { signal: AbortSignal.timeout(60_000) });
        if (!r.ok) throw new Error(`could not download ${name}`);
        const p = core.save(name, secrets.file(Buffer.from(await r.arrayBuffer())));
        text += /^audio\//.test(a.contentType ?? "") ? `\n${secrets.clean(await core.hear(p))}` : `\n[attached file: ${p}]`;
      }
    } finally {
      await secrets.finish(
        () => m.delete(),
        (content) => m.channel.send({ content, flags: silent, allowedMentions: { parse: [] } }),
      );
    }
    const respond = (content) =>
      secrets.notice() ? m.channel.send({ content, flags: silent, allowedMentions: { parse: [] } }) : m.reply({ content, flags: silent });
    text = text.trim();
    if (!text) return;

    if (from?.startsWith("q:")) return respond(preview(redact(await core.answer(from.slice(2), { text }, NAME)), 2000));
    const reminder = asReminder(text);
    if (reminder) return respond(redact(await core.command(...reminder)));

    const c = /^!(\w+)\s*([\s\S]*)$/.exec(text);
    if (c) return respond(`\`\`\`\n${redact(await core.command(c[1].toLowerCase(), c[2])).slice(0, 1850)}\n\`\`\``);
    m.channel.sendTyping().catch(() => {});
    replies.set(m.id, m.channel);
    if (replies.size > 500) replies.delete(replies.keys().next().value);
    // The owner needs the orchestrator to know WHERE it was addressed and to WHAT, or a bare "no" is a guess (card #179).
    const where = Object.entries(rooms)
      .concat(Object.entries(channels).map(([k, v]) => [`PROJECTS/${k}`, v]))
      .find(([, ch]) => ch?.id === parent)?.[0];
    const thread = m.channel.isThread() ? ` thread "${m.channel.name}"` : "";
    const when = new Date(m.createdTimestamp).toISOString().slice(0, 16).replace("T", " ") + "Z";
    let reply = "";
    if (m.reference?.messageId) {
      const ref = await m.channel.messages.fetch(m.reference.messageId).catch(() => null);
      if (ref)
        reply = ` (reply to ${ref.author?.username ?? "?"} at ${new Date(ref.createdTimestamp).toISOString().slice(11, 16)}Z: "${redact(messageText(ref)).replace(/\s+/g, " ").slice(0, 160)}")`;
    }
    let header = `[The owner, on Discord, in ${where ?? "unknown channel"}${thread}${reply}, at ${when}]`;
    if (!reply && text.length < 25) {
      // Only this addressee's questions, capped at five (review finding 8: no cross-project leak).
      const open = core
        .open()
        .filter((q) => !n || q.agent === n)
        .slice(-5)
        .map((q) => `${q.id}: ${redact(q.question).replace(/\s+/g, " ").slice(0, 120)}`);
      header += open.length
        ? `\nNo reply target. Open questions:\n${open.join("\n")}\nDo not guess which one it answers; ask with option buttons.`
        : "\nNo reply target and no open questions.";
    }
    await core.deliver(n, "owner", `${redact(header)}\n${text}`, { via: NAME, id: m.id });
  }

  client.once("clientReady", () => {
    timer = setInterval(setup, 60000);
    timer.unref();
    void setup();
  });
  client.on("error", (e) => core.log("discord", redact(e.message)));
  client.on("messageCreate", (m) =>
    onMessage(m).catch(() => {
      core.log("discord message failed");
      m.channel
        .send({ content: "That did not work. Check the message and delete any secrets.", flags: silent, allowedMentions: { parse: [] } })
        .catch(() => {});
    }),
  );
  client.on("interactionCreate", async (i) => {
    if (i.guildId !== o.guild) return;
    if (!owners.has(i.user.id)) {
      // A non-owner click is ignored, but not silently: tell them privately (card #336).
      try {
        await i.reply?.({ content: "Owner only.", ephemeral: true, allowedMentions: { parse: [] } });
      } catch (e) {
        core.log("discord non-owner", e.code ?? e.name);
      }
      return;
    }
    try {
      if (i.isButton() && i.customId === "report") {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const report = Object.values(state.results ?? {}).find((r) => r.id === i.message.id);
        const text = redact(report?.text ?? "This report is no longer available.");
        return await i.editReply(text.length <= 2000 ? { content: text } : { files: [reportFile(text)] });
      }
      const words = /^words:([a-z0-9]+)$/.exec(i.customId);
      if (words && i.isButton()) {
        const input = new TextInputBuilder().setCustomId("answer").setLabel("Your answer").setStyle(TextInputStyle.Paragraph);
        return await i.showModal(
          new ModalBuilder().setCustomId(i.customId).setTitle("Answer in words").addComponents(new ActionRowBuilder().addComponents(input)),
        );
      }
      if (words && i.isModalSubmit()) {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const secrets = intake(NAME);
        const text = secrets.clean(i.fields.getTextInputValue("answer"));
        if (secrets.notice()) await i.editReply(secrets.notice());
        const reply = await core.answer(words[1], { text }, NAME);
        if (secrets.notice()) return;
        return await i.editReply(preview(redact(reply), 2000));
      }
    } catch (e) {
      return core.log("discord interaction", e.code ?? e.name);
    }
    // Acknowledge first: Discord gives 3 s, and this host runs at load 40 (card #183). Any work before
    // this point risks 10062 'Unknown interaction', which silently loses the owner's click.
    const t0 = Date.now();
    if (i.isButton() || i.isStringSelectMenu()) {
      try {
        await i.deferUpdate();
        core.log("discord ack", `${Date.now() - t0}ms`);
      } catch (e) {
        return core.log("discord ack failed", `${Date.now() - t0}ms ${e.code ?? e.name}`);
      }
    }
    if (i.isAutocomplete() || i.isChatInputCommand()) {
      try {
        return await slash(i, core, owners, NAME);
      } catch (e) {
        core.log("discord command", e.code ?? e.name);
        if (i.deferred) await i.editReply("Command failed").catch(() => {});
        return;
      }
    }
    const m = i.isButton() && /^q:([a-z0-9]+):(\d+)$/.exec(i.customId);
    const menu = i.isStringSelectMenu() && /^q:([a-z0-9]+)$/.exec(i.customId);
    if (!m && !menu) return;
    const id = m ? m[1] : menu[1];
    const index = m ? Number(m[2]) : Number(i.values[0]);
    let said;
    try {
      said = await core.answer(id, { index }, NAME);
    } catch (e) {
      const msg = redact(e.message);
      core.log("discord button", msg);
      said = `That failed: ${msg}. Use /approve or reply in words.`;
    }
    // The owner must see the recorded answer right away, even when delivery to a busy
    // orchestrator waits behind its queue (card #336).
    await i
      .followUp({ content: preview(redact(said), 2000), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
      .catch((e) => core.log("discord click reply", e.code ?? e.name));
  });

  return {
    name: NAME,
    quiet: o.quiet ?? false,
    async say(agent, text, { replyTo, files, surface, loud, route, result, mention: pingOwner = false } = {}) {
      const target = rooms[route ?? (loud ? "COMMAND/alerts" : "")];
      if (result) {
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("report").setLabel("Full report").setStyle(ButtonStyle.Secondary));
        return send(agent, result.text, {
          target: rooms["COMMAND/results"],
          result,
          rows: [row],
          status: result.failed ? "failed" : result.finished || result.idle ? "done" : "working",
          footer: `Next round ${timestamp(result.next)}`,
        });
      }
      // Only what needs the owner's action or answer pings them (ask/approve, or an explicit mention):
      // round reports, progress and plain says must not. pingOnSay holds the rule; the tests pin it.
      const needsOwner = pingOnSay({ mention: pingOwner, loud, route, replyTo });
      try {
        return await send(agent, text, { target, replyTo, files, surface, needsOwner });
      } catch (e) {
        if (!files?.length) throw e;
        return send(agent, `${text}\n[files not attached here: ${redact(e.message)}]`, { target, replyTo, surface, needsOwner });
      }
    },
    async ask(q) {
      const styles = [ButtonStyle.Success, ButtonStyle.Primary, ButtonStyle.Danger];
      const buttons = q.options.map((x, i) =>
        new ButtonBuilder()
          .setCustomId(`q:${q.id}:${i}`)
          .setLabel(redact(x).slice(0, 78))
          .setStyle(q.approve ? styles[i] : ButtonStyle.Secondary),
      );
      // Up to five options are buttons; more becomes a select menu (Discord caps both rows and menus at 25 entries).
      let row;
      if (buttons.length > 5)
        row = new ActionRowBuilder().addComponents(
          new (await import("discord.js")).StringSelectMenuBuilder()
            .setCustomId(`q:${q.id}`)
            .setPlaceholder("Choose an answer")
            .addOptions(q.options.slice(0, 25).map((x, i) => ({ label: redact(x).slice(0, 100), value: String(i) }))),
        );
      else if (buttons.length) row = new ActionRowBuilder().addComponents(buttons);
      const words = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`words:${q.id}`).setLabel("Answer in words").setStyle(ButtonStyle.Secondary),
      );
      return send(q.agent, q.question, {
        target: rooms["COMMAND/approvals"],
        rows: row ? [row, words] : [words],
        needsOwner: true,
        footer: `${q.approve ? "Approval" : "Question"} · ${q.id}`,
      });
    },
    // One renderer for both states, run one at a time per question, so whichever edit lands last
    // shows the latest state (a late settle can never overwrite "received").
    settle: (q, ref, said) => serial(q.id, () => show(q, ref, said)),
    async onReceived(q, ref, said) {
      gotReceipt.add(q.id);
      await serial(q.id, () => show(q, ref, said));
    },
    async start() {
      for (let wait = 5; ; wait = Math.min(300, wait * 2)) {
        try {
          await client.login(core.secret(o.token_file));
          return;
        } catch (e) {
          core.log("discord login", e.code ?? e.name);
          await new Promise((r) => setTimeout(r, wait * 1000));
        }
      }
    },
    stop: () => {
      clearInterval(timer);
      return client.destroy();
    },
  };
}
