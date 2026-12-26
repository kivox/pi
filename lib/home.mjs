// Where everything lives. The package holds code only; your projects, accounts and mandates stay in ORCHESTRA_HOME.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { appendLedger } from "./ledger.mjs";
import { ensure, STATE } from "./state.mjs";

export const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = process.env.ORCHESTRA_HOME ?? join(homedir(), "orchestra");

export { ensure, STATE };
export const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

let n = 0;
/** Atomic and private: readers never see half a file, other users never see it at all. */
export const writeJson = (file, value) => {
  const t = `${file}.${process.pid}.${n++}.tmp`;
  fs.writeFileSync(t, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(t, file);
};

/** "~/x" and "x" (relative to ORCHESTRA_HOME) both work in config files. */
export const expand = (p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(HOME, p));
export const secret = (p) => fs.readFileSync(expand(p), "utf8").trim();

export const projects = () => readJson(join(HOME, "projects.json"), { orchestrators: {} });
export const names = () => Object.keys(projects().orchestrators);
export const config = () => ({ channels: [], plugins: [], ...readJson(join(HOME, "config.json"), {}) });

/** The orchestrator this process belongs to, or "owner" for a person at a terminal. */
export const whoami = () => process.env.ORCH_AGENT ?? process.env.OPENVIKING_PEER_ID ?? "owner";

let seq = 0;
/** Put a message in an orchestrator's inbox. It is read within two seconds when that orchestrator is running. */
export function toInbox(name, message) {
  const dir = ensure("inbox", name);
  writeJson(join(dir, `${Date.now()}-${process.pid}-${String(seq++).padStart(4, "0")}.json`), message);
}
const SENDABLE = /\.(mp4|mov|webm|png|jpe?g|gif|webp|pdf|md|txt|csv|srt|ass|mp3|ogg|wav)$/i;
const PRIVATE = /(^|\/)(\.config|\.ssh|\.gnupg|\.aws|\.pi|\.kube|\.claude[^/]*|\.codex[^/]*|\.env[^/]*|secrets)(\/|$)/i;
/** The absolute path of a file that may go to the owner's chat: a real media or document file, small enough, not from a place that holds credentials. */
export function sendable(path) {
  const file = fs.realpathSync(path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path));
  const privateDir = [HOME, join(STATE, "runs"), join(STATE, "results")].some((dir) => fs.existsSync(dir) && file.startsWith(`${fs.realpathSync(dir)}/`));
  if (privateDir || PRIVATE.test(file) || !SENDABLE.test(file)) throw new Error(`${path}: not a kind of file that is sent to chat`);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`${path}: expected a regular file`);
  const { size } = stat;
  if (size > 49 * 1024 * 1024) throw new Error(`${path}: ${Math.round(size / 1048576)} MB, chat apps take 49 MB at most. Re-encode it smaller.`);
  return file;
}
// Read the checked file ourselves so a channel never reopens a swapped path.
export function attachment(path) {
  const file = sendable(path);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    const checked = fs.statSync(sendable(file));
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) throw new Error("attachment changed");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function toOutbox(message, trace = process.env.ORCH_TRACE) {
  if (message.files) message = { ...message, files: message.files.map(sendable) };
  const id = `${Date.now()}-${process.pid}-${seq++}.json`;
  const dir = ensure("outbox");
  trace ||= randomUUID();
  writeJson(join(dir, id), { ...message, correlation_id: trace });
  appendLedger({ kind: "outbox", source: "enqueue", source_id: id, correlation_id: trace, actor: message.agent, project: message.agent });
}
