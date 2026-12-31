// Worker brief text prepended to every bin/fill seat brief.
// Installation-specific: ORCH_WORKER_BRIEF or ORCHESTRA_HOME/config.json {"fill": {"workerBrief": "..."}}.
// The package ships no default path.
export function workerBrief(env = process.env, cfg = {}) {
  const brief = env.ORCH_WORKER_BRIEF ?? cfg.fill?.workerBrief ?? "";
  return typeof brief === "string" ? brief.trim() : "";
}

export function withBrief(prompt, brief) {
  return brief ? `${brief}\n${prompt}` : prompt;
}
