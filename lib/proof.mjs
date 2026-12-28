// Proof gate for card #303: reports to the owner and review verdicts must
// carry proof that a script can check — a commit in the named repository, a
// link that opens, or a board receipt whose command the tool ran itself.
// Typed receipts (`board receipt --exit N --output TEXT`) do not run anything
// and therefore never count as proof. review() and done() refuse unproven
// done-style claims; note(), move() and drop() mark them UNPROVEN but still
// deliver, so failure reports still arrive.
//
// Verification is intentionally a *presence* check at gate time
// (doneClaim + textIsProven): a done-style completion claim must carry at
// least one commit SHA or https link. checkCommit/checkLink are exported for
// reviewers and callers who want real reachability (repo contains the commit;
// link opens) — nothing in the gate calls them at runtime, so invalid but
// well-formed SHAs/links (including all-hex date tokens like "20261228")
// pass the form gate and are caught at reader/review time instead. That still
// blocks the two #303 incidents (invented companies with no commit/link,
// "172 tests pass" with no commit/link), which never present a SHA or link.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// A commit reference is a 7..40 hex token; treat it as a commit only when it
// looks like a hash and the named repository actually contains it.
// Non-global, anchored regex: COMMIT.test() must not carry state between calls
// (a global regex's lastIndex flips on consecutive calls).
const COMMIT = /^[0-9a-f]{7,40}$/;

export function checkCommit(repo, sha) {
  if (!repo || !sha || !COMMIT.test(String(sha))) return false;
  try {
    execFileSync("git", ["-C", String(repo), "cat-file", "-e", String(sha)], {
      stdio: "ignore",
      // A missing or unreachable repository must not hang the round.
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function checkLink(url) {
  if (!url || !/^https:/i.test(url)) return false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    clearTimeout(timer);
    return res.ok; // 2xx only
  } catch {
    return false;
  }
}

// A board receipt counts as proof only when the tool itself ran the command.
// `command === "recorded"` marks a typed receipt (`--exit N --output TEXT`)
// that ran nothing; a real run stores the argv JSON, e.g. `["node","-e","..."]`.
export function isRunReceipt(command) {
  return typeof command === "string" && command.trim() !== "" && command !== "recorded";
}

// A done-style completion claim carries a proof obligation: the reader must
// be able to check a commit SHA, an https link, or a command's output. A bare
// reviewer verdict word ("verified", "done", "pass") is a sign-off, not a
// claim that work is complete — that exemption lives in review(), not here.
// One-word claims on notes (e.g. "COMPLETE.") therefore do count as claims.
export function doneClaim(text) {
  if (typeof text !== "string") return false;
  const t = text.toLowerCase();
  return /\b(complete|completed|completes|done|pass|passed|passing|passes|finished|verified|shipped|resolved|implemented|works|working|fixed)\b/.test(t);
}

export function isSubstantive(text) {
  return typeof text === "string" && text.trim().split(/\s+/).length >= 2;
}

// Commit extraction for text (word-boundary, global) — separate from the
// anchored validate regex above so matchAll scans every token.
const COMMIT_EXTRACT = /\b[0-9a-f]{7,40}\b/g;
// Only https links are extracted (http excluded): no credentials, no local files.
const LINK_EXTRACT = /https:\/\/[^\s)<>"']+/g;

export function textProofs(text) {
  if (typeof text !== "string") return { commits: [], links: [] };
  const commits = [...text.matchAll(COMMIT_EXTRACT)].map((m) => m[0]);
  const links = [...text.matchAll(LINK_EXTRACT)].map((m) => m[0]);
  return { commits, links };
}

// Text-carried proof: a done-style claim backed by at least one commit SHA or
// https link the reader can check. Receipt-based proof is checked at board
// done time against the receipt table (command is not "recorded", exit 0).
// Presence check only at gate time: invalid-but-well-formed SHAs/links pass
// the form gate and are caught at read/review time via checkCommit/checkLink.
// This still blocks both #303 incidents (no commit/link present at all).
export function textIsProven(text) {
  if (!doneClaim(text)) return true; // not a done-style claim, nothing to prove
  const { commits, links } = textProofs(text);
  return commits.length > 0 || links.length > 0;
}

// Apply the #303 done-style claim gate in one place so board note/move/drop
// and owner say share a single testable implementation: unproven done-style
// claims are prefixed with UNPROVEN, everything else passes through.
export function markUnproven(text) {
  if (typeof text !== "string") return text;
  return doneClaim(text) && !textIsProven(text) ? `UNPROVEN: ${text}` : text;
}

export const digest = (data) => createHash("sha256").update(data).digest("hex");
