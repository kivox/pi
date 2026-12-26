// audit - ask one question of many places (files, repositories, hosts), repeat until nothing new turns up, confirm each hit
// args: {"question": "what to look for", "places": ["path or name", "..."], "how": "how to look, and what is off limits (optional)"}
const places = Array.isArray(args.places) ? args.places.slice(0, 24) : [];
if (!args.question || !places.length) throw new Error('args.question and args.places are required');
const hits = { type: 'object', properties: { hits: { type: 'array', maxItems: 15, items: { type: 'object', properties: { where: { type: 'string' }, what: { type: 'string' }, evidence: { type: 'string' } }, required: ['where', 'what', 'evidence'], additionalProperties: false } } }, required: ['hits'], additionalProperties: false };
const how = args.how ? '\nHow: ' + args.how : '';
const all = [], known = new Set(), missed = new Set();
let quiet = 0;
for (let pass = 1; pass <= 4 && quiet < 1; pass++) {
  const seen = all.map((h) => h.where + ': ' + h.what).join('\n').slice(0, 6000);
  const r = await runs.all(places.map((x, i) => ({ key: 'pass-' + pass + '-' + i, label: x.slice(-60), agent: 'scout', outputSchema: hits, task: 'Read only. Look at ' + x + ' for: ' + args.question + how + '\nReport only what you can show with a path and line, or a command and its output.' + (seen ? '\nAlready known, look for others:\n' + seen : '') })));
  let fresh = 0;
  r.forEach((x, i) => {
    if (!x.structuredOutput) { missed.add(places[i]); return; }
    missed.delete(places[i]);
    for (const h of x.structuredOutput.hits) { const k = (h.where + '|' + h.what).toLowerCase(); if (!known.has(k)) { known.add(k); all.push(h); fresh++; } }
  });
  emit({ pass, fresh, total: all.length });
  quiet = fresh ? 0 : quiet + 1;
}
const judge = { type: 'object', properties: { real: { type: 'boolean' }, why: { type: 'string' } }, required: ['real', 'why'], additionalProperties: false };
const top = all.slice(0, 40);
const checks = top.length ? await runs.all(top.map((h, i) => ({ key: 'confirm-' + i, label: 'Confirm ' + h.where.slice(-50), agent: 'reviewer', outputSchema: judge, task: 'Read only. Check whether this is true and matters for: ' + args.question + '\n' + JSON.stringify(h) }))) : [];
const ok = (i) => checks[i].structuredOutput;
return { confirmed: top.filter((_, i) => ok(i) && ok(i).real), rejected: top.filter((_, i) => ok(i) && !ok(i).real).length, unchecked: top.filter((_, i) => !ok(i)).concat(all.slice(40)), notLookedAt: [...missed] };
