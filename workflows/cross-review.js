// cross-review - review a change or a folder from three angles, then try to disprove every finding
// args: {"target": "what to review and how to see it, e.g. git diff main", "goal": "what it should do", "author": "vendor that wrote it (openai, anthropic, google ...)"}
if (!args.target) throw new Error('args.target is required');
const about = 'Target: ' + args.target + '\nGoal: ' + (args.goal || 'not given; infer it and say so');
const findings = { type: 'object', properties: { findings: { type: 'array', maxItems: 12, items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'integer' }, claim: { type: 'string' }, failing_case: { type: 'string' }, severity: { type: 'string', enum: ['high', 'medium', 'low'] } }, required: ['file', 'line', 'claim', 'failing_case', 'severity'], additionalProperties: false } } }, required: ['findings'], additionalProperties: false };
const other = args.author ? '@seat --not ' + args.author + '\n' : '';

const raw = await runs.all([
  { key: 'correct', label: 'Wrong behaviour', agent: 'seat-review', task: other + 'Look for wrong behaviour: logic, edge cases, error handling, races, data loss. ' + about },
  { key: 'safe', label: 'Security', agent: 'seat-review', task: other + 'Look for security problems an outsider or a wrong input can trigger: injection, path escape, missing checks, leaked secrets, unsafe defaults. ' + about },
  { key: 'whole', label: 'Gaps against the goal', agent: 'reviewer', task: 'Compare the target with its goal: what is missing, untested, or works differently from what the documentation says? ' + about }
]);
const texts = raw.filter((r) => r.ok).map((r) => r.output);
if (!texts.length) throw new Error('no reviewer finished');

const merged = await runs.run('merge', { label: 'Merge findings', agent: 'worker', task: 'Merge these reviews into one list. Join duplicates, drop style and guesses without a failing case. Change no files.\n\n' + texts.join('\n\n---\n\n'), outputSchema: findings });
if (!merged.structuredOutput) throw new Error('the findings could not be merged: ' + (merged.error || merged.output));
const list = merged.structuredOutput.findings;
if (!list.length) return { confirmed: [], refuted: [], reviewers: texts.length };

const judge = { type: 'object', properties: { real: { type: 'boolean' }, why: { type: 'string' } }, required: ['real', 'why'], additionalProperties: false };
const checks = await runs.all(list.map((f, i) => ({ key: 'check-' + i, label: 'Try to disprove: ' + f.claim.slice(0, 60), agent: 'reviewer', outputSchema: judge, task: 'Try to disprove this finding by reading the code and, where that is cheap and safe, running the failing case in a temporary folder. Change no files. If you cannot show it is real, it is not.\n' + JSON.stringify(f) + '\n' + about })));
const judged = list.map((f, i) => ({ ...f, real: !!(checks[i].structuredOutput && checks[i].structuredOutput.real), why: checks[i].structuredOutput ? checks[i].structuredOutput.why : 'not checked: ' + (checks[i].error || 'no answer'), checked: !!checks[i].structuredOutput }));
return { confirmed: judged.filter((f) => f.real), refuted: judged.filter((f) => f.checked && !f.real), unchecked: judged.filter((f) => !f.checked), reviewers: texts.length };
