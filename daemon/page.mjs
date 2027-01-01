// The board as a web page, on this machine only. GET renders; POST answers questions and manages failed outbox items.
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import { basename, join } from "node:path";
import { ago, COLUMNS, openBoard } from "../lib/board.mjs";
import { readJson, STATE } from "../lib/home.mjs";

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const CSS = `:root{color-scheme:light dark}body{font:15px/1.4 system-ui;margin:20px}main{display:grid;grid-template-columns:repeat(6,minmax(190px,1fr));gap:12px;overflow-x:auto}
h1{font-size:20px}h1 a{font-size:13px;font-weight:normal}h2{font-size:14px;margin:0 0 8px}h2 span,p{opacity:.65}section{background:color-mix(in srgb,CanvasText 5%,Canvas);border-radius:8px;padding:10px;align-self:start}
article{background:Canvas;border-radius:6px;padding:8px 10px;margin-bottom:8px}article.hot{outline:2px solid #d9534f}p{margin:4px 0 0;font-size:13px}li{margin:4px 0}
section.needs{margin-bottom:16px;border-left:4px solid #d9534f}section.needs li span{opacity:.65;font-size:13px}
div.acts{margin-top:2px}form.act{display:inline-block;margin:4px 4px 0 0}form.act button,form.act input{font:inherit;padding:2px 6px}form.act input[type=text]{width:16em;max-width:100%}`;

