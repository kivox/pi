// release-check - match required checks to evidence at one revision
// args: {"revision":"commit","required":["build"],"results":[{"name":"build","revision":"commit","ok":true,"proof":"log reference"}]}
// Zero model tokens. One pass, no retries or deployment.
const { revision, required, results } = args;
const valid = value => typeof value === 'string' && value.trim().length > 0;
if (!valid(revision) || !Array.isArray(required) || !required.length || required.length > 100 ||
    !required.every(valid) || !Array.isArray(results) || results.length > 500)
  throw new Error('revision, required checks and results required');
const blocked = [];
for (const name of required) {
  const matches = results.filter(r => r && r.name === name && r.revision === revision);
  const [result] = matches;
  const reason = !matches.length ? 'missing at revision' : matches.length > 1 ? 'ambiguous' :
    result.ok !== true ? 'failed' : !valid(result.proof) ? 'missing proof' : null;
  if (reason) blocked.push({ name, reason });
  else emit({ name, proof: result.proof });
}
return { revision, evidenceComplete: blocked.length === 0, blocked };
