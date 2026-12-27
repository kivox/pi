// What is known about each model: published benchmarks, price, and how it did on our own work. Pure functions; bin/intel does the fetching.
// The order it gives decides where a session starts. Within a session the router stays on its model: switching loses the prompt cache and,
// in agentic coding, tasks (arXiv 2612.09311). So this ranks per kind of work, never per request.

/** One name for the same model across providers: "z-ai/glm-5.3-flash:free", "@cf/zai-org/glm-5.3-flash" and "glm-5.3-flash-economy" are one model. */
export function canon(id, alias = {}) {
  const last = String(id)
    .split("/")
    .pop()
    .toLowerCase()
    .replace(/:(free|tee|batch|nitro|floor|exacto)$/, "");
  const name = last.replace(/-(free|economy|tee|latest)$/, (m) => (m === "-latest" ? m : "")).replace(/[.:_]/g, "-");
  return alias[name] ?? name;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : undefined);

/** OpenRouter's public model list to { canon: { intelligence, coding, engineering, strategy, decision, arena } }. */
export function readBenchmarks(models, alias) {
  const out = Object.create(null);
  for (const m of models) {
    const a = m.benchmarks?.artificial_analysis ?? {};
    const agents = (m.benchmarks?.design_arena ?? []).filter((x) => x.arena === "agents" && /^(fullstack|webapps)$/.test(x.category)).map((x) => x.elo);
    const b = {
      intelligence: num(a.intelligence_index),
      coding: num(a.coding_agent_index),
      engineering: num(a.engineering_index),
      strategy: num(a.strategy_and_ops_index),
      decision: num(a.decision_index),
      arena: mean(agents),
    };
    // Provider variants can publish different subsets. Keep the best reported value per metric.
    const id = canon(m.id, alias);
    for (const [metric, value] of Object.entries(b)) {
      if (num(value) === undefined) continue;
      const scores = (out[id] ??= {});
      scores[metric] = Math.max(scores[metric] ?? value, value);
    }
  }
  return out;
}

// Which published scores speak for which kind of work.
const WEIGHTS = {
  plan: { intelligence: 0.5, strategy: 0.3, engineering: 0.2 },
  code: { coding: 0.6, engineering: 0.2, intelligence: 0.2 },
  review: { coding: 0.4, intelligence: 0.4, engineering: 0.2 },
  read: { intelligence: 0.6, coding: 0.4 },
  quick: { intelligence: 0.5, coding: 0.5 },
};
// How much money and waiting count against a point of quality. A plan already paid for costs nothing more.
const COST = { plan: 1.5, code: 2.5, review: 2, read: 3, quick: 8 };
const WAIT = { plan: 1, code: 1.5, review: 1, read: 1.5, quick: 5 };
export const KINDS = Object.keys(WEIGHTS);

/** Least squares through the models that have both scores, so a model with only an arena score still gets a place. */
export function arenaToIndex(bench) {
  const p = Object.values(bench).filter((b) => b.arena && b.intelligence !== undefined);
  if (p.length < 5) return () => undefined;
  const mx = mean(p.map((b) => b.arena));
  const my = mean(p.map((b) => b.intelligence));
  const k = p.reduce((s, b) => s + (b.arena - mx) * (b.intelligence - my), 0) / p.reduce((s, b) => s + (b.arena - mx) ** 2, 0);
  return (elo) => Math.max(5, Math.min(70, my + k * (elo - mx)));
}

/** 0 to 100, and how it is known: "measured", "partly" (some scores missing), "arena" (estimated) or "unknown". */
export function quality(b, kind, fromArena = () => undefined) {
  if (!b) return { q: 15, basis: "unknown" };
  const w = WEIGHTS[kind];
  let sum = 0;
  let weight = 0;
  for (const [k, v] of Object.entries(w))
    if (b[k] !== undefined) {
      sum += b[k] * v;
      weight += v;
    }
  if (weight >= 0.3) return { q: sum / weight, basis: weight > 0.95 ? "measured" : "partly" };
  const e = b.arena && fromArena(b.arena);
  // An estimate is worth less than a measurement, so it does not outrank one that is about equal.
  return e ? { q: e - 3, basis: "arena" } : { q: 15, basis: "unknown" };
}

/** Our own record: chance that a call is answered. Starts at 9 of 10 and moves with evidence. */
export const reliability = (h) => ((h?.ok ?? 0) + 9) / ((h?.ok ?? 0) + (h?.bad ?? 0) + 10);

// A usual piece of agent work here: 60 turns, each 4k new, 60k cached and 600 written tokens (medians of our sessions, Dec 2026).
const TASK = { turns: 60, fresh: 4000, cached: 60_000, out: 600 };
export const taskCost = (c) => (c ? (TASK.turns * (TASK.fresh * c.input + TASK.cached * (c.cacheRead ?? c.input * 0.1) + TASK.out * c.output)) / 1e6 : 0);

/**
 * models: [{ key: "provider/id", cost, paid }] in the order of routes.json; paid is false where the plan is already paid for or free.
 * Returns them best first, each with the reason in plain numbers.
 */
export function rank(models, kind, { bench, history = {}, alias = {} }) {
  const est = arenaToIndex(bench);
  return models
    .map((m, i) => {
      const { q, basis } = quality(bench[canon(m.key, alias)], kind, est);
      const h = history[m.key];
      const ok = reliability(h);
      const usd = m.paid === false ? 0 : taskCost(m.cost);
      const secs = h?.secs ?? 6;
      const score = q * ok - COST[kind] * Math.log2(1 + usd) - WAIT[kind] * Math.log2(1 + secs / 4);
      return {
        key: m.key,
        score: +score.toFixed(1),
        q: Math.round(q),
        basis,
        ok: +ok.toFixed(3),
        calls: (h?.ok ?? 0) + (h?.bad ?? 0),
        secs: +secs.toFixed(1),
        usd: +usd.toFixed(2),
        i,
      };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ i, ...r }) => r);
}

/** How many at the top are close enough to count as equals; sessions are spread over them so that limits are shared. */
export const equals = (ranked, within = 3, most = 3) => Math.min(most, ranked.filter((r) => r.score >= (ranked[0]?.score ?? 0) - within).length);
