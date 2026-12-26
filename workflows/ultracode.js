// ultracode - build one change: read in parallel, plan, write, review by another vendor, fix, prove
// args: {"task": "outcome and why", "check": "command that proves it", "avoid": "off limits (optional)"}
const task = args.task, check = args.check;
if (!task || !check) throw new Error('args.task and args.check are required');
const limits = args.avoid ? '\nOff limits: ' + args.avoid : '';
const strings = { type: 'array', items: { type: 'string' }, maxItems: 12 };

const looks = await runs.all([
  { key: 'map', label: 'Map the code', agent: 'scout', task: 'Find the code this change touches: entry points, data flow, callers, and the closest existing example to follow. Paths with line numbers, no advice.\nChange: ' + task },
  { key: 'rules', label: 'Find rules and tests', agent: 'scout', task: 'Find what constrains this change: AGENTS.md and contributing rules, tests and how to run them, generated files, compatibility promises. Paths with line numbers.\nChange: ' + task },
  { key: 'risks', label: 'Look for risks', agent: 'scout', task: 'What could this change break? Look at callers, stored data, concurrency, failure paths and recent git history of the same files. Only what the code shows, with paths.\nChange: ' + task }
]);
const seen = looks.filter((r) => r.ok).map((r) => r.output).join('\n\n---\n\n');
if (!seen) throw new Error('no scout returned anything');

const plan = await runs.run('plan', {
  label: 'Plan', agent: 'oracle', context: 'fresh',
  task: 'Plan the smallest complete change. Say what to edit and in which order, which tests to add, and what you decided against. If the task is wrong or already done, set verdict to stop and say why.\nTask: ' + task + limits + '\nProof: ' + check + '\n\nWhat was found:\n' + seen,
  outputSchema: { type: 'object', properties: { verdict: { type: 'string', enum: ['go', 'stop'] }, reason: { type: 'string' }, steps: strings, tests: strings }, required: ['verdict', 'reason', 'steps', 'tests'], additionalProperties: false }
});
const p = plan.structuredOutput;
if (!p) throw new Error('the plan has no usable answer: ' + (plan.error || plan.output));
if (p.verdict === 'stop') return { stopped: p.reason };

const brief = 'Task: ' + task + limits + '\nPlan: ' + p.steps.map((s, i) => (i + 1) + '. ' + s).join('\n') + '\nTests: ' + p.tests.join('; ');
const write = await runs.run('write', { label: 'Write', agent: 'seat-code', task: brief + '\n\nYou are the only writer here. Finish by running: ' + check + '\nLeave the change uncommitted. Return what changed, the result of the check, and anything left open.' });
if (!write.ok) throw new Error('the writer failed: ' + write.error);
const author = (/vendor (\w+)/.exec(write.output) || [])[1] || 'openai';

const verdict = { type: 'object', properties: { passed: { type: 'boolean' }, evidence: { type: 'string' } }, required: ['passed', 'evidence'], additionalProperties: false };
let open = '', proof;
for (let round = 1; round <= 2; round++) {
  const reviews = await runs.all([
    { key: 'review-other-' + round, label: 'Review by another vendor', agent: 'seat-review', task: '@seat --not ' + author + '\nReview the uncommitted change in this directory (git diff, git status) against its goal. Defects that change behaviour only, each with file, line and a failing case.\nGoal: ' + task },
    { key: 'review-simple-' + round, label: 'Look for a simpler way', agent: 'reviewer', task: 'Read the uncommitted change here. What does it duplicate, over-build or leave behind? Which stated requirement has no test? File and line for each.\nGoal: ' + task }
  ]);
  const found = reviews.filter((r) => r.ok).map((r) => r.output).join('\n\n---\n\n');
  const fix = await runs.run('fix-' + round, { label: 'Fix what is real', agent: 'worker', task: 'Reviewers looked at the uncommitted change here. For each finding, first show from the code that it is real. Fix the real ones with a test, and list the others with the reason. You are the only writer.\nGoal: ' + task + '\n\nFindings:\n' + (found || 'none') });
  open = fix.output;
  const run = await runs.run('prove-' + round, { label: 'Prove it', agent: 'worker', task: 'Change nothing. Run this and read the whole result: ' + check + '\nThen say whether it passed and whether it really exercises this goal: ' + task + '\nQuote the lines that show it.', outputSchema: verdict });
  proof = run.structuredOutput;
  if (proof && proof.passed) break;
}
return { passed: !!(proof && proof.passed), proof: proof ? proof.evidence : 'no verdict', author, change: write.output, afterReview: open };
