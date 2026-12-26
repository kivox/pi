import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "acucat-"));
writeFileSync(join(dir, "k"), "secret-key\n");
const keyFile = join(dir, "k");

test("the catalogue reader asks the gateway, not the model's memory", async () => {
  const { models, offers } = await import("../lib/acumen-catalog.mjs");
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    return { ok: true, json: async () => ({ data: { items: [{ id: "m1", providers: [{ provider_id: "p" }] }] } }) };
  };
  const orig = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    const rows = await models({ base: "https://gw.example/", keyFile });
    assert.equal(rows.items[0].id, "m1");
    assert.equal(calls[0].url, "https://gw.example/v1/models");
    assert.equal(calls[0].auth, "Bearer secret-key");
    await offers("m1", { base: "https://gw.example/", keyFile });
    assert.equal(calls[1].url, "https://gw.example/v1/models/m1/offers");
  } finally {
    globalThis.fetch = orig;
  }
});

test("without credentials it says so, and never defaults to a guess", async () => {
  const { models } = await import("../lib/acumen-catalog.mjs");
  await assert.rejects(() => models({}), /needs \{ base, keyFile \}/);
});
