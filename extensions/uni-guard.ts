// Uni-guard extension: blocks write operations to Canvas portals for the uni orchestrator.
// Ported from ~/Projects/uni/.agents/plugins/uh-estate-ops/scripts/pre-tool-safety-gate.py
// Only enabled when orchestratorName() === "uni"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { orchestratorName } from "../lib/session.mjs";

const CANVAS_HOST_RE = /herts\.instructure\.com/i;
const CANVAS_WRITE_RE = /(?:(?:-X|--request)\s*(?:POST|PUT|DELETE)\b|--data(?:-[a-z-]+)?(?:\s|=)|(?:^|\s)-F(?:\s|$))/;

export default function (pi: ExtensionAPI) {
  const name = orchestratorName();
  if (name !== "uni") return;

  pi.on("tool_call", (event) => {
    const e = event as { toolName?: string; input?: { command?: string } };
    if (e.toolName !== "bash") return;
    const command = e.input?.command ?? "";

    if (CANVAS_HOST_RE.test(command) && CANVAS_WRITE_RE.test(command)) {
      return {
        block: true as const,
        reason:
          "Blocked write/upload request targeting herts.instructure.com (Canvas portals and APIs are strictly read-only). University portals are read-only per UPR AS14 academic integrity policy.",
      };
    }

    // No rule matched: undefined means do not block.
    return;
  });
}
