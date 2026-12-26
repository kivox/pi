// job-drift - separate live-only jobs needing ownership checks from HCL candidates
// args: {"live":["job"],"declared":[],"owned":[],"orphaned":[]}
// Zero model tokens. One inventory comparison, stop before writing HCL or stopping jobs.
const { live, declared, owned = [], orphaned = [] } = args;
for (const list of [live, declared, owned, orphaned]) {
  if (!Array.isArray(list) || list.length > 500 ||
      list.some(id => typeof id !== 'string' || !id || id.trim() !== id))
    throw new Error('clean job ID arrays (max 500 each) required');
}
const missing = [...new Set(live)].filter(id => !declared.includes(id));
const plan = { investigate: [], draftHcl: [], confirmRetirement: [] };
for (const id of missing) {
  const known = owned.includes(id), retired = orphaned.includes(id);
  if (known === retired) plan.investigate.push(id);
  else if (known) plan.draftHcl.push(id);
  else plan.confirmRetirement.push(id);
}
emit({ liveOnly: missing.length });
return plan;
