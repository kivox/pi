import { ContainerBuilder, FileBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder } from "discord.js";

const colors = { done: 0x36b37e, working: 0x5865f2, "needs you": 0xf5a623, failed: 0xed4245, answered: 0x2f9e44, received: 0x1d7a33 };
export const timestamp = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function inline(line, now) {
  return line
    .replace(/^(#{4,}) +(.+)$/, "**$2**")
    .replace(/^(?:[-*] +)?(?:\*\*)?(what|why|proof|rollback|next)(?:\*\*)?:(?:\*\*)? */i, "**$1:** ")
    .replace(/(^|[\s(`])(?:~?\/|\.\.?\/)(?:[\w.@+-]+\/)+([\w@+-]+(?:\.[\w+-]+)*)(?=[`\s),.:;]|$)/g, (_, prefix, name) =>
      prefix === "`" ? prefix + name : prefix + "`" + name + "`",
    )
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)/gi, (s) => (Number.isFinite(Date.parse(s)) ? timestamp(Date.parse(s)) : s))
    .replace(/next round in (\d+) min(?:utes?)?/gi, (_, n) => `Next round ${timestamp(now + Number(n) * 60000)}`);
}

function fenceAfter(line, fence) {
  const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
  if (!fence) return marker ?? "";
  return marker?.startsWith(fence) && line.trim() === marker ? "" : fence;
}

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((x) => x.trim());
export function format(text, now) {
  const lines = text
    .trim()
    .replace(/^(?:\*\*)?Final summary\s*[-–—]\s*round complete:(?:\*\*)?\s*/i, "")
    .split(/\r?\n/);
  const out = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const before = fence;
    fence = fenceAfter(line, fence);
    if (before || fence) {
      out.push(line);
      continue;
    }
    const rule = lines[i + 1];
    if (line.includes("|") && rule?.includes("|") && cells(rule).every((x) => /^:?-+:?$/.test(x))) {
      const header = cells(line);
      i++;
      let rows = 0;
      while (lines[i + 1]?.includes("|") && !/^\s*(?:```|~~~)/.test(lines[i + 1])) {
        const [name, ...values] = cells(lines[++i]).map((x) => inline(x, now));
        out.push(`**${name.replace(/^\*\*|\*\*$/g, "")}**: ${values.join(" · ")}`);
        rows++;
      }
      if (!rows) out.push(header.join(" · "));
    } else out.push(inline(line, now));
  }
  if (fence) out.push(fence);
  return out.join("\n");
}

export function preview(text, limit) {
  if (text.length <= limit) return text;
  let result = "",
    safe = "",
    fence = "";
  for (const line of text.split("\n")) {
    fence = fenceAfter(line, fence);
    result += (result ? "\n" : "") + line;
    if (result.length >= limit) break;
    if (!fence) safe = result;
  }
  return (safe || text.split(/^\s*(?:```|~~~)/m)[0].slice(0, limit - 1)).trimEnd() + "…";
}

// Render one A2UI surface (version 1.0) to Discord-flavoured markdown.
// Every component becomes text; interactive ones (buttons, pickers) render
// as their label so Discord shows the same content the web page shows.
// Unknown components degrade to a plain-text label. The result feeds
// format() and card() and doubles as the plain-text fallback.
export function surfaceToMarkdown(messages) {
  const out = [];
  for (const m of messages) {
    const body = m.createSurface || m.updateComponents || {};
    if (!body || !Array.isArray(body.components)) continue;
    const comps = Object.create(null);
    for (const c of body.components) if (c && typeof c.id === "string") comps[c.id] = c;
    const root = comps.root;
    if (!root) continue;
    const seen = new Set();
    const walk = (cid) => {
      if (!cid || seen.has(cid)) return;
      seen.add(cid);
      const c = comps[cid];
      if (!c) return;
      const rendered = renderOne(c);
      if (rendered) out.push(rendered);
      switch (c.component) {
        case "Column":
        case "List":
        case "Row":
          (c.children || []).forEach(walk);
          break;
        case "Card":
          walk(c.child);
          break;
        case "Tabs":
          for (const t of c.tabs || []) walk(t.child);
          break;
        case "Modal":
          walk(c.content);
          break;
      }
    };
    walk(root.id);
    out.push("");
  }
  return out.join("\n").trimEnd();
}

