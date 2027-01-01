// The board as a web page, on this machine only and read-only.
import http from "node:http";
import { ago, COLUMNS, openBoard } from "../lib/board.mjs";

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const CSS = `:root{color-scheme:light dark}body{font:15px/1.4 system-ui;margin:20px}main{display:grid;grid-template-columns:repeat(6,minmax(190px,1fr));gap:12px;overflow-x:auto}
h1{font-size:20px}h2{font-size:14px;margin:0 0 8px}h2 span,p{opacity:.65}section{background:color-mix(in srgb,CanvasText 5%,Canvas);border-radius:8px;padding:10px;align-self:start}
article{background:Canvas;border-radius:6px;padding:8px 10px;margin-bottom:8px}article.hot{outline:2px solid #d9534f}p{margin:4px 0 0;font-size:13px}li{margin:4px 0}
section.needs{margin-bottom:16px;border-left:4px solid #d9534f}section.needs li span{opacity:.65;font-size:13px}`;

const KIND = { approval: "approval", question: "question", blocked: "blocked", stale: "stale lease", outbox: "failed outbox" };
const clip = (s, n = 400) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function render(core) {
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
  const need = (x) =>
    `<li><b>${esc(KIND[x.kind] ?? x.kind)}</b> ${esc(x.agent ?? x.project ?? "")}${x.card !== undefined ? ` #${esc(x.card)}` : ""}: ${esc(clip(x.text))}${x.waits?.length ? ` <span>after #${esc(x.waits.join(", #"))}</span>` : ""}${x.claim ? ` <span>claimed by ${esc(x.claim)}</span>` : ""}${x.options?.length ? ` <span>${esc(x.options.join(" / "))}</span>` : ""}${x.tries ? ` <span>${esc(x.tries)} tries</span>` : ""} <span>${esc(ago(Math.floor((x.at ?? Date.now()) / 1000)))}</span></li>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="20"><meta name="viewport" content="width=device-width"><title>Orchestra board</title><style>${CSS}</style>
<h1>Orchestra board</h1><p>${who}${core.paused() ? " &middot; rounds paused" : ""}</p>
${needs.length ? `<section class="needs"><h2>Needs you <span>${needs.length}</span></h2><ul>${needs.map(need).join("")}</ul></section>` : ""}<main>${COLUMNS.map(column).join("")}</main></html>`;
}

export function servePage(core, port = 41242) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]; // stops other web pages from reaching it by DNS rebinding
  return http
    .createServer((q, s) => {
      if (!hosts.includes(q.headers.host) || q.method !== "GET" || q.url !== "/") return s.writeHead(404).end();
      try {
        s.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" }).end(
          render(core),
        );
      } catch (e) {
        core.log("page", e.message);
        s.end();
      }
    })
    .on("error", (e) => core.log("page", e.message))
    .listen(port, "127.0.0.1");
}
