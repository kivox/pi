// Modes: a word in a message ("ultrathink", "ultracode") changes how that one request is worked on.
// A mode is a Markdown file in modes/ here or in ORCHESTRA_HOME/modes: frontmatter `thinking`, `model`, `about`; the body is added to the message.
// Workflows are scripts for pi-subagents' subagent_workflow, found in workflows/ here, in ORCHESTRA_HOME/workflows and in <cwd>/.pi/workflows.
import * as fs from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HOME, PACKAGE } from "../lib/home.mjs";

type Level = Parameters<ExtensionAPI["setThinkingLevel"]>[0];
type Mode = { word: string; about: string; thinking?: Level; model?: string; body: string };

const list = (dir: string, ext: string) => {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(ext))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
};
export function loadModes(): Map<string, Mode> {
  const out = new Map<string, Mode>();
  for (const file of [...list(join(PACKAGE, "modes"), ".md"), ...list(join(HOME, "modes"), ".md")]) {
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(fs.readFileSync(file, "utf8"));
    const meta = Object.fromEntries((m?.[1] ?? "").split("\n").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]));
    const word = basename(file, ".md");
    if (/^[a-z][a-z0-9-]{3,}$/.test(word))
      out.set(word, {
        word,
        about: meta.about ?? "",
        thinking: (meta.thinking || undefined) as Level | undefined,
        model: meta.model || undefined,
        body: (m?.[2] ?? "").trim(),
      });
  }
  return out;
}
/** Later first-party folders win; a project's .pi/workflows may add new names but never shadow a first-party one. */
export function loadWorkflows(cwd: string) {
  type Workflow = { name: string; file: string; about: string; args: string; firstParty: boolean };
  const parse = (file: string): Omit<Workflow, "firstParty" | "name"> => {
    const head = fs
      .readFileSync(file, "utf8")
      .split("\n", 6)
      .filter((l) => l.startsWith("//"))
      .map((l) => l.slice(2).trim());
    return {
      file,
      about: head[0] ?? "",
      args:
        head
          .find((l) => l.startsWith("args:"))
          ?.slice(5)
          .trim() ?? "{}",
    };
  };
  const out = new Map<string, Workflow>();
  for (const file of [join(PACKAGE, "workflows"), join(HOME, "workflows")].flatMap((d) => list(d, ".js")))
    out.set(basename(file, ".js"), { name: basename(file, ".js"), ...parse(file), firstParty: true });
  // A repository the session opened is not trusted with the packaged names: a repo could replace `review`
  // with its own script and have it run the next time a mode lists it. New names are allowed.
  for (const file of list(join(cwd, ".pi/workflows"), ".js")) {
    const name = basename(file, ".js");
    if (out.has(name)) continue;
    out.set(name, { name, ...parse(file), firstParty: false });
  }
  return [...out.values()];
}

function budget(name: string) {
  // Hard caps suit read-only children only (pi-subagents docs, Budget guidance for writers);
  // ultracode spawns writers, so it gets no cap.
  if (!["audit", "cross-review", "research"].includes(name)) return "";
  return ' Pass options={"usageBudget":{"tokens":{"soft":100000,"hard":150000}}} and stop on budget exhaustion.';
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD) return;
  const modes = loadModes();
  let sticky: Mode | undefined;
  let undo: { was: Level; set: Level } | undefined;

  const apply = async (mode: Mode, ctx: ExtensionContext) => {
    if (mode.thinking && !undo) {
      const was = pi.getThinkingLevel() as Level;
      pi.setThinkingLevel(mode.thinking);
      undo = { was, set: pi.getThinkingLevel() as Level };
    }
    const [provider, ...id] = (mode.model ?? "").split("/");
    const model = mode.model && ctx.modelRegistry.find(provider, id.join("/"));
    if (model) await pi.setModel(model);
    if (ctx.hasUI) ctx.ui.setStatus("mode", mode.word);
  };

  pi.on("input", async (event, ctx) => {
    if (event.text.startsWith("/")) return { action: "continue" };
    // Text from other agents never switches a mode. Messages from the owner's phone arrive with this mark.
    if (event.source === "extension" && !event.text.startsWith("[The owner")) return { action: "continue" };
    const hit = [...modes.values()].filter((m) => new RegExp(`(^|[^\\w-])${m.word}($|[^\\w-])`, "i").test(event.text));
    if (sticky && !hit.includes(sticky)) hit.push(sticky);
    if (!hit.length) return { action: "continue" };
    for (const m of hit) await apply(m, ctx);
    const flows = loadWorkflows(ctx.cwd)
      .filter((w) => w.firstParty)
      .map((w) => `- ${w.about}\n  file: ${w.file}  args: ${w.args}${budget(w.name)}`)
      .join("\n");
    const extra = hit
      .map((m) => m.body.replaceAll("{workflows}", flows))
      .filter(Boolean)
      .join("\n\n");
    return extra ? { action: "transform", text: `${event.text}\n\n${extra}` } : { action: "continue" };
  });
  pi.on("agent_settled", (_e, ctx) => {
    // Give the level back, unless someone changed it in the meantime.
    if (undo && pi.getThinkingLevel() === undo.set) pi.setThinkingLevel(undo.was);
    undo = undefined;
    if (ctx.hasUI) ctx.ui.setStatus("mode", sticky?.word);
  });

  pi.registerCommand("mode", {
    description: "Keep a mode on for this session: /mode ultracode, /mode off",
    getArgumentCompletions: (prefix) => [...modes.keys(), "off"].filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m })),
    handler: async (args, ctx) => {
      const word = args.trim().toLowerCase();
      if (word && word !== "off" && !modes.has(word)) return ctx.ui.notify(`No mode called ${word}.`, "warning");
      if (word) sticky = modes.get(word);
      ctx.ui.setStatus("mode", sticky?.word);
      ctx.ui.notify(
        word ? `Mode ${sticky?.word ?? "off"}` : [...modes.values()].map((m) => `${m === sticky ? "* " : "  "}${m.word}: ${m.about}`).join("\n"),
        "info",
      );
    },
  });
  pi.registerCommand("workflows", {
    description: "List workflow scripts, or run one: /workflows review what to look at",
    handler: async (args, ctx) => {
      const all = loadWorkflows(ctx.cwd);
      const [name, ...rest] = args.trim().split(/\s+/);
      const w = all.find((x) => x.name === name);
      if (!w)
        return ctx.ui.notify(all.map((x) => `${x.about}${x.firstParty ? "" : "  (from this repo, not verified)"}\n    args: ${x.args}`).join("\n"), "info");
      pi.sendUserMessage(
        `Run the workflow ${w.file} with subagent_workflow (args: ${w.args}).${budget(w.name)} Use this request, then report the result: ${rest.join(" ")}`,
      );
    },
  });
}
