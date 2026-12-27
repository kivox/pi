import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
// Discord: one private channel per orchestrator, created on first start, visible to you and the bot only.
// options: token_file, guild, owners (user ids) or owners_file (JSON with owner_ids), category (default "ORCHESTRA")
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, GatewayIntentBits } from "discord.js";
import { attachment, STATE, writeJson } from "../../lib/home.mjs";
import { asReminder } from "../../lib/reminders.mjs";
import { commands, slash } from "../discord-commands.mjs";
import { mention, pingOnSay, projectNames, reconcile, refresh } from "../discord-layout.mjs";

export function create(core, o) {
  const NAME = o.name ?? "discord";
  const owners = new Set((o.owners ?? JSON.parse(core.secret(o.owners_file)).owner_ids).map(String));
  let channels = Object.create(null),
    rooms = {},
    timer,
    running = false,
    registered = false;
  const file = join(STATE, `discord-${o.guild}.json`);
  const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const save = () => writeJson(file, state);
  const replies = new Map();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });

  // The owner mutes every channel except mentions: a message that needs them must ping them.
  async function send(agent, text, { target, extra = {}, replyTo, files = [], needsOwner = false } = {}) {
    const c = target ?? replies.get(replyTo) ?? channels[agent] ?? rooms["COMMAND/hq"];
    if (!c) throw new Error("discord is not connected");
    const ping = needsOwner ? mention(owners) : undefined;
    if (ping) text = `${ping.prefix} ${text}`;
    const parts = core.chunks(text, 1900);
    let m;
    for (const [i, t] of parts.entries()) {
      m = await c.send({
        content: t,
        ...(ping ? { allowedMentions: ping.allowedMentions } : {}),
        ...(i === 0 && replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
        ...(i === parts.length - 1
          ? { ...extra, ...(files.length ? { files: files.map((path) => ({ attachment: attachment(path), name: basename(path) })) } : {}) }
          : {}),
      });
      core.remember(NAME, m.id, agent);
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
    let text = m.content;
    for (const a of m.attachments.values()) {
      if (a.size > 25e6) {
        text += `\n[attached file ${a.name} is over 25 MB and was not downloaded]`;
        continue;
      }
      const r = await fetch(a.url, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`could not download ${a.name}`);
      const p = core.save(a.name, Buffer.from(await r.arrayBuffer()));
      text += /^audio\//.test(a.contentType ?? "") ? `\n${await core.hear(p)}` : `\n[attached file: ${p}]`;
    }
    text = text.trim();
    if (!text) return;

    if (from?.startsWith("q:")) return m.reply(await core.answer(from.slice(2), { text }, NAME));
    const reminder = asReminder(text);
    if (reminder) return m.reply(await core.command(...reminder));
    const c = /^!(\w+)\s*([\s\S]*)$/.exec(text);
    if (c) return m.reply(`\`\`\`\n${(await core.command(c[1].toLowerCase(), c[2])).slice(0, 1850)}\n\`\`\``);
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
        reply = ` (reply to ${ref.author?.username ?? "?"} at ${new Date(ref.createdTimestamp).toISOString().slice(11, 16)}Z: "${ref.content.replace(/\s+/g, " ").slice(0, 160)}")`;
    }
    let header = `[The owner, on Discord, in ${where ?? "unknown channel"}${thread}${reply}, at ${when}]`;
    if (!reply && text.length < 25) {
      // Only this addressee's questions, capped at five (review finding 8: no cross-project leak).
      const open = core
        .open()
        .filter((q) => !n || q.agent === n)
        .slice(-5)
        .map((q) => `${q.id}: ${String(q.question).replace(/\s+/g, " ").slice(0, 120)}`);
      header += open.length
        ? `\nNo reply target. Open questions:\n${open.join("\n")}\nDo not guess which one it answers; ask with option buttons.`
        : "\nNo reply target and no open questions.";
    }
    await core.deliver(n, "owner", `${header}\n${text}`, { via: NAME, id: m.id });
  }

  client.once("clientReady", () => {
    timer = setInterval(setup, 60000);
    timer.unref();
    void setup();
  });
  client.on("error", (e) => core.log("discord", e.message));
  client.on("messageCreate", (m) =>
    onMessage(m).catch((e) => {
      core.log("discord message", e.message);
      m.reply(`That did not work: ${e.message}`.slice(0, 500)).catch(() => {});
    }),
  );
  client.on("interactionCreate", async (i) => {
    if (i.guildId !== o.guild) return;
    // Acknowledge first: Discord gives 3 s, and this host runs at load 40 (card #183). Any work before
    // this point risks 10062 'Unknown interaction', which silently loses the owner's click.
    const t0 = Date.now();
    if (i.isButton() || i.isStringSelectMenu()) {
      try {
        await i.deferUpdate();
        core.log("discord ack", `${Date.now() - t0}ms`);
      } catch (e) {
        return core.log("discord ack failed", `${Date.now() - t0}ms ${e.code ?? e.message}`);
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
    const m = i.isButton() && owners.has(i.user.id) && /^q:([a-z0-9]+):(\d+)$/.exec(i.customId);
    const menu = i.isStringSelectMenu() && owners.has(i.user.id) && /^q:([a-z0-9]+)$/.exec(i.customId);
    if (!m && !menu) return;
    try {
      const id = m ? m[1] : menu[1];
      const index = m ? Number(m[2]) : Number(i.values[0]);
      await core.answer(id, { index }, NAME);
    } catch (e) {
      core.log("discord button", e.message);
    }
  });

  return {
    name: NAME,
    quiet: o.quiet ?? false,
    async say(agent, text, { replyTo, files, loud, route, mention: pingOwner = false } = {}) {
      const target = rooms[route ?? (loud ? "COMMAND/alerts" : "")];
      if (target && agent) text = `**${agent}** · ${text}`;
      // Only what needs the owner's action or answer pings them (ask/approve, or an explicit mention):
      // round reports, progress and plain says must not. pingOnSay holds the rule; the tests pin it.
      const needsOwner = pingOnSay({ mention: pingOwner, loud, route, replyTo });
      try {
        return await send(agent, text, { target, replyTo, files, needsOwner });
      } catch (e) {
        if (!files?.length) throw e;
        return send(agent, `${text}\n[files not attached here: ${e.message}]`, { target, replyTo, needsOwner });
      }
    },
    async ask(q) {
      const styles = [ButtonStyle.Success, ButtonStyle.Primary, ButtonStyle.Danger];
      const buttons = q.options.map((x, i) =>
        new ButtonBuilder()
          .setCustomId(`q:${q.id}:${i}`)
          .setLabel(x.slice(0, 78))
          .setStyle(q.approve ? styles[i] : ButtonStyle.Secondary),
      );
      // Up to five options are buttons; more becomes a select menu (Discord caps both rows and menus at 25 entries).
      let row;
      if (buttons.length > 5)
        row = new ActionRowBuilder().addComponents(
          new (await import("discord.js")).StringSelectMenuBuilder()
            .setCustomId(`q:${q.id}`)
            .setPlaceholder("Choose an answer")
            .addOptions(q.options.slice(0, 25).map((x, i) => ({ label: x.slice(0, 100), value: String(i) }))),
        );
      else if (buttons.length) row = new ActionRowBuilder().addComponents(buttons);
      return send(
        q.agent,
        `**${q.approve ? "Needs your approval" : "Question"}** · ${q.agent} · ${q.id}\n${q.question}${row ? "" : "\n\nReply to this message to answer."}`,
        { target: rooms["COMMAND/approvals"], extra: row ? { components: [row] } : {}, needsOwner: true },
      );
    },
    async settle(q, ref, said) {
      let m;
      try {
        m = await rooms["COMMAND/approvals"]?.messages.fetch(ref);
      } catch (e) {
        if (e.code !== 10008) throw e;
      }
      if (!m) m = await channels[q.agent]?.messages.fetch(ref);
      await m?.edit({ content: `${m.content}\n\n**Your answer:** ${said}`.slice(0, 1990), components: [] });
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
