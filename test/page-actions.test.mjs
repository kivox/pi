// daemon/page.mjs POST actions: CSRF/origin/host rejection, question answers, failed outbox retry/stop.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "page-actions-"));
const home = join(root, "home");
const state = join(root, "state");
process.env.ORCHESTRA_HOME = home;
process.env.ORCH_STATE = state;
mkdirSync(join(state, "live"), { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(home, "projects.json"), JSON.stringify({ orchestrators: { hq: {}, app: {} } }));
for (const n of ["hq", "app"]) writeFileSync(join(state, "live", `${n}.json`), JSON.stringify({ up: true, busy: false, pid: process.pid, at: Date.now() }));

const { createCore } = await import("../daemon/core.mjs");
const { servePage } = await import("../daemon/page.mjs");

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v));
const inbox = (n) =>
  readdirSync(join(state, "inbox", n))
    .sort()
    .map((f) => readJson(join(state, "inbox", n, f)));

test("POST actions need host, origin and csrf; answers and failed outbox actions work", async () => {
  const core = createCore();
  const now = Date.now();
  writeJson(join(state, "questions", "a1.json"), {
    id: "a1",
    agent: "app",
    question: "Deploy v2?",
    options: ["Approve once", "Always allow", "No"],
    approve: true,
    at: now - 1000,
    refs: {},
  });
  writeJson(join(state, "questions", "q1.json"), {
    id: "q1",
    agent: "app",
    question: "Which color?",
    options: ["red", "blue"],
    approve: false,
    at: now - 2000,
    refs: {},
  });
  writeJson(join(state, "questions", "q2.json"), {
    id: "q2",
    agent: "hq",
    question: "Anything else?",
    options: ["Yes", "No"],
    approve: false,
    at: now - 3000,
    refs: {},
  });
  writeJson(join(state, "outbox", "100-1-0.json.failed"), { kind: "say", agent: "app", text: "retry me", tries: 5, retryAt: now + 100000 });
  writeJson(join(state, "outbox", "200-1-1.json.failed"), { kind: "say", agent: "app", text: "stop me", tries: 5 });

  const server = servePage(core, 0);
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const request = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on("error", reject);
      if (body !== undefined) r.write(body);
      r.end();
    });
  const post = (fields, { origin = base, headers = {}, rawBody } = {}) => {
    const h = { "content-type": "application/x-www-form-urlencoded", ...headers };
    if (origin !== null) h.origin = origin;
    return request("POST", "/", { headers: h, body: rawBody ?? new URLSearchParams(fields).toString() });
  };

  try {
    const page = await request("GET", "/");
    assert.equal(page.status, 200);
    const csrf = page.body.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    assert.ok(csrf, "page embeds a csrf token");
    assert.ok(page.body.includes('name="action" value="answer"'));
    assert.ok(page.body.includes('name="action" value="outbox"'));
    assert.ok(!page.body.includes('http-equiv="refresh"'), "no auto-refresh while a typed answer form is present");
    assert.ok(page.body.includes('<a href="/">Refresh</a>'));
    assert.equal(page.headers["cache-control"], "no-store");
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(page.headers["x-frame-options"], "DENY");

    assert.equal((await request("GET", "/", { headers: { Host: "evil.test" } })).status, 404);
    assert.equal((await request("GET", "/other")).status, 404);
    assert.equal((await request("PUT", "/")).status, 405);

    const before = readJson(join(state, "questions", "a1.json"));
    assert.equal(before.answer, undefined);
    const good = { csrf, action: "answer", id: "a1", index: "0" };

    assert.equal((await post(good, { origin: null })).status, 403, "missing origin is rejected");
    assert.equal((await post(good, { origin: "http://evil.test" })).status, 403, "foreign origin is rejected");
    assert.equal((await post(good, { origin: "null" })).status, 403, "null origin is rejected");
    assert.equal((await post(good, { headers: { Host: "evil.test" } })).status, 404, "foreign host is rejected");
    assert.equal((await post({ ...good, csrf: undefined })).status, 403, "missing csrf is rejected");
    assert.equal((await post({ ...good, csrf: "0".repeat(64) })).status, 403, "wrong csrf is rejected");
    assert.equal((await post(good, { headers: { "content-type": "text/plain" } })).status, 415, "non-form body is rejected");
    assert.equal((await post(good, { headers: { "sec-fetch-site": "cross-site" } })).status, 403, "cross-site fetch metadata is rejected");
    assert.equal((await post({ ...good, action: "delete" })).status, 400, "unknown action is rejected");
    const big = new URLSearchParams({ csrf, action: "answer", id: "q1", text: "x".repeat(70000) }).toString();
    assert.equal(
      (
        await request("POST", "/", {
          headers: { origin: base, "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(big)) },
          body: big,
        })
      ).status,
      413,
      "oversized form is rejected",
    );
    assert.equal(readJson(join(state, "questions", "a1.json")).answer, undefined, "rejected posts mutate nothing");
    assert.ok(existsSync(join(state, "outbox", "100-1-0.json.failed")));
    assert.ok(existsSync(join(state, "outbox", "200-1-1.json.failed")));

    // A standing approval sent from the page is the real button path: writes the mandate.
    let r = await post({ csrf, action: "answer", id: "a1", index: "1" });
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, "/");
    assert.equal(readJson(join(state, "questions", "a1.json")).answer, "Always allow");
    assert.match(readFileSync(join(home, "MANDATES.md"), "utf8"), /app: Deploy v2\?/);
    assert.ok(inbox("app").some((m) => m.text.includes("[The owner answered your question a1]") && m.text.includes("Answer: Always allow")));
    assert.equal((await post({ csrf, action: "answer", id: "a1", index: "0" })).status, 409, "already-answered question is 409");
    assert.equal((await post({ csrf, action: "answer", id: "zzzz", text: "no" })).status, 404, "missing question is 404");

    // Plain question by option and by typed answer.
    r = await post({ csrf, action: "answer", id: "q1", index: "0" });
    assert.equal(r.status, 303);
    assert.equal(readJson(join(state, "questions", "q1.json")).answer, "red");
    r = await post({ csrf, action: "answer", id: "q2", text: "custom answer" });
    assert.equal(r.status, 303);
    assert.equal(readJson(join(state, "questions", "q2.json")).answer, "custom answer");
    assert.ok(inbox("hq").some((m) => m.text.includes("Answer: custom answer")));

    // Retry moves the failed item back into the outbox with fresh tries.
    r = await post({ csrf, action: "outbox", op: "retry", file: "100-1-0.json.failed" });
    assert.equal(r.status, 303);
    assert.ok(!existsSync(join(state, "outbox", "100-1-0.json.failed")));
    const retried = readJson(join(state, "outbox", "100-1-0.json"));
    assert.equal(retried.tries, 0);
    assert.equal(retried.retryAt, undefined);
    assert.equal(retried.text, "retry me");

    // Stop moves the failed item aside without deleting it.
    r = await post({ csrf, action: "outbox", op: "stop", file: "200-1-1.json.failed" });
    assert.equal(r.status, 303);
    assert.ok(!existsSync(join(state, "outbox", "200-1-1.json.failed")));
    assert.equal(readJson(join(state, "outbox", "200-1-1.json.stopped")).text, "stop me");

    // Bad outbox names are rejected and leave the filesystem alone.
    assert.equal((await post({ csrf, action: "outbox", op: "retry", file: "../questions/a1.json.failed" })).status, 400);
    assert.equal((await post({ csrf, action: "outbox", op: "retry", file: "100-1-0.json" })).status, 400);
    assert.equal((await post({ csrf, action: "outbox", op: "retry", file: "999-1-0.json.failed" })).status, 404);
    assert.equal((await post({ csrf, action: "outbox", op: "stop", file: "200-1-1.json.stopped" })).status, 400);
    writeJson(join(state, "outbox", "300-1-2.json.failed"), { kind: "say", agent: "ghost", text: "ghost" });
    assert.equal((await post({ csrf, action: "outbox", op: "retry", file: "300-1-2.json.failed" })).status, 400, "unknown-agent outbox item is rejected");
    assert.ok(existsSync(join(state, "outbox", "300-1-2.json.failed")));
    rmSync(join(state, "outbox", "300-1-2.json.failed"));
    assert.equal(readJson(join(state, "questions", "a1.json")).answer, "Always allow");
    assert.equal(core.needsYou().filter((x) => x.kind === "outbox").length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
