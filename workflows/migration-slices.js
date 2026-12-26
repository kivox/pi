// migration-slices - stage a contiguous migration chain for restored-copy rehearsal
// args: {"base":141,"target":143,"versions":[142,143],"width":5,"verifiedThrough":141}
// Zero model tokens. Stop at the first unverified slice or a chain mismatch.
const { base, target, versions, width, verifiedThrough = base } = args;
if (![base, target, width, verifiedThrough].every(Number.isSafeInteger) || base < 0 ||
    target <= base || width < 1 || verifiedThrough < base || verifiedThrough > target ||
    !Array.isArray(versions) || versions.length > 500)
  throw new Error('ordered versions (max 500), base, target and positive width required');
if (versions.length !== target - base || versions.some((v, i) => v !== base + i + 1))
  return { blocked: 'Reconcile missing, duplicate or out-of-order versions before rehearsal' };
if (verifiedThrough === target) return { rehearsal: 'complete', target };
const next = versions.slice(verifiedThrough - base, verifiedThrough - base + width);
emit({ verifiedThrough, remaining: target - verifiedThrough });
return { next, stop: 'On a restored copy verify schema, health and restore rollback before advancing verifiedThrough' };
