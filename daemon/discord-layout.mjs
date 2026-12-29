import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChannelType, MessageFlags, PermissionFlagsBits as P } from "discord.js";
import { HOME, readJson, STATE } from "../lib/home.mjs";
import { redact } from "./core.mjs";

export function projectNames() {
  const { orchestrators } = JSON.parse(readFileSync(join(HOME, "projects.json"), "utf8"));
  if (!orchestrators || typeof orchestrators !== "object" || Array.isArray(orchestrators)) throw new Error("Invalid orchestrators");
  return Object.keys(orchestrators);
}
/** The owner mutes every channel except mentions: a message that needs them pings them, and nothing else pings anyone. */
export function mention(owners) {
  return { prefix: [...owners].map((id) => `<@${id}>`).join(" "), allowedMentions: { parse: [], users: [...owners] } };
}
/** Only what needs the owner's action or answer pings them. Plain says, round reports, loud alerts and
 *  replies do not — the owner said so after being tagged on posts that needed nothing from them. */
export function pingOnSay(o = {}) {
  return o.mention === true;
}
export async function reconcile(g, owners, legacy, names, s, save) {
  const all = await g.channels.fetch();
  const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.SendMessagesInThreads];
  // Resolve or create the viewer role for read-only channel access
  let viewerRole = s.viewer_role_id ? g.roles.cache.get(s.viewer_role_id) : null;
  if (!viewerRole) {
    viewerRole = await g.roles.create({
      name: "Orchestra Viewer",
      permissions: [],
      reason: "Read-only access to orchestra channels",
    });
    s.viewer_role_id = viewerRole.id;
    save();
  }
  const hidden = [
    { id: g.id, type: 0, deny: [P.ViewChannel] },
    {
      id: viewerRole.id,
      type: 0,
      allow: [P.ViewChannel, P.ReadMessageHistory],
      deny: [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads],
    },
    { id: g.client.user.id, type: 1, allow: [...allow, P.CreatePublicThreads, P.ManageThreads] },
    ...[...owners].map((id) => ({ id, type: 1, allow })),
  ];
  const old = all.find((c) => c?.type === ChannelType.GuildCategory && c.name === legacy);
  const ids = (s.ids ??= {});
  async function ensure(key, name, parent, previous) {
    const type = parent ? ChannelType.GuildText : ChannelType.GuildCategory;
    let c = all.get(ids[key]);
    if (!c && parent) c = all.find((x) => x?.type === type && x.name === name && [parent.id, previous?.id].includes(x.parentId) && x.parentId);
    if (!c) c = await g.channels.create({ type, name, ...(parent ? { parent: parent.id } : { permissionOverwrites: hidden }) });
    if (ids[key] !== c.id) {
      ids[key] = c.id;
      save();
    }
    if (parent && c.parentId !== parent.id) await c.setParent(parent.id, { lockPermissions: true });
    return c;
  }
  const rooms = {},
    projects = Object.create(null);
  for (const [group, list] of Object.entries({ COMMAND: ["hq", "approvals", "alerts", "results"], PLATFORM: ["daemon", "alerts", "watch"] })) {
    const cat = await ensure(group, group);
    for (const name of list) {
      const key = `${group}/${name}`;
      rooms[key] = await ensure(key, name, cat, group === "PLATFORM" && !names.includes(name) ? old : null);
    }
  }
  const active = await ensure("PROJECTS", "PROJECTS"),
    archive = await ensure("ARCHIVE", "ARCHIVE");
  for (const n of names) projects[n] = await ensure(`project/${n}`, n, active, old);
  for (const [key, id] of Object.entries(ids)) {
    if (!key.startsWith("project/") || projects[key.slice(8)]) continue;
    const c = all.get(id);
    if (c && c.parentId !== archive.id) await c.setParent(archive.id, { lockPermissions: true });
  }
  // Ensure every reachable text channel and category gives the viewer role read-only access.
  const viewer = { id: viewerRole.id, type: 0, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads] };
  for (const [, ch] of all) {
    if (ch?.type !== ChannelType.GuildText && ch?.type !== ChannelType.GuildCategory) continue;
    try {
      const ov = ch.permissionOverwrites.cache.get(viewerRole.id);
      if (ov) {
        const cur = { allow: ov.allow.bitfield, deny: ov.deny.bitfield };
        const want = { allow: new P(viewer.allow).bitfield, deny: new P(viewer.deny).bitfield };
        if (cur.allow === want.allow && cur.deny === want.deny) continue;
      }
      await ch.permissionOverwrites.edit(viewerRole.id, viewer, "Give Orchestra Viewer role read-only access");
    } catch (e) {
      if (e.code && e.code !== 50013) console.log("discord viewer", ch?.name ?? ch?.id, e.code ?? e.name);
    }
  }
  return { rooms, projects };
}

