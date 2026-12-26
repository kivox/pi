// Where everything lives. The package holds code only; your projects, accounts and mandates stay in ORCHESTRA_HOME.
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = process.env.ORCHESTRA_HOME ?? join(homedir(), "orchestra");
export const STATE = process.env.ORCH_STATE ?? join(homedir(), ".local/state/orchestra");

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

export const ensure = (...parts) => {
  const dir = join(STATE, ...parts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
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
const PRIVATE = /(^|\/)(\.config|\.ssh|\.gnupg|\.aws|\.pi|secrets)(\/|$)/;
/** The absolute path of a file that may go to the owner's chat: a real media or document file, small enough, not from a place that holds credentials. */
export function sendable(path) {
  const file = fs.realpathSync(path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path));
  if (PRIVATE.test(file) || !SENDABLE.test(file)) throw new Error(`${path}: not a kind of file that is sent to chat`);
  const { size } = fs.statSync(file);
  if (size > 49 * 1024 * 1024) throw new Error(`${path}: ${Math.round(size / 1048576)} MB, chat apps take 49 MB at most. Re-encode it smaller.`);
  return file;
}
export function toOutbox(message) {
  if (message.files) message = { ...message, files: message.files.map(sendable) };
  writeJson(join(ensure("outbox"), `${Date.now()}-${process.pid}-${seq++}.json`), message);
}
