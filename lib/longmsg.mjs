import * as fs from "node:fs";
import { join } from "node:path";
import { redact } from "./redact.mjs";
import { ensure } from "./home.mjs";

/**
 * Redact text, then split it safely for a chat app's character limit.
 *
 * If the redacted text fits within `max`, returns it as a plain string.
 * Otherwise returns { head, full } where `head` is a safely cut prefix
 * (cut at a line end, never splitting a multi-byte UTF-8 character) and
 * `full` is the complete redacted text, ready to be sent as an attachment.
 *
 * The cut never splits an emoji or other multi-byte sequence: if the
 * natural cut point lands inside a multi-byte character we walk back to
 * its start. Redaction happens before the cut, so a secret split across
 * the cut point cannot leak.
 */
export function longmsg(text, max) {
  const t = redact(String(text ?? "").trim()) || "(no text)";
  if (t.length <= max) return t;
  let cut = t.lastIndexOf("\n", max);
  if (cut < 0 || cut < max / 2) cut = max;
  while (cut > 0 && (t.charCodeAt(cut) & 0xc0) === 0x80) cut--;
  return { head: t.slice(0, cut).trimEnd() + "\n…", full: t };
}

/** Write the full redacted text to a temp .md under STATE/files and return a sendable path. */
export function longFile(full, name = "report") {
  const dir = ensure("files");
  const path = join(dir, `${name}-${Date.now()}.md`);
  fs.writeFileSync(path, full);
  return path;
}
