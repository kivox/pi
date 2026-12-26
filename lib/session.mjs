// The orchestrator name is read once and dropped from the environment, so subagents and shells never claim its address.
// Extensions of one package load as separate modules, so the value is kept on globalThis.
/** @returns {string | undefined} */
export function orchestratorName() {
  if (process.env.ORCH_NAME && !process.env.PI_SUBAGENT_CHILD) {
    globalThis.__orchName = process.env.ORCH_NAME;
    delete process.env.ORCH_NAME;
  }
  return globalThis.__orchName;
}
