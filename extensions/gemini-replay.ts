// Gemini thought-signature replay safety (card #166).
// pi-ai keeps a functionCall's thought signature only when provider AND model match the turn that made
// it, so any replay after a model switch, compaction or mid-loop failover sends unsigned functionCall
// parts to Gemini 3, which answers 400 "Function call is missing a thought_signature". Google documents
// a bypass: echo the sentinel string as the signature of the FIRST unsigned functionCall of each
// replayed model turn (the same trick our Acumen kernel codec uses — components/acumen/protocol/gemini/codec.go).
// This lives in our package, not a fork of pi-ai.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SENTINEL = "skip_thought_signature_validator";

type Part = { functionCall?: { name?: string; args?: unknown }; thoughtSignature?: unknown };
type Content = { role?: string; parts?: Part[] };

/** True when the part is a functionCall from a model turn whose signature is missing. */
function firstUnsignedCall(content: Content): Part | undefined {
  if (content.role !== "model" && content.role !== "assistant") return undefined;
  return (content.parts ?? []).find((p) => p.functionCall && p.thoughtSignature === undefined);
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event) => {
    const e = event as { model?: { provider?: string }; payload?: { contents?: Content[] } };
    if (e.model?.provider !== "google") return; // the validator is Gemini's; other providers ignore the field anyway
    const contents = e.payload?.contents;
    if (!Array.isArray(contents)) return;
    for (const c of contents) {
      const part = firstUnsignedCall(c);
      if (part) part.thoughtSignature = SENTINEL;
    }
  });
}
