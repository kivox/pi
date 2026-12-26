import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export const STATE = process.env.ORCH_STATE ?? join(homedir(), ".local/state/orchestra");

export const ensure = (...parts) => {
  const dir = join(STATE, ...parts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
