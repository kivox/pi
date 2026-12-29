// auto/* virtual models: ordered chains with failover. Cooldowns live in one file per model under
// STATE/cool, so all orchestrators, subagents and the availability timer share them.
import * as fs from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { HOME, names, STATE, toOutbox, whoami, writeJson } from "../lib/home.mjs";
import { busy, caps, learnCap, mine } from "../lib/inflight.mjs";
import { resetFrom, scheduleReset, sourceFrom, windowFrom } from "../lib/reset.mjs";

type State = { key: string; rank: number };
// A registry model (find() yields undefined for an unknown or signed-out key) and a routed chain entry.
type RegistryModel = NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>>;
type Candidate = { key: string; rank: number; model: RegistryModel };
const ROUTES = join(HOME, "routes.json");
const COOL = join(STATE, "cool");
// Requests in flight per process (see lib/inflight.mjs) and the provider caps we have learned.
const INFLIGHT = join(STATE, "inflight");
const CAPFILE = join(STATE, "caps.json");
// Hard spend guard (owner decision: no metered spend without approval).
// Metered models are refused unless listed with a daily USD cap in STATE/metered-allow.json.
// A provider absent from routes.json "plans" counts as metered (unknown price → metered).
const ALLOWFILE = join(STATE, "metered-allow.json");
const SPENDFILE = join(STATE, "spend.json");
const REFUSALFILE = join(STATE, "spend-refusals.jsonl");
const ROUTCFG = (() => {
  try {
    return JSON.parse(fs.readFileSync(ROUTES, "utf8"));
  } catch {
    return {};
  }
})();
const PLANS = ROUTCFG.plans ?? {};
// USD/day hard cap for all metered models combined; routes.json "spendCapUsd" overrides.
// Non-numeric (incl. boolean true, string "abc") -> fail closed at 0: refuse all metered
// spend until the owner sets a valid cap. JSON booleans are not numbers; env strings parse.
const parseCap = (v: unknown): number => {
  const n = Number(v);
  if (typeof v === "string" && Number.isFinite(n) && n >= 0) return n;
  if (typeof v === "number" && Number.isFinite(n) && n >= 0) return n;
  return -1;
};
const CAP = (() => {
  const routesCap = ROUTCFG.spendCapUsd;
  if (routesCap !== undefined) {
    const n = parseCap(routesCap);
    return Math.max(n, 0); // present: valid -> use it; invalid (boolean, "abc") -> fail closed at 0
  }
  const fromEnv = parseCap(process.env.SPEND_CAP_USD ?? 10);
  return Math.max(fromEnv, 0);
})();
// Owner-approved metered models: [{ key: "provider/model", capUsd?: number }]. Read fresh each call so edits take effect without a restart.
const allowList = (): Map<string, { capUsd?: number }> => {
  const m = new Map<string, { capUsd?: number }>();
  try {
    for (const e of JSON.parse(fs.readFileSync(ALLOWFILE, "utf8")) ?? []) {
      if (e && typeof e === "object" && e.key) m.set(String(e.key), e as { capUsd?: number });
    }
  } catch {}
  return m;
};
const isMetered = (key: string): boolean => {
  const plan = PLANS[split(key)[0]];
  return plan !== "plan" && plan !== "free"; // "metered", or anything unknown incl. a missing price
};
const today = (): string => new Date().toISOString().slice(0, 10);
// Estimate of this routed call's metered spend (USD). Unknown/unparseable price -> NaN: the model
// is metered but cannot be accounted for, so callers must refuse rather than spend $0.
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Reject pattern-matching-only dates like "2026-00-00" that pass DAY_RE but are not real
// calendar dates — they must fail closed, never reset spend to $0.
const isValidCalendarDate = (day: string): boolean => {
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
};
const isFiniteSpend = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const meterCost = (cost: { input?: number; output?: number } | undefined, inputTokens: number, maxOutTokens: number): number => {
  // Reject missing, null, empty-string, boolean and string rates: a metered model with an
  // unparseable price must be refused, not priced at $0.
  if (!cost || typeof cost.input !== "number" || typeof cost.output !== "number") return NaN;
  const inRate = cost.input;
  const outRate = cost.output;
  if (!Number.isFinite(inRate) || !Number.isFinite(outRate) || inRate < 0 || outRate < 0) return NaN;
  // A metered model with both rates zero is an unknown price, not a free model: pi fills
  // missing costs with { input: 0, output: 0 } (provider-composer.js), so a zero-cost metered
  // model would bypass every cap check. Truly free models belong under plans: "free".
  if (inRate + outRate <= 0) return NaN;
  // Reserve the output at maxOutTokens (the model's maxTokens when known), not at the input
  // estimate: no caller limit below maxTokens, so a response may return far more output
  // tokens than the prompt had input tokens. An output==input estimate under-counts spend
  // and can let the cap be exceeded several times over.
  const out = maxOutTokens;
  return Math.max(0, (inRate * inputTokens + outRate * out) / 1e6);
};
// The output-token count to reserve for a model: its maxTokens when the registry model has
// one, otherwise the input estimate (models without a maxTokens keep the old
// input==output estimate).
const maxOutputTokens = (m: RegistryModel | undefined, inputTokens: number): number => {
  const t = m ? (m as { maxTokens?: unknown }).maxTokens : undefined;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : inputTokens;
};
type SpendState = { day: string; usd: number; byModel: Record<string, number>; cappedAt?: string; cappedModels?: Record<string, string> };
const readSpend = (): SpendState => {
  let raw: string;
  try {
    raw = fs.readFileSync(SPENDFILE, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { day: today(), usd: 0, byModel: {} };
    // EACCES/EISDIR/EIO/...: we cannot trust the state -> fail closed
    throw e;
  }
  try {
    const s = JSON.parse(raw);
    // Fail closed on any shape problem: missing day, non-string day, future day, non-object,
    // non-numeric usd, or non-plain-object byModel. Never reset corrupt state to $0.
    if (s && typeof s === "object" && !Array.isArray(s) && typeof s.day === "string" && DAY_RE.test(s.day) && isValidCalendarDate(s.day) && s.day <= today()) {
      // Validate the ENTIRE record BEFORE the UTC rollover: a file with a valid date but any
      // corrupt figure (usd, byModel shape, or an individual byModel value) is corrupt state and
      // must fail closed, never reset to $0 — the rollover only resets *settled, valid* days.
      if (!isFiniteSpend(s.usd) || !isPlainObject(s.byModel)) {
        return { day: today(), usd: CAP, byModel: {} }; // fail closed, no cappedAt so the owner alert fires
      }
      const byModel: Record<string, number> = {};
      for (const [k, v] of Object.entries(s.byModel)) {
        if (!isFiniteSpend(v)) return { day: today(), usd: CAP, byModel: {} }; // fail closed
        byModel[k] = v;
      }
      if (s.day < today()) {
        // a spend file from an earlier UTC day with fully valid figures: settled, start fresh
        return { day: today(), usd: 0, byModel: {} };
      }
      // s.day === today(): the whole record passed validation
      return {
        day: s.day,
        usd: s.usd,
        byModel,
        cappedAt: s.cappedAt,
        cappedModels: isPlainObject(s.cappedModels) ? (s.cappedModels as Record<string, string>) : undefined,
      };
    }
    // present but shapeless, future-dated, or corrupt: fail closed so no metered call runs unaccounted
    return { day: today(), usd: CAP, byModel: {} }; // fail closed, no cappedAt so the owner alert fires
  } catch {}
  // Reached when JSON.parse threw (caught above): fail closed so no metered call runs unaccounted.
  return { day: today(), usd: CAP, byModel: {} };
};
const writeSpend = (s: SpendState): boolean => {
  try {
    writeJson(SPENDFILE, s);
    return true;
  } catch {
    return false;
  }
};
const logRefusal = (key: string, reason: string, est: number): void => {
  try {
    fs.appendFileSync(REFUSALFILE, `${JSON.stringify({ at: now(), model: key, reason, estUsd: +est.toFixed(6) })}\n`, { mode: 0o600 });
  } catch {}
};
// Park every physical model of a provider so no session slips through on a sibling.
const parkProvider = (provider: string, err: string, ctx: ExtensionContext): void => {
  try {
    // ctx.modelRegistry is the ModelRegistry facade, which exposes getAvailable(). The internal
    // runtime's getAvailableSnapshot() is NOT on the facade — calling it returned undefined and
    // silently parked NOTHING in the real runtime (the test mocks masked this by stubbing
    // getAvailableSnapshot directly). Use the typed method the facade actually exposes.
    const models = ctx.modelRegistry.getAvailable() as readonly { provider: string; id: string }[];
    for (const mm of models) {
      if (mm.provider === provider) park(`${mm.provider}/${mm.id}`, err);
    }
  } catch {}
};
const SPENDLOCKFILE = join(STATE, "spend.lock");
// Serialize the check-then-write on SPENDFILE across every pi instance/process sharing STATE,
// so two concurrent route calls cannot both observe headroom and spend it (lost update / TOCTOU).
// An O_EXCL lockfile is held for the whole check-then-write and released (file unlinked) even if
// fn throws; failure to acquire within 5 s fails closed instead of spending unaccounted.
const withSpendLock = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const deadline = Date.now() + 5000;
  let fd: number | undefined;
  for (;;) {
    try {
      fd = fs.openSync(SPENDLOCKFILE, "wx");
      try {
        fs.writeSync(fd, String(process.pid));
      } catch {}
      break;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw err;
      // No stale-lock recovery: if the lock is held, wait for the timeout and fail closed.
      // Stale locks (process crashed while holding) will cause a 5-second timeout, which is
      // acceptable because: (1) crashes are rare, (2) failing closed is the safe behavior,
      // (3) the owner can manually clear the lock if needed. Attempting recovery introduces
      // TOCTOU races (two waiters can race on the same stale lock and both steal it).
      if (Date.now() >= deadline)
        throw new Error(
          `could not acquire spend lock ${SPENDLOCKFILE}; spending stopped (a stale lock from a crashed process blocks metered spend until removed)`,
        );
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(SPENDLOCKFILE);
    } catch {}
  }
};

