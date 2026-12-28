// The line to the owner. There are no permission prompts: an orchestrator asks here and goes on with other work.
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toOutbox } from "../lib/home.mjs";
import { doneClaim, textIsProven } from "../lib/proof.mjs";
import { orchestratorName } from "../lib/session.mjs";

export default function (pi: ExtensionAPI) {
  const me = orchestratorName();
  if (!me) return;
  pi.registerTool({
    name: "owner",
    label: "Owner",
    description:
      "Reach the owner on their phone and chat. Never waits. say: a message in your channel, loud=true also rings the phone, files sends clips or documents to the phone (media and documents up to 49 MB). ask: one concrete question with your recommendation. approve: the exact action, why, and how to undo it; read MANDATES.md first, it may be allowed already. Answers arrive later as a message to you.",
    promptSnippet: "Tell or ask the owner, or request an approval, without waiting",
    parameters: Type.Object({
      action: StringEnum(["say", "ask", "approve"] as const),
      text: Type.String(),
      options: Type.Optional(Type.Array(Type.String(), { maxItems: 5, description: "ask: short answers to choose from" })),
      loud: Type.Optional(Type.Boolean({ description: "say: worth interrupting someone for" })),
      mention: Type.Optional(Type.Boolean({ description: "say: @-mention the owner because this needs their action; plain says never ping" })),
      files: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "say: file paths to send, such as finished clips" })),
    }),
    async execute(_id, p) {
      if (!p.text.trim()) throw new Error("text is empty");
      // Card #303 gate applied to owner say: a done-style completion claim
      // without checkable proof is marked UNPROVEN.
      let outText = p.text;
      if (p.action === "say" && doneClaim(p.text) && !textIsProven(p.text)) outText = `UNPROVEN: ${p.text}`;
      toOutbox({
        kind: p.action === "say" ? "say" : "ask",
        agent: me,
        text: outText,
        loud: p.loud ?? false,
        mention: p.mention ?? false,
        approve: p.action === "approve",
        options: p.options ?? [],
        ...(p.action === "say" && p.files?.length ? { files: p.files } : {}),
      });
      return {
        content: [{ type: "text", text: p.action === "say" ? "sent" : "sent; go on with other work, the answer comes to you as a message" }],
        details: {},
      };
    },
  });
}
