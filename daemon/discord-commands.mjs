import { MessageFlags, SlashCommandBuilder, ContextMenuCommandBuilder, ApplicationCommandType } from "discord.js";
import { redact } from "../lib/redact.mjs";
import { intake } from "../lib/secrets.mjs";

export function commands() {
  const slash = Object.entries({
    status: "Orchestrator activity",
    board: "Show cards",
    seats: "Seat capacity",
    ask: "Send a question to an orchestrator",
    pause: "Pause work rounds for one or all",
    approve: "Approve once, or list pending IDs",
    remind: "Set a reminder",
    reminders: "List reminders",
    forget: "Forget a reminder",
    resume: "Resume paused work round",
  }).map(([name, description]) => {
    const cmd = new SlashCommandBuilder().setName(name).setDescription(description);
    if (name === "remind") {
      cmd.addStringOption((o) => o.setName("time").setDescription("When, e.g. tomorrow 08:00").setRequired(true));
      cmd.addStringOption((o) => o.setName("text").setDescription("Reminder message").setRequired(true));
    }
    if (name === "forget") cmd.addStringOption((o) => o.setName("id").setDescription("Reminder number to forget").setRequired(true));
    if (["ask", "pause", "board", "resume"].includes(name))
      cmd.addStringOption((o) =>
        o
          .setName("name")
          .setDescription(name === "resume" ? "Orchestrator or all" : "Orchestrator")
          .setRequired(name === "ask" || name === "resume")
          .setAutocomplete(true),
      );
    if (name === "ask") cmd.addStringOption((o) => o.setName("question").setDescription("Message to deliver").setRequired(true));
    if (name === "approve") cmd.addStringOption((o) => o.setName("id").setDescription("Approval ID").setAutocomplete(true));
    return cmd.toJSON();
  });
  const menus = [
    new ContextMenuCommandBuilder().setName("Remind me about this").setType(ApplicationCommandType.Message).toJSON(),
    new ContextMenuCommandBuilder().setName("Make a card").setType(ApplicationCommandType.Message).toJSON(),
  ];
  return [...slash, ...menus];
}

export function menuNames() {
  return ["Remind me about this", "Make a card"];
}

export async function slash(i, core, owners, via) {
  const word = i.commandName;
  if (!commands().some((c) => c.name === word)) return;
  if (!owners.has(i.user.id)) return i.isAutocomplete() ? i.respond([]) : i.reply({ content: "Owner only", flags: MessageFlags.Ephemeral });
  const approvals = () => core.open().filter((q) => q.approve);
  if (i.isAutocomplete()) {
    const choices =
      word === "approve"
        ? approvals().map((q) => ({ name: `${q.id} ${redact(q.question)}`.slice(0, 100), value: q.id }))
        : core.names().map((name) => ({ name, value: name }));
    return i.respond(choices.filter((c) => c.name.toLowerCase().includes(i.options.getFocused().toLowerCase())).slice(0, 25));
  }
  const secrets = intake(via);

  // Context menu (message actions) carry no slash options; look them up by command name.
  if (menuNames().includes(word)) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const target = i.targetMessage;
    const text = target ? `${target.author?.username ?? "?"}: ${redact(target.content ?? "(empty)")}` : "";
    let result;
    if (word === "Remind me about this") {
      const r = await core.command("remind", `now ${redact(target?.content ?? "")}`);
      result = r ?? "Reminder set.";
    } else {
      const r = await core.command("add", `${text.slice(0, 80)}`);
      result = r ?? "Card created.";
    }
    if (secrets.notice()) return;
    await i.editReply(redact(result || "Done").slice(0, 1900));
    return;
  }

  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const name = secrets.clean(i.options.getString("name"));
  const question = word === "ask" ? secrets.clean(i.options.getString("question")) : "";
  const id = word === "approve" || word === "forget" ? secrets.clean(i.options.getString("id")) : "";
  let arg = word === "forget" ? id : name;
  if (word === "remind") arg = secrets.clean(`${i.options.getString("time")} ${i.options.getString("text")}`);
  if (secrets.notice()) await i.editReply(secrets.notice());
  let result;
  if (word === "approve") {
    const qs = approvals();
    result = id
      ? qs.some((q) => q.id === id)
        ? await core.answer(id, { index: 0 }, via)
        : "No such pending approval"
      : qs.map((q) => `${q.id} ${q.question}`).join("\n") || "No pending approvals";
  } else if (word === "ask") {
    if (!core.names().includes(name)) result = "Unknown orchestrator";
    else {
      await core.deliver(name, "owner", `[The owner, on Discord]\n${question}`, { via, id: i.id });
      result = `Sent to ${name}. Watch its project channel for the reply.`;
    }
  } else result = await core.command(word, arg);
  if (secrets.notice()) return;
  const parts = core.chunks(redact(result || "No output"), 1900);
  await i.editReply(parts[0]);
  for (const content of parts.slice(1)) await i.followUp({ content, flags: MessageFlags.Ephemeral });
}