// The best pool member that can still afford this call: a non-metered model, or an
// allowlisted metered model under both its entry cap and the daily cap, priced at `need`.
const effCapFor = (e: { capUsd?: number } | undefined, cap: number): number => {
  // A finite numeric capUsd is validated: negative -> 0 (the smallest cap, so no spend is
  // allowed under that entry). Non-numeric (absent, "abc", boolean) -> the global cap.
  if (e && typeof e.capUsd === "number" && Number.isFinite(e.capUsd)) return Math.max(0, e.capUsd);
  return cap;
};
const affordableFallback = (
  pool: Candidate[],
  need: number,
  sp: { day: string; usd: number; byModel: Record<string, number> },
  allowed: Map<string, { capUsd?: number }>,
  cap: number,
): Candidate | undefined =>
  pool.find((c) => {
    // Refuse anything parked: refuseMetered parks the whole refused provider before calling this,
    // so a sibling of the refused provider must NOT be selectable as the fallback (the pool was
    // built before the park). Without this check the fallback routes straight through a model the
    // guard just parked until midnight, violating the provider-wide park contract.
    if (parked(c.key)) return false;
    if (!isMetered(c.key)) return true;
    const e = allowed.get(c.key);
    if (!e) return false;
    const m = meterCost(c.model.cost, need, maxOutputTokens(c.model, need));
    // unknown/unparseable price: cannot account for it, so it is not an affordable fallback
    if (!Number.isFinite(m)) return false;
    // validate the per-entry cap the same way spendGuard does: a non-numeric capUsd fails closed to the global cap, a negative one to 0
    return sp.usd + m <= cap && (sp.byModel[c.key] ?? 0) + m <= effCapFor(e, cap);
  });

