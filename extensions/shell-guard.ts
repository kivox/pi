// Shell-guard extension: blocks dangerous bash commands across all orchestrators.
// Ported from ~/Projects/uni/.agents/plugins/uh-estate-ops/scripts/pre-tool-safety-gate.py
// Checks: (R4b) protected fleet unit mutations, (R4a) SSH to dead hosts, (R5a) AGENTS.md writes
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Resolve the AGENTS.md target from the runtime HOME so the extension ships with no
// hardcoded user path (this file may be published; keep it impersonal).
const HOME = typeof process === "object" && process?.env?.HOME ? process.env.HOME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
const AGENTS_MD_TARGET = new RegExp(`(?:${HOME ? HOME + "|" : ""}~|\\$\\{?HOME\\}?)\\/AGENTS\\.md(?=$|[\\s;'"&|])`);
const AGENTS_MD_WRITE_RES = [
  new RegExp(`(?:\\d?>>?)\\s*['"]?${AGENTS_MD_TARGET.source}`),
  new RegExp(`\\btee\\b[^\\n|;]*\\s['"]?${AGENTS_MD_TARGET.source}`),
  new RegExp(`\\b(?:sed|perl)\\b[^\\n|;]*\\s-i[^\\n|;]*\\s['"]?${AGENTS_MD_TARGET.source}`),
  new RegExp(`\\b(?:cp|mv|install|truncate)\\b[^\\n|;]*\\s['"]?${AGENTS_MD_TARGET.source}`),
  new RegExp(`\\bdd\\b[^\\n|;]*\\bof=['"]?${AGENTS_MD_TARGET.source}`),
];

const DEAD_HOSTS_RE = /(?<![A-Za-z0-9_.-])(?:burst-ci-[12](?:-public)?|ci[12](?:-public)?)(?![A-Za-z0-9_.-])/;
const SSH_SCP_CMD_RE = /\b(?:ssh|scp|sftp)\b/;
const SSH_CONFIG_DUMP_ONLY_RE = /^\s*ssh\s+(?:-\S+\s+)*-G\s+\S+\s*$/;

const PROTECTED_UNIT_MUTATION_RE =
  /\bsystemctl\b[^\n;|&]*\b(?:restart|stop|mask)\b[^\n;|&]*(?<![A-Za-z0-9_.@-])(?:nomad|consul|postgresql|patroni|wg-quick@wg-mesh)(?:\.service)?(?![A-Za-z0-9_.@-])/;

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    const e = event as { toolName?: string; input?: { command?: string } };
    if (e.toolName !== "bash") return;
    const command = e.input?.command ?? "";

    // R4b: Block mutations of protected fleet units
    if (PROTECTED_UNIT_MUTATION_RE.test(command)) {
      return {
        block: true as const,
        reason:
          "Blocked mutation (restart/stop/mask) of protected fleet unit (nomad, consul, postgresql, patroni, or wg-quick@wg-mesh). These services are critical infrastructure; use the estate changelog and proper deployment procedures instead.",
      };
    }

    // R4a: Block SSH/SCP to dead reassigned Hetzner hosts
    if (SSH_SCP_CMD_RE.test(command) && DEAD_HOSTS_RE.test(command) && !SSH_CONFIG_DUMP_ONLY_RE.test(command)) {
      return {
        block: true as const,
        reason:
          "Blocked SSH/SCP invocation targeting a dead reassigned Hetzner host (ci1*/ci2*/burst-ci-* are hard-blocked via ProxyCommand /usr/bin/false). These IPs have been reassigned to other customers; never trust them.",
      };
    }

    // R5a: Block direct writes to ~/AGENTS.md
    if (AGENTS_MD_WRITE_RES.some((pat) => pat.test(command))) {
      return {
        block: true as const,
        reason:
          "Blocked direct overwrite/append to the user-level AGENTS.md (~/AGENTS.md); that file is a pointer document, not a changelog. Log system changes via the ops changelog tool instead.",
      };
    }

    // No rule matched: undefined means do not block; later tool_call handlers may still run.
    return;
  });
}
