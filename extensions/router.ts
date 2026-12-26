// auto/* virtual models: ordered chains with failover. Cooldowns live in one file per model under
// STATE/cool, so all orchestrators, subagents and the availability timer share them.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { HOME, STATE } from "../lib/home.mjs";
import { appendLedger } from "../lib/ledger.mjs";

type State = { key: string; rank: number };
const ROUTES = join(HOME, "routes.json");
const COOL = join(STATE, "cool");
const file = (key: string) => join(COOL, `model__${key.replace(/[^\w.-]/g, "_")}.json`);
const now = () => Math.floor(Date.now() / 1000);
const split = (key: string): [string, string] => [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];

function parked(key: string): number {
  try {
    const c = JSON.parse(fs.readFileSync(file(key), "utf8"));
    return c.until > now() ? c.until : 0;
  } catch {
    return 0;
  }
}
const QUOTA = /insufficient|budget|balance|credit|weekly|monthly|usage.?limit|quota|allowance|key limit|limit exceeded \(total|out of .{0,12}funds|1308/i;
const GONE = /\b(401|403|404|410)\b|model .{0,50}(?:not found|no longer available|not available)|not entitled|reached its end|DEGRADED|unauthori/i;
// A provider's own per-account concurrency cap ('Concurrency limit reached: 3 of 3 requests running')
// frees up in seconds: a tiny park so the next call tries the next model, and not the hour a generic
// "limit" word would otherwise earn.
const CONCURRENCY = /concurrency (?:limit|cap)|too many concurrent|already .{0,20}running/i;
// Seconds to leave a model alone after an error; the gateway's own hint wins.
function pause(err: string): number {
  const ms = /retryAfterMs"?\s*[:=]\s*(\d+)/.exec(err);
  if (ms) return Math.max(20, Math.min(7 * 86400, +ms[1] / 1000));
  const s = /retry_after"?\s*[:=]\s*(\d+)/i.exec(err);
  if (s) return Math.max(20, Math.min(21600, +s[1]));
  if (CONCURRENCY.test(err)) return 15;
  return QUOTA.test(err) ? 3600 : GONE.test(err) ? 1800 : 60;
}
// A spent plan stays spent until it resets. "avail" and "seat" record that time per seat; do not retry the plan before it.
// routes.json "seats" maps a provider name to its seat where the two differ.
function seatReset(provider: string): number {
  try {
    const seat = { "opencode-go": "opencode", ...JSON.parse(fs.readFileSync(ROUTES, "utf8")).seats }[provider] ?? provider;
    return Number(JSON.parse(fs.readFileSync(join(COOL, `${String(seat).replace(/[^\w.-]/g, "_")}.json`), "utf8")).until) || 0;
  } catch {
    return 0;
  }
}
let n = 0;
function park(key: string, err: string) {
  try {
    fs.mkdirSync(COOL, { recursive: true, mode: 0o700 });
    let old: { until?: number; fails?: number } = {};
    try {
      old = JSON.parse(fs.readFileSync(file(key), "utf8"));
    } catch {}
    // a short pause never replaces a longer one
    const until = Math.max(old.until ?? 0, now() + Math.round(pause(err)), QUOTA.test(err) ? seatReset(split(key)[0]) : 0);
    const t = `${file(key)}.${process.pid}.${n++}.tmp`;
    fs.writeFileSync(t, JSON.stringify({ model: key, until, reason: err.slice(0, 200), at: now(), fails: old.fails }), { mode: 0o600 });
    fs.renameSync(t, file(key));
  } catch {}
}
const sizeOf = (messages: readonly unknown[]) => {
  try {
    return Math.ceil(JSON.stringify(messages, (k, v) => (k === "data" && typeof v === "string" ? "" : v)).length / 3.6);
  } catch {
    return 0;
  }
};

// The first `k` models of a route are equals from different vendors. Each session starts at its own one, so parallel agents
// use many models and rate limits at once instead of queueing for the same one.
function spread(chain: string[], k = 0, id: string) {
  if (k < 2 || !id) return chain;
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const n = Math.min(k, chain.length),
    i = h % n;
  return [...chain.slice(i, n), ...chain.slice(0, i), ...chain.slice(n)];
}

async function pick(chain: string[], request: ModelRouteRequest<State>, ctx: ExtensionContext) {
  const failed = request.failed && `${request.failed.model.provider}/${request.failed.model.id}`;
  const need = sizeOf(request.messages) * 1.1 + 12000;
  const usable = chain
    .map((key, rank) => ({ key, rank, model: ctx.modelRegistry.find(...split(key)) }))
    .filter((c) => c.model && ctx.modelRegistry.hasConfiguredAuth(c.model) && (c.model.contextWindow ?? 0) >= need);
  const fit = usable.filter((c) => c.key !== failed);
  if (!fit.length && !usable.length) throw new Error(`no signed-in model in this route fits ${Math.round(need / 1000)}k tokens`);
  const healthy = fit.filter((c) => !parked(c.key));
  // Nothing healthy: wait for a model that is back within two minutes, otherwise say when, instead of hammering a spent account.
  if (!healthy.length) {
    const next = [...(fit.length ? fit : usable)].sort((a, b) => parked(a.key) - parked(b.key))[0];
    const until = parked(next.key);
    if (until > now() + 120)
      throw new Error(
        `every model in this route is out of quota or failing; ${next.key} is the first back, at ${new Date(until * 1000).toISOString().slice(0, 16)}Z. Run "avail" for details.`,
      );
    if (until) {
      await sleep(until * 1000 - Date.now(), undefined, { signal: request.signal });
      return pick(chain, request, ctx);
    }
    return next;
  }
  const best = healthy[0];
  const prev = request.previous && `${request.previous.model.provider}/${request.previous.model.id}`;
  const sticky = healthy.find((c) => c.key === (request.state?.key ?? prev));
  // Stay on the model that has the prompt cache — but never forever: at a new user turn a clearly stronger
  // model that is healthy again wins, whatever the context size. Otherwise a session that fell to a small
  // model during an outage would stay there for good.
  if (sticky && request.reason !== "retry" && !(request.reason === "user" && best.rank < sticky.rank)) return sticky;
  return best;
}

const reasons = { quota: "is out of allowance", unavailable: "is unavailable", concurrency: "is at its concurrency cap", transient: "is failing" };
const classify = (err: string): keyof typeof reasons =>
  QUOTA.test(err) ? "quota" : GONE.test(err) ? "unavailable" : CONCURRENCY.test(err) ? "concurrency" : "transient";

export default function (pi: ExtensionAPI) {
  type Routes = { routes: Record<string, { name: string; models: string[]; spread?: number; contextWindow?: number }> };
  const failures = new WeakMap<object, { id: string; errorClass: keyof typeof reasons }>();
  let cfg: Routes;
  try {
    cfg = JSON.parse(fs.readFileSync(ROUTES, "utf8"));
  } catch {
    return;
  } // no routes.json: pi works as usual
  // "@free" in a chain stands for the whole tested free list.
  for (const r of Object.values(cfg.routes)) r.models = [...new Set(r.models.flatMap((m) => (m === "@free" ? (cfg.routes.free?.models ?? []) : [m])))];
  for (const [id, r] of Object.entries(cfg.routes)) {
    pi.registerVirtualModel<State>({
      provider: "auto",
      id,
      name: r.name,
      thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
      contextWindow: r.contextWindow ?? 272_000,
      maxTokens: 64_000,
      async route(request, ctx) {
        const c = await pick(
          spread(
            r.models.filter((k) => {
              const m = ctx.modelRegistry.find(...split(k));
              return m && ctx.modelRegistry.hasConfiguredAuth(m);
            }),
            r.spread,
            ctx.sessionManager?.getSessionId?.() ?? "",
          ),
          request,
          ctx,
        );
        const failed = request.failed;
        if (failed?.message && request.reason === "retry" && c.key !== `${failed.model.provider}/${failed.model.id}`) {
          const failure = failures.get(failed.message) ?? { id: randomUUID(), errorClass: classify(failed.message.errorMessage ?? "") };
          failures.set(failed.message, failure);
          appendLedger({
            kind: "turn",
            source: "failover",
            source_id: failed.message.responseId ? `${failed.model.provider}:${failed.message.responseId}` : failure.id,
            session: ctx.sessionManager?.getSessionId(),
            actor: process.env.ORCH_AGENT ?? "owner",
            provider: failed.model.provider,
            model: failed.model.id,
            meta: { errorClass: failure.errorClass },
          });
        }
        const same = request.state?.key === c.key;
        return {
          model: c.model!,
          thinkingLevel: request.thinkingLevel,
          ...(same || request.reason === "direct" ? {} : { state: { key: c.key, rank: c.rank } }),
        };
      },
    });
  }
  // Record failures for everyone, and let Pi retry quota errors it would treat as final: the retry goes to the next model.
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (
      m.role !== "assistant" ||
      m.stopReason !== "error" ||
      !m.errorMessage ||
      (/context|too long|maximum.{0,20}tokens/i.test(m.errorMessage) && !/\b(429|50\d)\b/.test(m.errorMessage))
    )
      return;
    if (/abort/i.test(m.errorMessage)) return;
    const key = `${m.provider}/${m.model}`,
      err = m.errorMessage;
    if (/\b400\b/.test(err) && !QUOTA.test(err)) return;
    if (
      !QUOTA.test(err) &&
      !GONE.test(err) &&
      !CONCURRENCY.test(err) &&
      !/\b(408|429|5\d\d)\b|timeout|timed out|overloaded|ECONNRESET|fetch failed|rate limit/i.test(err)
    )
      return;
    park(key, err);
    if (ctx.model?.provider !== "auto") return;
    // Pi treats some quota wording as final. Send a neutral text so it retries, which goes to the next model. The original is in the cooldown file.
    const failure = failures.get(m) ?? { id: randomUUID(), errorClass: classify(err) };
    const why = reasons[failure.errorClass];
    const message = { ...m, errorMessage: `provider returned error: ${key} ${why}` };
    failures.set(m, failure);
    failures.set(message, failure);
    return { message };
  });
  // The gateway keeps a conversation on one seat, and so on one prompt cache, by this header.
  pi.on("before_provider_headers", (event, ctx) => {
    if (ctx.model?.provider === "auto" || ctx.model?.provider?.startsWith("acumen")) event.headers["X-Opencode-Session"] ??= ctx.sessionManager.getSessionId();
  });
}