// Refuse a capped metered model: park the whole provider until midnight UTC, log the refusal
// with the estimated spend, tell the owner once per day, then fall back to the best affordable
// model in the pool or stop the route when every model is metered and refused.
const refuseMetered = (
  ctx: ExtensionContext,
  candidate: Candidate,
  est: number,
  entry: { capUsd?: number },
  allowed: Map<string, { capUsd?: number }>,
  pool: Candidate[],
  need: number,
  untilMidnight: number,
  message: string,
  reason = "cap-reached",
  notified?: { cap: number; scope: "daily" | "per-model"; model?: string },
): Candidate => {
  const refusedProvider = split(candidate.key)[0];
  parkProvider(refusedProvider, `until ${untilMidnight} UTC ${message}`, ctx);
  logRefusal(candidate.key, reason, est);
  // Report the effective cap that was breached, never a raw invalid value like "abc".
  if (reason === "cap-reached") {
    const n = notified ?? { cap: effCapFor(entry, CAP), scope: "daily" as const };
    notifyCapReached(n.cap, n.scope, n.model);
  }
  // Exclude the refused provider explicitly (defence in depth): even if a cooldown write failed,
  // a sibling of the refused provider must not be selectable. affordableFallback also skips parked
  // models, but that relies on the park having been written; this does not.
  const fallbackPool = pool.filter((c) => split(c.key)[0] !== refusedProvider);
  const fallback = affordableFallback(fallbackPool, need, readSpend(), allowed, CAP);
  if (!fallback) throw new Error(`${message}; every model in this route is metered and refused; metered providers are refused until tomorrow 00:00 UTC`);
  return { ...fallback, rank: pool.findIndex((c) => c.key === fallback.key) };
};
// Count a metered fallback's own estimate live under the spend lock, so the next call sees it.
// Only metered models draw on the caps: an unmetered fallback must not eat the global metered budget.
const accountFallbackSpend = (fallback: Candidate, need: number): void => {
  if (!isMetered(fallback.key)) return;
  const fest = meterCost(fallback.model.cost, need, maxOutputTokens(fallback.model, need));
  const s = readSpend();
  if (s.usd + fest > CAP) {
    // the daily metered cap is reached: no affordable model remains — stop the route
    throw new Error(`every model in this route is metered and refused (daily metered spend cap $${CAP}/USD/day reached)`);
  }
  s.usd += fest;
  s.byModel[fallback.key] = (s.byModel[fallback.key] ?? 0) + fest;
  if (!writeSpend(s)) throw new Error(`could not record metered spend for ${fallback.key}; spending stopped`);
};
// After a metered model's spend has been recorded (primary or fallback), if it reached a cap
// (usd >= CAP or byModel[key] >= the entry's effective cap), park the provider until midnight
// UTC and notify the owner (scope-aware, global daily breach takes precedence).
// Shared by the primary approval path and the fallback accounting path (removes duplication).
const ensureAtCapParked = (ctx: ExtensionContext, key: string, allowed: Map<string, { capUsd?: number }>): void => {
  // Only metered models draw on the caps; an unmetered fallback (e.g. plan/p) must not
  // trigger the at-cap park/notify even if the global usd already reached CAP.
  if (!isMetered(key)) return;
  const s = readSpend();
  const effCap = effCapFor(allowed.get(key), CAP);
  if (s.usd < CAP && (s.byModel[key] ?? 0) < effCap) return;
  // at least one cap is reached
  const scope = s.usd >= CAP ? ("daily" as const) : ("per-model" as const);
  const cap = scope === "daily" ? CAP : effCap;
  const untilMidnight = untilMidnightUTC();
  const provider = split(key)[0];
  parkProvider(
    provider,
    `until ${untilMidnight} UTC ${scope === "daily" ? `daily metered spend cap reached ($${CAP}/USD/day)` : `per-model cap $${cap}/USD/day for ${key} reached`}`,
    ctx,
  );
  notifyCapReached(cap, scope, scope === "per-model" ? key : undefined);
};