const KIND = { approval: "approval", question: "question", blocked: "blocked", stale: "stale lease", outbox: "failed outbox" };
const FORM_LIMIT = 64 * 1024;
const OUTBOX_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json\.failed$/;
const clip = (s, n = 400) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const tokenEqual = (a, b) => {
  if (!a || !b) return false;
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const fail = (status, message) => {
  const e = new Error(message);
  e.status = status;
  throw e;
};

export function render(core, { csrf = "" } = {}) {
  const board = openBoard({ me: "owner" });
  const cards = board.cards();
  board.close();
  const card = (x) =>
    `<article${x.prio === 1 ? ' class="hot"' : ""}><b>${esc(x.title)}</b><p>${esc(x.project)} &middot; #${x.id} &middot; ${ago(x.updated)}${x.waits.length ? ` &middot; after #${x.waits.join(", #")}` : ""}</p></article>`;
  const column = (col) => {
    const r = cards.filter((x) => x.col === col);
    return `<section><h2>${col[0].toUpperCase()}${col.slice(1)} <span>${r.length}</span></h2>${r.map(card).join("")}</section>`;
  };
  const who = core
    .names()
    .map((n) => {
      const l = core.isUp(n);
      return `${esc(n)} ${l ? (l.busy ? "working" : "idle") : "off"}`;
    })
    .join(" &middot; ");
  const needs = core.needsYou();
  const csrfField = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const form = (fields, label, title = "") =>
    `<form class="act" method="post" action="/">${csrfField}${fields}<button${title ? ` title="${esc(title)}"` : ""}>${esc(label)}</button></form>`;
  const actions = (x) => {
    if (x.kind === "approval" || x.kind === "question") {
      const idField = `<input type="hidden" name="action" value="answer"><input type="hidden" name="id" value="${esc(x.id)}">`;
      const options = (x.options ?? []).map((o, i) => form(`${idField}<input type="hidden" name="index" value="${i}">`, o)).join("");
      const typed = x.kind === "approval" ? "" : form(`${idField}<input type="text" name="text" placeholder="answer" size="18" autocomplete="off">`, "Answer");
      return options + typed;
    }
    if (x.kind === "outbox") {
      const fileField = `<input type="hidden" name="action" value="outbox"><input type="hidden" name="file" value="${esc(x.file)}">`;
      return (
        form(`${fileField}<input type="hidden" name="op" value="retry">`, "Retry") +
        form(`${fileField}<input type="hidden" name="op" value="stop">`, "Stop", "Stop retrying this message (kept on disk as .stopped)")
      );
    }
    return "";
  };
  const need = (x) => {
    const acts = actions(x);
    return `<li><b>${esc(KIND[x.kind] ?? x.kind)}</b> ${esc(x.agent ?? x.project ?? "")}${x.card !== undefined ? ` #${esc(x.card)}` : ""}: ${esc(clip(x.text))}${x.waits?.length ? ` <span>after #${esc(x.waits.join(", #"))}</span>` : ""}${x.claim ? ` <span>claimed by ${esc(x.claim)}</span>` : ""}${x.options?.length ? ` <span>${esc(x.options.join(" / "))}</span>` : ""}${x.tries ? ` <span>${esc(x.tries)} tries</span>` : ""} <span>${esc(ago(Math.floor((x.at ?? Date.now()) / 1000)))}</span>${acts ? `<div class="acts">${acts}</div>` : ""}</li>`;
  };
  // Auto-refresh only when there is no typed answer input to fill in, so typing is never lost.
  const hasTypedAnswer = needs.some((x) => x.kind === "question");
  return `<!doctype html><html lang="en"><meta charset="utf-8">${hasTypedAnswer ? "" : '<meta http-equiv="refresh" content="20">'}<meta name="viewport" content="width=device-width"><title>Orchestra board</title><style>${CSS}</style>
<h1>Orchestra board <a href="/">Refresh</a></h1><p>${who}${core.paused() ? " &middot; rounds paused" : ""}</p>
${needs.length ? `<section class="needs"><h2>Needs you <span>${needs.length}</span></h2><ul>${needs.map(need).join("")}</ul></section>` : ""}<main>${COLUMNS.map(column).join("")}</main></html>`;
}

function outboxAction(core, op, name) {
  if (!["retry", "stop"].includes(op)) fail(400, "unknown outbox action");
  if (!OUTBOX_FILE.test(name) || basename(name) !== name) fail(400, "bad outbox file");
  const dir = join(STATE, "outbox");
  const src = join(dir, name);
  let st;
  try {
    st = fs.lstatSync(src);
  } catch {
    fail(404, "outbox item not found");
  }
  if (!st.isFile()) fail(400, "outbox item is not a regular file");
  if (op === "stop") {
    const target = join(dir, name.replace(/\.failed$/, ".stopped"));
    if (fs.existsSync(target)) fail(409, "a stopped file with that name already exists");
    fs.renameSync(src, target);
    core.log("page", `stopped outbox ${name}`);
    return;
  }
  const item = readJson(src, null);
  if (!item || typeof item !== "object" || Array.isArray(item)) fail(400, "outbox item is not valid JSON");
  if (!core.names().includes(item.agent)) fail(400, "outbox item names an unknown orchestrator");
  const target = join(dir, name.replace(/\.failed$/, ""));
  if (fs.existsSync(target)) fail(409, "an outbox file with that name already exists");
  item.tries = 0;
  delete item.retryAt;
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(item, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.rmSync(src, { force: true });
  core.log("page", `retried outbox ${name}`);
}

async function act(core, form, csrf) {
  if (!tokenEqual(form.get("csrf"), csrf)) fail(403, "bad csrf token");
  const action = form.get("action");
  if (action === "answer") {
    const id = form.get("id") ?? "";
    if (!/^[a-z0-9]+$/.test(id)) fail(400, "bad question id");
    const index = form.get("index");
    let a;
    if (index !== null && index !== "") {
      if (!/^\d+$/.test(index)) fail(400, "bad option index");
      a = { index: Number(index) };
    } else {
      const text = form.get("text") ?? "";
      if (!text.trim()) fail(400, "answer is empty");
      a = { text };
    }
    const result = String(await core.answer(id, a, "web"));
    if (result.startsWith("Already answered")) fail(409, result);
    if (result.startsWith("That question no longer exists")) fail(404, result);
    if (!result.startsWith("Sent to ")) fail(400, result);
    core.log("page", `answered question ${id} from web`);
    return;
  }
  if (action === "outbox") {
    outboxAction(core, form.get("op"), form.get("file") ?? "");
    return;
  }
  fail(400, "unknown action");
}

export function servePage(core, port = 41242) {
  const csrf = randomBytes(32).toString("hex");
  const allowedHosts = () => {
    const a = server.address();
    const p = a && typeof a === "object" ? a.port : port;
    return [`127.0.0.1:${p}`, `localhost:${p}`];
  };
  const allowedOrigins = () => allowedHosts().map((h) => `http://${h}`);
  const server = http.createServer((q, s) => {
    if (!allowedHosts().includes(q.headers.host) || q.url !== "/") return s.writeHead(404).end();
    if (q.method === "GET") {
      try {
        s.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          "x-frame-options": "DENY",
        }).end(render(core, { csrf }));
      } catch (e) {
        core.log("page", e.message);
        s.end();
      }
      return;
    }
    if (q.method !== "POST") return s.writeHead(405, { allow: "GET, POST" }).end();
    const origin = q.headers.origin;
    if (!origin || !allowedOrigins().includes(origin)) return s.writeHead(403).end("bad origin");
    const site = q.headers["sec-fetch-site"];
    if (site && site !== "same-origin") return s.writeHead(403).end("bad fetch site");
    const type = String(q.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return s.writeHead(415).end("expected a form");
    const declared = Number(q.headers["content-length"]);
    if (Number.isFinite(declared) && declared > FORM_LIMIT) return s.writeHead(413).end("form too large");
    void (async () => {
      try {
        let size = 0;
        const chunks = [];
        for await (const chunk of q) {
          size += chunk.length;
          if (size > FORM_LIMIT) fail(413, "form too large");
          chunks.push(chunk);
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        await act(core, form, csrf);
        s.writeHead(303, { location: "/" }).end();
      } catch (e) {
        const status = Number.isInteger(e.status) ? e.status : 400;
        core.log("page", `action failed (${status}): ${e.message}`);
        s.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(e.message);
      }
    })();
  });
  server.on("error", (e) => core.log("page", e.message));
  return server.listen(port, "127.0.0.1");
}
