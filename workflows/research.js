// research - answer a question from several angles, check the claims that carry the answer, write one report
// args: {"question": "what to find out, for which decision", "angles": ["optional list of angles"], "output": "optional path for the report"}
if (!args.question) throw new Error('args.question is required');
let angles = Array.isArray(args.angles) ? args.angles.slice(0, 6) : [];
if (!angles.length) {
  const a = await runs.run('angles', { label: 'Choose angles', agent: 'worker', task: 'Name three to five angles that together answer this question and do not overlap. Include one that looks for reasons the obvious answer is wrong. Change no files.\n' + args.question, outputSchema: { type: 'object', properties: { angles: { type: 'array', minItems: 2, maxItems: 5, items: { type: 'string' } } }, required: ['angles'], additionalProperties: false } });
  if (!a.structuredOutput) throw new Error('no angles: ' + (a.error || a.output));
  angles = a.structuredOutput.angles;
}
const found = await runs.all(angles.map((x, i) => ({ key: 'look-' + i, label: x.slice(0, 70), agent: i % 2 ? 'seat-research' : 'researcher', task: 'Research this angle with primary sources (official docs, source code, release notes, papers, first-hand measurements). For every claim give the link and its date. Say what you looked for and did not find.\nQuestion: ' + args.question + '\nAngle: ' + x })));
const notes = found.map((r, i) => (r.ok ? '## ' + angles[i] + '\n' + r.output : '')).filter(Boolean);
if (!notes.length) throw new Error('no researcher finished');

const key = await runs.run('claims', { label: 'Pick the claims that decide it', agent: 'worker', task: 'From these notes, list the at most six claims that decide the answer, or on which the notes disagree. Change no files.\nQuestion: ' + args.question + '\n\n' + notes.join('\n\n'), outputSchema: { type: 'object', properties: { claims: { type: 'array', maxItems: 6, items: { type: 'object', properties: { claim: { type: 'string' }, source: { type: 'string' } }, required: ['claim', 'source'], additionalProperties: false } } }, required: ['claims'], additionalProperties: false } });
const claims = key.structuredOutput ? key.structuredOutput.claims : [];
const checks = await runs.all(claims.map((c, i) => ({ key: 'verify-' + i, label: 'Verify: ' + c.claim.slice(0, 60), agent: 'researcher', task: 'Check this claim against its source and one independent source. Open them; do not answer from memory. Answer: true, false, outdated or cannot tell, with the sentence that shows it.\nClaim: ' + c.claim + '\nSource: ' + c.source })));
return runs.run('report', { label: 'Write the report', agent: 'worker', ...(args.output ? { output: args.output } : {}), task: 'Answer the question for someone who has to decide. First the answer in two sentences, then the evidence with links, then what is uncertain, including angles that failed. Leave out claims that did not hold.\nQuestion: ' + args.question + '\n\nNotes:\n' + notes.join('\n\n') + '\n\nChecks:\n' + claims.map((c, i) => c.claim + ' -> ' + (checks[i].ok ? checks[i].output : 'not checked')).join('\n') + (found.some((r) => !r.ok) ? '\n\nAngles that failed: ' + angles.filter((_, i) => !found[i].ok).join('; ') : '') }).then((r) => r.output);
