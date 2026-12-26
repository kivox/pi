import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const bin = new URL("../bin/watch", import.meta.url).pathname;

test("watch alerts once when a target goes down and once when it returns", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "watch-"));
  let status = 200;
  const server = createServer((_, res) => res.writeHead(status).end());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fs.writeFileSync(join(dir, "watch.json"), JSON.stringify({ retryMs: 10, targets: [{ name: "svc", url: `http://127.0.0.1:${server.address().port}/` }] }));
  const env = { ...process.env, ORCHESTRA_HOME: dir, ORCH_STATE: join(dir, "state") };
  const sent = () => {
    const out = join(dir, "state", "outbox");
    return fs.existsSync(out)
      ? fs
          .readdirSync(out)
          .sort()
          .map((f) => JSON.parse(fs.readFileSync(join(out, f), "utf8")))
      : [];
  };
  try {
    await run(bin, { env });
    assert.equal(sent().length, 0);
    status = 503;
    await run(bin, { env });
    await run(bin, { env });
    assert.equal(sent().length, 1);
    assert.match(sent()[0].text, /^DOWN svc: HTTP 503/);
    assert.equal(sent()[0].mention, true); // a down endpoint needs the owner: it pings
    status = 200;
    await run(bin, { env });
    assert.equal(sent().length, 2);
    assert.match(sent()[1].text, /^UP svc/);
    assert.equal(sent()[1].mention, true); // so does its recovery
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