export function snapshot(cursor) {
  const file = process.env.ORCH_BOARD ?? join(STATE, "board.db");
  if (!existsSync(file)) return { cards: [], events: [], missing: true };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const cards = db.prepare("SELECT id,title,project,col,prio FROM card WHERE col NOT IN ('done','dropped') ORDER BY prio,id").all();
    const end = db.prepare("SELECT coalesce(max(rowid),0) AS id FROM log").get().id;
    const events = db
      .prepare("SELECT l.rowid AS seq,l.text,l.who,c.id,c.title,c.project,c.col FROM log l JOIN card c ON c.id=l.card WHERE l.rowid>? ORDER BY l.rowid")
      .all(cursor ?? end);
    return { cards, events, end };
  } finally {
    db.close();
  }
}

export async function syncCards(g, projects, s, save, { cards, events, end }) {
  const threads = (s.threads ??= {});
  async function lookup(id) {
    try {
      return await g.channels.fetch(id);
    } catch (e) {
      if (e.code !== 10003) throw e;
    }
  }
  if (s.cursor == null && end != null) {
    s.cursor = end;
    save();
  }
  async function thread(c) {
    const parent = projects[c.project];
    if (!parent) return;
    let t = threads[c.id] && (await lookup(threads[c.id]));
    const suffix = ` (${c.project})`;
    const name = redact(`#${c.id} ${c.title}`.slice(0, 100 - suffix.length) + suffix);
    if (!t) {
      t = await parent.threads.create({ name, type: ChannelType.PublicThread });
      threads[c.id] = t.id;
      save();
    }
    if (t.archived) await t.setArchived(false);
    return t;
  }
  for (const e of events) {
    if (threads[e.id] || e.text === "taken" || / -> doing\b/.test(e.text)) {
      const t = await thread(e);
      if (t) await t.send({ content: redact(`${e.who} · ${e.text}`).slice(0, 1990), flags: MessageFlags.SuppressNotifications });
    }
    s.cursor = e.seq;
    save();
  }
  for (const c of cards)
    if (c.col === "doing" && !threads[c.id]) {
      const t = await thread(c);
      if (t) await t.send({ content: redact(`Doing · ${c.title}`), flags: MessageFlags.SuppressNotifications });
    }
  const open = new Set(cards.map((c) => String(c.id)));
  for (const [id, tid] of Object.entries(threads)) {
    if (open.has(id)) continue;
    const t = await lookup(tid);
    if (t && !t.archived) await t.setArchived(true);
    delete threads[id];
    save();
  }
}

export function renderBoard(status, seats, estate, cards, down) {
  const count = (col) => cards.filter((c) => c.col === col).length;
  const urgent = cards.filter((c) => c.prio === 1);
  const rows = seats.split("\n");
  const live = rows.filter((x) => x.startsWith("live")).length,
    waiting = rows.filter((x) => x.startsWith("wait")).length;
  return [
    "**Orchestra**",
    Object.entries(status)
      .map(([n, v]) => `${n} ${v}`)
      .join(" · ")
      .slice(0, 600),
    `**Seats** ${live + waiting ? `${live} live, ${waiting} waiting · ${rows.find((x) => x.startsWith("queue")) ?? ""}` : "unavailable"}`,
    `**Services** ${down == null ? "watch unavailable" : `${Object.keys(down).length} down`} · ${(estate || "estate unavailable").slice(0, 440)}`,
    `**Cards** ${count("doing")} doing, ${count("ready")} ready, ${urgent.length} urgent`,
    urgent
      .map((c) => redact(`#${c.id} ${c.title} (${c.project})`))
      .join("\n")
      .slice(0, 550),
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1990);
}
export async function publish(hq, s, save, content) {
  if (s.board) {
    try {
      if (s.boardContent === content) {
        await hq.messages.fetch({ message: s.board, force: true });
        return;
      }
      await hq.messages.edit(s.board, { content });
      s.boardContent = content;
      save();
      return;
    } catch (e) {
      if (e.code !== 10008) throw e;
    }
  }
  s.boardContent = content;
  s.board = (await hq.send({ content, flags: MessageFlags.SuppressNotifications })).id;
  save();
}