// Refuse metered models unless allowlisted and under both caps; otherwise count the estimate live.
// Falls back to the best healthy model in the pool that still has budget (metered or not),
// or stops the route when none exists.
const spendGuard = async (
  candidate: Candidate,
  need: number,
  pool: Candidate[],
  ctx: ExtensionContext,
  allowed: Map<string, { capUsd?: number }>,
): Promise<Candidate> => {
  if (!isMetered(candidate.key)) return candidate;
  const entry = allowed.get(candidate.key);
  if (!entry) return candidate; // unreachable: metered-but-not-allowlisted models are filtered out before pick
  const est = meterCost(candidate.model.cost, need, maxOutputTokens(candidate.model, need));
  // Unknown or unparseable price: a metered model that cannot be accounted for must not be
  // spent ($0 unaccounted). Fail closed — reuse the cap-reached path which parks, logs,
  // looks for an affordable fallback, or stops the route.
  return withSpendLock(() => {
    const sp = readSpend();
    // Validate entry.capUsd: a non-numeric per-model cap fails closed to the global cap,
    // a negative one to 0 (the smallest cap, so no spend is allowed under that entry).
    const effCap = effCapFor(entry, CAP);
    // Unknown or unparseable price: a metered model that cannot be accounted for must not be
    // spent ($0 unaccounted). Fail closed — park, log, find fallback, record fallback spend —
    // all under the spend lock so concurrent unknown-price calls cannot double-spend.
    if (!Number.isFinite(est)) {
      const untilMidnight = untilMidnightUTC();
      const fallback = refuseMetered(
        ctx,
        candidate,
        est,
        entry,
        allowed,
        pool,
        need,
        untilMidnight,
        `unknown price for ${candidate.key}; metered model refused until tomorrow 00:00 UTC`,
        "unknown price",
      );
      accountFallbackSpend(fallback, need);
      ensureAtCapParked(ctx, fallback.key, allowed);
      return fallback;
    }
    const overGlobal = sp.usd + est > CAP;
    const overEntry = (sp.byModel[candidate.key] ?? 0) + est > effCap;
    if (!overGlobal && !overEntry) {
      // Recheck parking UNDER the lock: pick checked parking before this call waited for the lock,
      // so a concurrent session may have parked this candidate's provider in the meantime. A parked
      // candidate must not be approved even though it is within caps.
      //
      // This is NOT a cap breach: the cooldown may be a temporary outage or a quota failure. So do
      // NOT park the provider to midnight, do NOT log a cap-reached refusal, and do NOT consume the
      // daily notification marker (that would suppress a genuine cap alert later the same day).
      // Just pick an affordable fallback that is not parked; if there is none, stop the route.
      if (parked(candidate.key)) {
        logRefusal(candidate.key, "parked", est);
        const fallback = affordableFallback(
          pool.filter((c) => !parked(c.key)),
          need,
          sp,
          allowed,
          CAP,
        );
        if (!fallback)
          throw new Error(`${candidate.key} is parked (${parkReason(candidate.key) ?? "cooldown active"}); every model in this route is metered and refused`);
        accountFallbackSpend(fallback, need);
        ensureAtCapParked(ctx, fallback.key, allowed);
        return fallback;
      }
      sp.usd += est;
      sp.byModel[candidate.key] = (sp.byModel[candidate.key] ?? 0) + est;
      if (!writeSpend(sp)) throw new Error(`could not record metered spend for ${candidate.key}; spending stopped`);
      // At the cap: the call is allowed (it fits), but the provider must now be parked and
      // the owner told — "at the cap the provider is parked and the owner told".
      ensureAtCapParked(ctx, candidate.key, allowed);
      return candidate;
    }
    // Park until tomorrow 00:00 UTC, so a capped provider stays refused across sessions until the UTC day rolls.
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    tomorrow.setUTCHours(0, 0, 0, 0);
    const untilMidnight = Math.floor(tomorrow.getTime() / 1000);
    // Report the most severe breach: a global daily breach outranks a per-model one.
    const capText = overGlobal ? `daily metered spend cap reached ($${CAP}/USD/day)` : `per-model cap $${effCap}/USD/day for ${candidate.key} reached`;
    const fallback = refuseMetered(
      ctx,
      candidate,
      est,
      entry,
      allowed,
      pool,
      need,
      untilMidnight,
      `${capText}; ${candidate.key} refused until tomorrow 00:00 UTC`,
      "cap-reached",
      overGlobal ? { cap: CAP, scope: "daily" as const } : { cap: effCap, scope: "per-model" as const, model: candidate.key },
    );
    accountFallbackSpend(fallback, need);
    ensureAtCapParked(ctx, fallback.key, allowed);
    return fallback;
  });
};
function untilMidnightUTC(): number {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(0, 0, 0, 0);
  return Math.floor(tomorrow.getTime() / 1000);
}
// Alert the owner once per day that a metered cap was hit. `scope` distinguishes the global
// daily cap from a single model's per-model cap so the two do not suppress each other: the
// global alert dedups on `cappedAt`, each per-model alert dedups on `cappedModels[model]`.
const notifyCapReached = (cap: number, scope: "daily" | "per-model", model?: string): void => {
  try {
    const s = readSpend();
    if (scope === "daily") {
      if (s.cappedAt === today()) return;
      s.cappedAt = today();
    } else {
      const cm = s.cappedModels ?? {};
      if (cm[model ?? ""] === today()) return;
      cm[model ?? ""] = today();
      s.cappedModels = cm;
    }
    writeSpend(s);
  } catch {}
  try {
    const agent = names().includes(whoami()) ? whoami() : "harness";
    const what = scope === "daily" ? `metered daily cap of $${cap}/USD` : `per-model cap of $${cap}/USD for ${model}`;
    toOutbox({
      agent,
      kind: "say",
      telegram: true,
      text: `Hard spend guard: ${what} reached at ${new Date().toISOString().slice(11, 16)} UTC; metered providers are refused until tomorrow 00:00 UTC. Unblock: add owner-approved entries with a daily USD cap to STATE/metered-allow.json (acumen, cloudflare-workers-ai, google, openai are metered in routes.json), or raise spendCapUsd in routes.json. No paid calls are made in this guard.`,
    });
  } catch {}
};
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
// Read the reason a model was parked (from its cooldown file). Used to distinguish
// spend-cap parks from quota/outage parks so concurrent calls cite the right message.
function parkReason(key: string): string | undefined {
  try {
    const c = JSON.parse(fs.readFileSync(file(key), "utf8"));
    return typeof c.reason === "string" ? c.reason : undefined;
  } catch {
    return undefined;
  }
}
const QUOTA = /insufficient|budget|balance|credit|weekly|monthly|usage.?limit|quota|allowance|key limit|limit exceeded \(total|out of .{0,12}funds|1308/i;
const GONE = /\b(401|403|404|410)\b|model .{0,50}(?:not found|no longer available|not available)|not entitled|reached its end|DEGRADED|unauthori/i;
// Google's thought-signature validator rejects replayed functionCall parts that lost their signature
// (pi-ai drops signatures unless provider+model match, so any replay after a switch or failover 400s).
// A protocol 400 like this is the provider's fault: park the model and let the next one take the turn.
const REPLAY_400 = /thought_signature|schema_invalid|currently unavailable|missing a thought|functionCall parts/i;
// A provider's own per-account concurrency cap ('Concurrency limit reached: 3 of 3 requests running')
// frees up in seconds: a tiny park so the next call tries the next model, and not the hour a generic
// "limit" word would otherwise earn.
const CONCURRENCY = /concurrency (?:limit|cap)|too many concurrent|already .{0,20}running/i;
// Pi maps finish_reason content_filter to a hard error and does not retry it. The same prompt
// often succeeds on the next model, so park briefly and fail over instead of stopping the turn.
const FILTER = /content_filter|content filter/i;
// Seconds to leave a model alone after an error; the gateway's own hint wins.
function pause(err: string): number {
  const ms = /retryAfterMs"?\s*[:=]\s*(\d+)/.exec(err);
  if (ms) return Math.max(20, Math.min(7 * 86400, +ms[1] / 1000));
  const s = /retry_after"?\s*[:=]\s*(\d+)/i.exec(err);
  if (s) return Math.max(20, Math.min(21600, +s[1]));
  const parsed = resetFrom(err, Math.floor(Date.now() / 1000));
  if (parsed) return Math.max(20, parsed - Math.floor(Date.now() / 1000));
  // A guard can park until an absolute time ("until <epoch> UTC").
  const u = /until\s+(\d+)\s*UTC/i.exec(err);
  if (u) return Math.max(20, +u[1] - now());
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
  // A virtual model (auto/…) is a route, not a model: parking it parks the alias for every session
  // while the physical model goes unpunished. Refuse at the source, whatever the caller passed.
  if (split(key)[0] === "auto") return;
  try {
    fs.mkdirSync(COOL, { recursive: true, mode: 0o700 });
    let old: { until?: number; fails?: number } = {};
    try {
      old = JSON.parse(fs.readFileSync(file(key), "utf8"));
    } catch {}
    // a short pause never replaces a longer one
    let until = Math.max(old.until ?? 0, now() + Math.round(pause(err)), QUOTA.test(err) ? seatReset(split(key)[0]) : 0);
    if (QUOTA.test(err)) {
      const su = scheduleReset(split(key)[0], now());
      if (su > until) until = su;
    }
    const t = `${file(key)}.${process.pid}.${n++}.tmp`;
    const w = windowFrom(err);
    const src = sourceFrom(err);
    fs.writeFileSync(t, JSON.stringify({ model: key, until, reason: err.slice(0, 200), at: now(), fails: old.fails, window: w, source: src }), { mode: 0o600 });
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

// JSON text overstates a session (tool details, signatures): 1,096k estimated against 473k counted by the provider stopped
// harness for good, because only a spent 4M model still "fitted". The provider's own count of the last answer is better.
// Old counts stay in messages kept by a compaction, so the smaller of the two wins.
export function needOf(messages: readonly unknown[]): number {
  const estimate = sizeOf(messages) * 1.1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; stopReason?: string; usage?: { totalTokens?: number } };
    if (m?.role !== "assistant" || m.stopReason === "error" || !m.usage?.totalTokens) continue;
    return Math.min(estimate, (m.usage.totalTokens + sizeOf(messages.slice(i + 1))) * 1.1) + 12000;
  }
  return estimate + 12000;
}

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

async function pick(
  chain: string[],
  request: ModelRouteRequest<State>,
  ctx: ExtensionContext,
  pending: Array<{ key: string; at: number }> = [],
): Promise<Candidate> {
  const failed = request.failed && `${request.failed.model.provider}/${request.failed.model.id}`;
  const need = needOf(request.messages);
  const allowed = allowList();
  const meteredOk = (key: string) => !isMetered(key) || allowed.has(key);
  const usable = chain
    .map((key, rank) => ({ key, rank, model: ctx.modelRegistry.find(...split(key)) }))
    .filter((c): c is Candidate => !!c.model && ctx.modelRegistry.hasConfiguredAuth(c.model) && (c.model.contextWindow ?? 0) >= need && meteredOk(c.key));
  // A retry after a 400 must leave the failed model's provider family entirely (the fault may be
  // family-wide, e.g. a gateway reporting a dead model as a 400).
  // A retry after a 400 must leave the failed model's provider family entirely — except acumen, whose
  // "family" is our gateway, not an upstream: different acumen models sit on different upstreams, so
  // skipping them all for one acumen failure over-prunes (owner, #172). Only skip the exact model there.
  const failedProv = failed?.split("/")[0];
  // acumen-claude/... sits on the same gateway, not on Claude: both spellings are "our gateway".
  const gateway = !!failedProv && (failedProv === "acumen" || failedProv.startsWith("acumen"));
  const failedFamily = failed && !gateway ? failedProv : undefined;
  const fit = usable.filter((c) => c.key !== failed && (request.reason !== "retry" || split(c.key)[0] !== failedFamily));
  if (!fit.length && !usable.length) throw new Error(`no signed-in model in this route fits ${Math.round(need / 1000)}k tokens`);
  const healthy = fit.filter((c) => !parked(c.key));
  // A provider whose cap we have learned, and whose live requests already fill it, is not a candidate:
  // the call would fail with "N of N requests running" and cost a whole round-trip. Order is otherwise
  // untouched — the strongest healthy model still wins, and spread still breaks ties.
  const known = caps(CAPFILE);
  const room = healthy.filter((c) => {
    const cap = known[split(c.key)[0]];
    return !cap || busy(INFLIGHT, c.key, undefined, pending) < cap;
  });
  const pool = room.length ? room : healthy; // every candidate at cap: try rather than refuse
  // Nothing healthy: wait for a model that is back within two minutes, otherwise say when, instead of hammering a spent account.
  if (!healthy.length) {
    const next = [...(fit.length ? fit : usable)].sort((a, b) => parked(a.key) - parked(b.key))[0];
    if (!next) throw new Error("no model available after failover filtering"); // unreachable: fit/usable are non-empty above
    const until = parked(next.key);
    if (until > now() + 120) {
      // A spend-cap park means the daily metered cap is reached: every concurrent call
      // must cite the cap, not "out of quota".
      const reason = parkReason(next.key);
      if (reason && (reason.includes("daily metered spend cap reached") || reason.includes("per-model cap") || reason.includes("unknown price"))) {
        throw new Error(`${reason}; every model in this route is metered and refused; metered providers are refused until tomorrow 00:00 UTC`);
      }
      throw new Error(
        `every model in this route is out of quota or failing; ${next.key} is the first back, at ${new Date(until * 1000).toISOString().slice(0, 16)}Z. Run "avail" for details.`,
      );
    }
    if (until) {
      await sleep(until * 1000 - Date.now(), undefined, { signal: request.signal });
      return pick(chain, request, ctx, pending);
    }
    return spendGuard(next, need, pool, ctx, allowed);
  }
  const best = pool[0];
  if (!best) throw new Error("no healthy model in the routed pool"); // unreachable: pool is non-empty past the !healthy guard
  const prev = request.previous && `${request.previous.model.provider}/${request.previous.model.id}`;
  const sticky = pool.find((c) => c.key === (request.state?.key ?? prev));
  // Stay on the model that has the prompt cache — but never forever: at a new user turn a clearly stronger
  // model that is healthy again wins, whatever the context size. Otherwise a session that fell to a small
  // model during an outage would stay there for good.
  const chosen = sticky && request.reason !== "retry" && !(request.reason === "user" && best.rank < sticky.rank) ? sticky : best;
  return spendGuard(chosen, need, pool, ctx, allowed);
}

export default function (pi: ExtensionAPI) {
  type Routes = { routes: Record<string, { name: string; models: string[]; spread?: number; contextWindow?: number }> };
  let cfg: Routes;
  try {
    cfg = JSON.parse(fs.readFileSync(ROUTES, "utf8"));
  } catch {
    return;
  } // no routes.json: pi works as usual
  // "@free" in a chain stands for the whole tested free list.
  for (const r of Object.values(cfg.routes)) r.models = [...new Set(r.models.flatMap((m) => (m === "@free" ? (cfg.routes.free?.models ?? []) : [m])))];
  const inflight = mine(INFLIGHT);
  for (const [id, r] of Object.entries(cfg.routes)) {
    pi.registerVirtualModel<State>({
      provider: "auto",
      id,
      name: r.name,
      thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
      contextWindow: r.contextWindow ?? 272_000,
      maxTokens: 64_000,
      async route(request, ctx) {
        const sid = ctx.sessionManager?.getSessionId?.() ?? "";
        const pending = request.reason !== "direct" ? inflight.pending() : [];
        const c = await pick(
          spread(
            r.models.filter((k) => {
              const m = ctx.modelRegistry.find(...split(k));
              return m && ctx.modelRegistry.hasConfiguredAuth(m);
            }),
            r.spread,
            sid,
          ),
          request,
          ctx,
          pending,
        );
        // Hold a slot for this call so the next process sees the account as busy. A "direct" call is
        // Pi's own out-of-loop work (compaction, summaries): it never emits this loop's message_end,
        // so it must not reserve either.
        if (request.reason !== "direct") inflight.reserve(sid, c.key);
        const same = request.state?.key === c.key;
        return {
          model: c.model,
          thinkingLevel: request.thinkingLevel,
          ...(same || request.reason === "direct" ? {} : { state: { key: c.key, rank: c.rank } }),
        };
      },
    });
  }
  // Record failures for everyone, and let Pi retry quota errors it would treat as final: the retry goes to the next model.
  let last400: { key: string; fingerprint: string } | undefined;
  // Free exactly the slot this session reserved in route(). The message may name the VIRTUAL model
  // (a failure before the stream starts) or a model we never routed (a direct call): neither may
  // touch any other session's count, so this only ever pops our own reservation.
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (m.role !== "assistant" || !m.stopReason || m.stopReason === "pending") return;
    inflight.release(ctx.sessionManager?.getSessionId?.() ?? "");
  });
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
    // A virtual model (auto/loop) is a route, not a model: parking it parks the alias for every
    // session while the physical model that failed goes unpunished. Never park the virtual key.
    const parkable = m.provider !== "auto";
    if (/\b400\b/.test(err) && !QUOTA.test(err) && !REPLAY_400.test(err)) {
      // An unexplained 400 on one model says nothing about the request: the gateway may be reporting a
      // model-specific fault as a 400. Rewrite it neutral so pi retries on the NEXT provider family
      // (the route's spread keeps siblings apart). Only a second 400 from a different family on the same
      // request is evidence the request itself is bad — then stop with the real text, naming both.
      const fingerprint = `${ctx.sessionManager?.getSessionId?.() ?? ""}:${sizeOf([m])}`;
      if (!last400 || last400.fingerprint !== fingerprint || last400.key === key) {
        last400 = { key, fingerprint };
        return { message: { ...m, errorMessage: `provider returned error: ${key} rejected the request; retrying on another model` } };
      }
      if (parkable) park(key, err);
      return { message: { ...m, errorMessage: `400 from two models (${last400.key}, ${key}): ${err}` } };
    }
    if (
      !QUOTA.test(err) &&
      !GONE.test(err) &&
      !CONCURRENCY.test(err) &&
      !REPLAY_400.test(err) &&
      !FILTER.test(err) &&
      !/\b(408|429|5\d\d)\b|timeout|timed out|overloaded|ECONNRESET|fetch failed|rate limit/i.test(err)
    )
      return;
    if (parkable) park(key, err);
    // The error states the cap ("3 of 3 requests running"): remember it per provider so the next
    // call anywhere is dispatched to a model with room instead of into the same wall.
    if (CONCURRENCY.test(err)) {
      const of = /\b(\d+)\s+of\s+(\d+)\b/.exec(err); // "3 of 3 requests running" states the cap itself
      if (of) learnCap(CAPFILE, parkable ? m.provider : undefined, +of[2]);
    }
    if (ctx.model?.provider !== "auto") return;
    // Pi treats some quota wording as final. Send a neutral text so it retries, which goes to the next model. The original is in the cooldown file.
    const why = QUOTA.test(err)
      ? "is out of allowance"
      : GONE.test(err)
        ? "is unavailable"
        : REPLAY_400.test(err)
          ? "rejects replayed calls (thought signature)"
          : CONCURRENCY.test(err)
            ? "is at its concurrency cap"
            : FILTER.test(err)
              ? "filtered the request"
              : "is failing";
    return { message: { ...m, errorMessage: `provider returned error: ${key} ${why}` } };
  });
  // The gateway keeps a conversation on one seat, and so on one prompt cache, by this header.
  pi.on("before_provider_headers", (event, ctx) => {
    if (ctx.model?.provider === "auto" || ctx.model?.provider?.startsWith("acumen")) event.headers["X-Opencode-Session"] ??= ctx.sessionManager.getSessionId();
  });
}
