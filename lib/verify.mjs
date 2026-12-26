import { createHash } from "node:crypto";

export const digest = (data) => createHash("sha256").update(data).digest("hex");

export function failure(output) {
  const normal = output.replace(/0x[\da-f]+|\b[\da-f]{7,}\b|\d+/gi, "#");
  const bytes = Buffer.from(output);
  let start = Math.max(0, bytes.length - 4096);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return { signature: digest(Buffer.from(normal).subarray(-400)), summary: bytes.toString("utf8", start) };
}