export function renderUtilisation(seatsText, availability) {
  const avail = availability ?? readJson(join(STATE, "availability.json"), { seats: {}, providers: {}, generated_at: 0 });
  const nowSec = Math.round(Date.now() / 1000);
  const age = avail.generated_at ? nowSec - avail.generated_at : null;
  const lines = ["**Utilisation**"];
  if (age != null) lines.push(`avail refreshed ${age}s ago`);
  const live = [], wait = [];
  for (const line of seatsText.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("live ")) live.push(t.slice(5));
    else if (t.startsWith("wait ")) wait.push(t.slice(5));
  }
  lines.push(`**Live** ${live.length}: ${live.join(" · ")}`.slice(0, 700));
  if (wait.length) lines.push(`**Wait** ${wait.length}: ${wait.join(" · ")}`.slice(0, 700));
  const prov = avail.providers || {};
  const working = Object.values(prov).reduce((a, b) => a + (b.working || 0), 0);
  const failing = Object.values(prov).reduce((a, b) => a + (b.failing || 0), 0);
  const bad = Object.entries(prov).filter(([, b]) => (b.failing || 0) > (b.working || 0)).map(([n]) => n);
  lines.push(`**Providers** ${working} working, ${failing} failing${bad.length ? ` · worst: ${bad.slice(0, 4).join(", ")}` : ""}`);
  const idle = [];
  for (const [s, r] of Object.entries(avail.seats || {})) {
    if (r.state !== "live") continue;
    if (r.windows && r.windows.length && r.windows.every((w) => (w.used_pct ?? 100) === 0)) idle.push(s);
  }
  if (idle.length) lines.push(`**Idle quota**: ${idle.join(", ")}`);
  return lines.filter(Boolean).join("\n").slice(0, 1990);
}

export async function publishUtilisation(hq, s, save, content) {
  const key = "utilisation";
  if (s[key]) {
    try {
      if (s[`${key}Content`] === content) {
        await hq.messages.fetch({ message: s[key], force: true });
        return;
      }
      await hq.messages.edit(s[key], { content });
      s[`${key}Content`] = content;
      save();
      return;
    } catch (e) {
      if (e.code !== 10008) throw e;
      delete s[key];
    }
  }
  const m = await hq.send({ content, flags: MessageFlags.SuppressNotifications });
  s[key] = m.id;
  s[`${key}Content`] = content;
  save();
  try { await m.pin("Orchestra seat and provider utilisation board"); } catch { /* pin best-effort */ }
}
export async function refresh(core, layout, g, s, save) {
  const data = snapshot(s.cursor);
  const status = {};
  for (const [n, c] of Object.entries(layout.projects)) {
    const up = core.isUp(n);
    status[n] = up?.busy ? "busy" : up ? "up" : "off";
    const card = data.cards.find((x) => x.project === n && x.col === "doing");
    const topic = redact(`${n} · ${status[n]} · ${card ? `#${card.id} ${card.title}` : "no active card"} · !help`);
    if (c.topic !== topic && Date.now() - (s.topics?.[n] ?? 0) > 310000) {
      try {
        await c.setTopic(topic);
      } catch (e) {
        core.log("discord topic", n, e.code ?? e.name);
        continue;
      }
      s.topics ??= {};
      s.topics[n] = Date.now();
      save();
    }
  }
  try {
    await publish(
      layout.rooms["COMMAND/hq"],
      s,
      save,
      renderBoard(status, await core.command("seats"), core.estate(), data.cards, readJson(join(STATE, "watch.json"))),
    );
  } catch (e) {
    core.log("discord board", e.code ?? e.name);
  }
  try {
    await publishUtilisation(layout.rooms["COMMAND/hq"], s, save, renderUtilisation(await core.command("seats")));
  } catch (e) {
    core.log("discord utilisation", e.code ?? e.name);
  }
  if (!data.missing) await syncCards(g, layout.projects, s, save, data);
}
