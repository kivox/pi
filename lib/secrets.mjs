import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const secretDir = () => resolve(process.env.ORCH_SECRETS || join(homedir(), ".local/share/orchestra/secrets"));
const patterns = {
  private_key: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/,
  database: /\b(?:postgres(?:ql)?|rediss?|mysql|mariadb|mongodb(?:\+srv)?|amqps?|mssql):\/\/[^:\s/]*:[^@\s]+@[^\s"'<>\x60]*/,
  telegram: /(?:(?<=bot)|(?<!\d))\d{6,12}:[\w-]{30,}/,
  nvidia: /(?<![a-zA-Z0-9])nvapi-[\w-]{16,}/,
  anthropic: /(?<![a-zA-Z0-9])sk-ant-[\w-]{16,}/,
  openai: /(?<![a-zA-Z0-9])sk-[\w-]{16,}/,
  stripe: /(?<![a-zA-Z0-9])(?:sk|rk)_(?:live|test)_[\w-]{16,}/,
  xai: /(?<![a-zA-Z0-9])xai-[\w-]{16,}/,
  groq: /(?<![a-zA-Z0-9])gsk_[\w-]{16,}/,
  google: /(?<![a-zA-Z0-9])AIza[\w-]{16,}/,
  github: /(?<![a-zA-Z0-9])(?:gh[pousr]_|github_pat_)[\w-]{16,}/,
  huggingface: /(?<![a-zA-Z0-9])hf_[\w-]{16,}/,
  cloudflare: /(?<![a-zA-Z0-9])(?:cfut|cfat|cfk)_[\w-]{16,}/,
  other: /(?<![a-zA-Z0-9])(?:xox[baprs]-|AKIA|glpat-)[\w-]{16,}/,
  labeled:
    /(?<=(?:^|[^a-zA-Z0-9])(?:[Kk][Ee][Yy]|[Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd])["']?\s{0,16}[:=]\s{0,16}["'\x60]?)[^\s"'\x60,;<>]{16,}/,
};
const matcher = new RegExp(
  Object.entries(patterns)
    .map(([kind, r]) => `(?<${kind}>${r.source})`)
    .join("|"),
  "g",
);
export function replaceSecrets(text, replace) {
  return String(text ?? "").replace(matcher, (value, ...args) => {
    const groups = args.at(-1);
    const kind = Object.keys(groups).find((k) => groups[k]);
    if (kind === "labeled" && /^[a-z]+$/i.test(value) && !(/[a-z]/.test(value) && /[A-Z]/.test(value))) return value;
    return replace(value, kind);
  });
}

export function intake(channel) {
  const stored = [];
  function clean(text) {
    return replaceSecrets(text, (value, kind) => {
      const dir = secretDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid secrets directory");
      fs.chmodSync(dir, 0o700);
      const when = new Date().toISOString();
      const path = join(dir, `${kind}-${when.replaceAll(":", "-")}-${randomUUID()}`);
      fs.writeFileSync(path, value, { flag: "wx", mode: 0o600 });
      fs.appendFileSync(join(dir, "index.jsonl"), `${JSON.stringify({ kind, path, when, channel })}\n`, {
        mode: 0o600,
        flag: fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      });
      stored.push(`${kind} stored at ${path}`);
      return `[secret: ${stored.at(-1)}]`;
    });
  }
  function file(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return Buffer.from(clean(bytes.toString("utf16le")), "utf16le");
    if (bytes.includes(0)) return bytes;
    const text = bytes.toString();
    const safe = clean(text);
    return safe === text ? bytes : Buffer.from(safe);
  }
  function notice() {
    const line = stored.join(", ");
    return line.length > 1750 ? `${stored.length} secrets stored in ${secretDir()} (pio secrets for paths)` : line;
  }
  async function finish(remove, send) {
    if (!stored.length) return;
    let line = notice();
    try {
      await remove();
    } catch {
      line += ". Could not delete the original. Please delete it yourself.";
    }
    await send(line);
  }
  return { clean, file, notice, finish };
}
