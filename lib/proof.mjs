// Proof gate for card #303: reports to the owner and review verdicts must
// carry proof that a script can check — a commit in the named repository, a
// link that opens, or a board receipt whose command the tool ran itself.
// Typed receipts (`board receipt --exit N --output TEXT`) do not run anything
// and therefore never count as proof. Nothing here blocks; callers label
// unproven claims with `UNPROVEN` and still deliver them.
//
// Verification is intentionally a *presence* check at gate time (doneClaim +
// textIsProven): a done-style completion claim must carry at least one commit
// SHA or https link. checkCommit/checkLink are exported for reviewers and
// callers who want real reachability (repo contains the commit; link opens).
// Making verify() async to fetch links is out of scope for #303; invalid but
// well-formed SHAs/links pass the form gate and are caught at read/review
// time instead — which still blocks the two #303 incidents (invented
// companies with no commit/link, "172 tests pass" with no commit/link).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// A commit reference is a 7..40 hex token; treat it as a commit only when it
// looks like a hash and the named repository actually contains it.
const COMMIT = /\b[0-9a-f]{7,40}\b/g;
// Only https links are checked (http excluded): no credentials, no local files, short timeout.
const LINK = /https:\/\/[^\s)<>"']+/g;

export function checkCommit(repo, sha) {
  if (!repo || !sha || !COMMIT.test(sha)) return false;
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

export function doneClaim(text) {
  if (typeof text !== "string") return false;
  const t = text.toLowerCase();
  return /\b(complete|done|pass|finished|verified|shipped|resolved)\b/.test(t);
}

export function textProofs(text) {
  if (typeof text !== "string") return { commits: [], links: [] };
  const commits = [...text.matchAll(new RegExp(COMMIT.source, "g"))].map((m) => m[0]);
  const links = [...text.matchAll(new RegExp(LINK.source, "g"))].map((m) => m[0]);
  return { commits, links };
}

// Text-carried proof: a done-style claim backed by at least one commit SHA or
// https link the reader can check. Receipt-based proof is checked at board
// done time against the receipt table (command is not "recorded", exit 0).
export function textIsProven(text) {
  if (!doneClaim(text)) return true; // not a done-style claim, nothing to prove
  const { commits, links } = textProofs(text);
  return commits.length > 0 || links.length > 0;
}

export const digest = (data) => createHash("sha256").update(data).digest("hex");
