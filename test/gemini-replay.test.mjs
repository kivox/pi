import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const home = "/tmp/orch-gemini-test";
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = join(home, "state");
mkdirSync(join(home, "state/cool"), { recursive: true });
// the router extension reads routes.json at load; without it, it registers nothing
writeFileSync(join(home, "routes.json"), JSON.stringify({ routes: { smart: { name: "s", models: ["a/one"] } } }));
const load = (f) => createJiti(import.meta.url).import(`../extensions/${f}.ts`, { default: true });

function fakePi() {
  const on = {};
  return {
    on: (e, f) => ((on[e] ??= []).push(f), undefined),
    registerVirtualModel: () => undefined,
    handlers: on,
    emit: async (e, ev, ctx) => (await Promise.all((on[e] ?? []).map((f) => f(ev, ctx)))).at(-1),
  };
}

test("the sentinel lands on the first unsigned functionCall of each replayed model turn", async () => {
  const pi = fakePi();
  (await load("gemini-replay"))(pi);
  const part = { functionCall: { name: "bash", args: {} } };
  const later = { functionCall: { name: "read", args: {} } };
  const signed = { functionCall: { name: "edit", args: {} }, thoughtSignature: "gsig_real" };
  const payload = {
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [part, later] },
      { role: "user", parts: [{ text: "out" }] },
      { role: "model", parts: [signed] },
    ],
  };
  await pi.emit("before_provider_request", { model: { provider: "google" }, payload });
  assert.equal(part.thoughtSignature, "skip_thought_signature_validator");
  assert.equal(later.thoughtSignature, undefined); // only the first unsigned call per turn
  assert.equal(signed.thoughtSignature, "gsig_real"); // real signatures untouched
});

test("other providers and payloads without contents pass through untouched", async () => {
  const pi = fakePi();
  (await load("gemini-replay"))(pi);
  const part = { functionCall: { name: "bash" } };
  await pi.emit("before_provider_request", { model: { provider: "anthropic" }, payload: { contents: [{ role: "model", parts: [part] }] } });
  assert.equal(part.thoughtSignature, undefined);
  await pi.emit("before_provider_request", { model: { provider: "google" }, payload: {} });
});

test("a thought-signature 400 parks the model and fails over instead of stopping the round", async () => {
  const pi = fakePi();
  (await load("router"))(pi);
  const ctx = { model: { provider: "auto", id: "smart" }, modelRegistry: { find: () => undefined } };
  const m = {
    role: "assistant",
    stopReason: "error",
    provider: "google",
    model: "gemini-3-pro",
    errorMessage:
      "400 Function call is missing a thought_signature in functionCall parts at default_api:bash position 1090 (https://aistudio.google.com/docs/thought-signatures)",
  };
  const out = await pi.emit("message_end", { message: m }, ctx);
  assert.match(out.message.errorMessage, /rejects replayed calls/);
  const fs = await import("node:fs");
  const path = await import("node:path");
  const cool = path.join(process.env.ORCHESTRA_HOME, "state/cool/model__google_gemini-3-pro.json");
  const parked = JSON.parse(fs.readFileSync(cool, "utf8"));
  assert.ok(parked.until > 0, "the model is parked so the next one takes the turn");
});