function renderOne(c) {
  const t = c.component;
  const label = (x) => (typeof x === "string" ? x : String(x ?? ""));
  switch (t) {
    case "Column":
    case "List":
    case "Row":
    case "Card":
    case "Tabs":
    case "Modal":
      return "";
    case "Text":
      return c.text ?? "";
    case "Divider":
      return "---";
    case "Button":
      return `**[${label(c.label ?? c.text)}]**`;
    case "ChoicePicker":
      return (c.options || []).map((o) => `- ${label(typeof o === "string" ? o : o.label)}`).join("\n");
    case "DataTable":
      return tableMarkdown(c);
    case "StatusBadge":
      return `(${label(c.label)})`;
    case "Code":
      return "```\n" + (c.code ?? "") + "\n```";
    case "Diff":
      return "```diff\n" + ((c.before ?? "") + "\n" + (c.after ?? "")).trimEnd() + "\n```";
    case "Chart":
      return `${label(c.kind)} chart: ${(c.series || []).map((s) => label(s.name)).join(", ")}`;
    case "RunTimeline":
      return `timeline: ${(c.runs || []).map((r) => label(r.name ?? r)).join(" → ")}`;
    case "DescriptionList":
      return (c.items || []).map((i) => `**${label(i.term)}**: ${label(i.value)}`).join("\n");
    case "Image":
      return `![${label(c.alt ?? c.name)}](${label(c.url)})`;
    case "Icon":
      return `:${label(c.name)}:`;
    case "Video":
      return `video: ${label(c.url)}`;
    case "AudioPlayer":
      return `audio: ${label(c.url)}`;
    case "TextField":
      return `**${label(c.label)}**: ${label(c.value)}`;
    case "CheckBox":
      return `${c.value ? "[x]" : "[ ]"} ${label(c.label)}`;
    case "Slider":
      return `slider ${label(c.value)}/${label(c.max)}`;
    case "DateTimeInput":
      return `datetime: ${label(c.value)}`;
    default:
      return typeof c.text === "string" ? c.text : `[${t}]`;
  }
}

function tableMarkdown(c) {
  const columns = c.columns || [];
  if (!columns.length) return "";
  const keys = columns.map((x) => x.key ?? String(x));
  const headers = columns.map((x, i) => x.label ?? keys[i]);
  const rows = (c.rows || []).map((r) => keys.map((k) => String(r[k] ?? "")));
  const all = [headers, ...rows];
  const width = headers.map((_, i) => Math.max(...all.map((row) => (row[i] || "").length)));
  const pad = (row) => row.map((cell, i) => cell.padEnd(width[i])).join(" | ");
  return "| " + pad(headers) + " |\n| " + headers.map((_, i) => "-".repeat(width[i])).join(" | ") + " |\n" + rows.map((r) => "| " + pad(r) + " |").join("\n");
}

// Keep the next action visible even when the details belong in Full report.
export function summary(body) {
  if (body.length <= 750) return body;
  let next;
  let fence = "";
  for (const line of body.split("\n")) {
    fence = fenceAfter(line, fence);
    if (!fence && line.startsWith("**Next:**")) next = line;
  }
  const start = preview(body, 550);
  return next && !start.includes(next) ? `${start}\n${preview(next, 190)}` : start;
}

export function messageText(message) {
  return [message.content, ...(message.components ?? []).map(messageText)].filter(Boolean).join("\n");
}

export function card({ agent, status, body, footer, rows = [], files = [], ping = "" }) {
  const heading = `### ${agent.slice(0, 80)} · ${status}${ping ? " " + ping : ""}`;
  const note = `-# ${footer}`;
  if (heading.length + note.length >= 4000) throw new RangeError("Discord heading too large");
  const display = (value) => new TextDisplayBuilder().setContent(value);
  const container = new ContainerBuilder()
    .setAccentColor(colors[status])
    .addTextDisplayComponents(display(heading))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(display(preview(body, 4000 - heading.length - note.length) || "—"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(display(note));
  const components = [container, ...rows, ...files.map((f) => new FileBuilder().setURL("attachment://" + f.name))].map((c) => c.toJSON());
  let count = 0,
    characters = 0;
  function check(component) {
    count++;
    characters += component.content?.length ?? 0;
    if (count > 40 || characters > 4000) throw new RangeError("Discord card too large");
    component.components?.forEach(check);
    if (component.accessory) check(component.accessory);
  }
  components.forEach(check);
  return { components, flags: MessageFlags.IsComponentsV2 | (ping ? 0 : MessageFlags.SuppressNotifications) };
}
