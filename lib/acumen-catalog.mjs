// The thin live-catalogue reader: what Acumen actually serves right now, for callers that route or rank.
// No ranking logic lives here — suite's intel owns ranking; this is the agreed split (cards #85/#130).
// No credentials or estate paths in this file: the caller passes base and key file.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

export const ACUMEN_BASE = process.env.ACUMEN_BASE ?? "";
export const ACUMEN_KEY_FILE = process.env.ACUMEN_KEY_FILE ?? "";

/** One GET against the gateway; the key never appears in an error or log. */
async function get(base, keyFile, path, ms = 20_000) {
  const key = readFileSync(keyFile.replace(/^~(?=\/)/, homedir()), "utf8").trim();
  const r = await fetch(`${base.replace(/\/$/, "")}${path}`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`acumen ${path}: HTTP ${r.status}`);
  const j = await r.json();
  return j.data ?? j;
}

/** The live model catalogue: [{ id, providers: [{ provider_id, vendor_model, class, ... }] }] */
export async function models({ base = ACUMEN_BASE, keyFile = ACUMEN_KEY_FILE } = {}) {
  if (!base || !keyFile) throw new Error("acumen-catalog needs { base, keyFile } or ACUMEN_BASE/ACUMEN_KEY_FILE");
  return get(base, keyFile, "/v1/models");
}

/** One model's live offer rows: which providers serve it, at what class and price. */
export async function offers(id, { base = ACUMEN_BASE, keyFile = ACUMEN_KEY_FILE } = {}) {
  if (!base || !keyFile) throw new Error("acumen-catalog needs { base, keyFile } or ACUMEN_BASE/ACUMEN_KEY_FILE");
  return get(base, keyFile, `/v1/models/${encodeURIComponent(id)}/offers`);
}
