// Loop-guard extension: deterministic circuit-breaker for stuck tool-call loops and repeated identical errors.
// Prevents agents from spinning on the same failing or unchanged tool call and burning tokens/quota.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const parseLimit = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 2 ? n : fallback;
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export default function (pi: ExtensionAPI) {
  const repeatLimit = parseLimit(process.env.PI_LOOP_REPEAT_LIMIT, 4);
  const errorLimit = parseLimit(process.env.PI_LOOP_ERROR_LIMIT, 3);

  const pendingSigById = new Map<string, string>();
  let lastCallSig = "";
  let repeatCount = 0;
  let lastErrorSig = "";
  let errorStreak = 0;

  const reset = () => {
    pendingSigById.clear();
    lastCallSig = "";
    repeatCount = 0;
    lastErrorSig = "";
    errorStreak = 0;
  };

  pi.on("tool_call", (event) => {
    const e = event as { toolCallId?: string; toolName?: string; input?: unknown; parentToolCallId?: string };
    if (e.parentToolCallId || !e.toolName) return;

    const sig = `${e.toolName}:${stableStringify(e.input ?? {})}`;
    if (e.toolCallId) pendingSigById.set(e.toolCallId, sig);

    if (sig === lastCallSig) {
      repeatCount++;
    } else {
      lastCallSig = sig;
      repeatCount = 1;
    }

    if (sig === lastErrorSig && errorStreak >= errorLimit) {
      return {
        block: true as const,
        reason: `Loop guard: ${e.toolName} failed ${errorStreak} times consecutively with identical arguments. Change approach, inspect the failure, or escalate.`,
      };
    }

    if (repeatCount >= repeatLimit) {
      return {
        block: true as const,
        reason: `Loop guard: ${e.toolName} called ${repeatCount} times consecutively with identical arguments without progress. Run a discriminating check or change approach.`,
      };
    }

    return;
  });

  pi.on("tool_execution_end", (event) => {
    const e = event as { toolCallId?: string; toolName?: string; isError?: boolean; parentToolCallId?: string };
    if (e.parentToolCallId) return;

    const sig = (e.toolCallId ? pendingSigById.get(e.toolCallId) : undefined) ?? e.toolName ?? "";
    if (e.toolCallId) pendingSigById.delete(e.toolCallId);

    if (e.isError) {
      if (sig && sig === lastErrorSig) {
        errorStreak++;
      } else {
        lastErrorSig = sig;
        errorStreak = 1;
      }
    } else {
      lastErrorSig = "";
      errorStreak = 0;
    }
  });

  pi.on("agent_settled", () => {
    reset();
  });
}
