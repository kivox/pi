import { basename } from "node:path";
// Discord: one private channel per orchestrator, created on first start, visible to you and the bot only.
// options: token_file, guild, owners (user ids) or owners_file (JSON with owner_ids), category (default "ORCHESTRA")
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, GatewayIntentBits, PermissionFlagsBits } from "discord.js";
import { attachment } from "../../lib/home.mjs";

export function create(core, o) {
  const NAME = o.name ?? "discord";
  const owners = new Set((o.owners ?? JSON.parse(core.secret(o.owners_file)).owner_ids).map(String));
  const channels = {};
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });

  async function send(agent, text, { extra = {}, replyTo, files = [] } = {}) {
    const c = channels[agent] ?? channels[core.names()[0]];
    if (!c) throw new Error("discord is not connected");
    const parts = core.chunks(text, 1900);
    let m;
    for (const [i, t] of parts.entries()) {
      m = await c.send({
        content: t,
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
    const g = await client.guilds.fetch(o.guild);
    const all = await g.channels.fetch();
    const allow = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
    const hidden = [
      { id: g.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
      { id: client.user.id, type: 1, allow },
      ...[...owners].map((id) => ({ id, type: 1, allow })),
    ];
    const title = o.category ?? "ORCHESTRA";
    const cat =
      all.find((c) => c?.type === ChannelType.GuildCategory && c.name === title) ??
      (await g.channels.create({ name: title, type: ChannelType.GuildCategory, permissionOverwrites: hidden }));
    for (const n of core.names())
      channels[n] =
        all.find((c) => c?.parentId === cat.id && c.name === n) ??
        (await g.channels.create({ name: n, type: ChannelType.GuildText, parent: cat.id, topic: `Talk to the ${n} orchestrator. !help for commands.` }));
    core.log(`discord: ${Object.keys(channels).length} channels`);
  }
  async function onMessage(m) {
    const n = Object.keys(channels).find((k) => channels[k].id === m.channelId);
    if (!n || m.author.bot || !owners.has(m.author.id)) return;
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
    const from = core.origin(NAME, m.reference?.messageId);
    if (from?.startsWith("q:")) return m.reply(await core.answer(from.slice(2), { text }, NAME));
    const c = /^!(\w+)\s*([\s\S]*)$/.exec(text);
    if (c) return send(n, `\`\`\`\n${(await core.command(c[1].toLowerCase(), c[2])).slice(0, 1850)}\n\`\`\``);
    m.channel.sendTyping().catch(() => {});
    await core.deliver(n, "owner", `[The owner, on Discord]\n${text}`, { via: NAME, id: m.id });
  }

  client.once("clientReady", () => setup().catch((e) => core.log("discord setup", e.message)));
  client.on("error", (e) => core.log("discord", e.message));
  client.on("messageCreate", (m) =>
    onMessage(m).catch((e) => {
      core.log("discord message", e.message);
      m.reply(`That did not work: ${e.message}`.slice(0, 500)).catch(() => {});
    }),
  );
  client.on("interactionCreate", async (i) => {
    const m = i.isButton() && owners.has(i.user.id) && /^q:([a-z0-9]+):(\d+)$/.exec(i.customId);
    if (!m) return;
    try {
      await i.deferUpdate();
      await core.answer(m[1], { index: Number(m[2]) }, NAME);
    } catch (e) {
      core.log("discord button", e.message);
    }
  });

  return {
    name: NAME,
    quiet: o.quiet ?? false,
    say: (agent, text, { replyTo, files } = {}) =>
      // Discord refuses bigger uploads from bots; the text still arrives and names what was left out
      send(agent, text, { replyTo, files }).catch((e) =>
        files?.length ? send(agent, `${text}\n[files not attached here: ${e.message}]`, { replyTo }) : Promise.reject(e),
      ),
    async ask(q) {
      const styles = [ButtonStyle.Success, ButtonStyle.Primary, ButtonStyle.Danger];
      const buttons = q.options.map((x, i) =>
        new ButtonBuilder()
          .setCustomId(`q:${q.id}:${i}`)
          .setLabel(x.slice(0, 78))
          .setStyle(q.approve ? styles[i] : ButtonStyle.Secondary),
      );
      return send(
        q.agent,
        `**${q.approve ? "Needs your approval" : "Question"}**\n${q.question}${buttons.length ? "" : "\n\nReply to this message to answer."}`,
        { extra: buttons.length ? { components: [new ActionRowBuilder().addComponents(buttons)] } : {} },
      );
    },
    async settle(q, ref, said) {
      const m = await (channels[q.agent] ?? channels[core.names()[0]])?.messages.fetch(ref);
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
    stop: () => client.destroy(),
  };
}
