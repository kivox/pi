// Shared reset-time parser: given provider error text, return when it frees up (unix seconds),
// or 0 if unknown. Used by both router.ts (park decisions) and bin/seat (cooldown decisions).
export function resetFrom(text, now) {
  const t = String(text); let m;
  if ((m = /reset[^\n]{0,40}?(\d{4}-\d\d-\d\dT\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(t))) return Math.floor(Date.parse(m[1]) / 1000);
  if ((m = /resets?_?at"?\s*[:=]\s*(\d{10})/i.exec(t))) return +m[1];
  if ((m = /(?:try again|resets?|retry|refresh(?:es)?|frees? up(?: again)?)[^\n]{0,20}? in\s+((?:\d+(?:ms(?![a-zA-Z])|[dhms](?![a-zA-Z])|\s+(?:ms|seconds?|minutes?|hours?|days?|months?)\b)[ \t,]*(?:and[ \t,]*)?)+)/i.exec(t))) {
    let s = 0;
    const mult = { ms: 0.001, s: 1, second: 1, seconds: 1, m: 60, minute: 60, minutes: 60, h: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400, month: 2592000, months: 2592000 };
    for (const [full, n, uMs, uSingle, uWord] of m[0].matchAll(/(\d+)(?:(ms)(?![a-zA-Z])|([dhms])(?![a-zA-Z])|\s+(ms|seconds?|minutes?|hours?|days?|months?)\b)/gi)) { const k = (uMs || uSingle || uWord).toLowerCase(); s += +n * mult[k]; }
    if (s) return now + s;
  }
  if ((m = /retryAfterMs"?\s*[:=]\s*(\d+)/.exec(t))) return now + +m[1] / 1000;
  if ((m = /retry_after"?\s*[:=]\s*(\d+)/i.exec(t))) return now + +m[1];
  return 0;
}

export function windowFrom(text) {
  const t = String(text);
  if (/\bweek|weekly|250 ?hc/i.test(t)) return "weekly";
  if (/\b5 ?h\b|5-hour|five.hour|150 ?hc/i.test(t)) return "5h";
  if (/\bdaily|day/i.test(t)) return "daily";
  if (/\bmonth|monthly/i.test(t)) return "monthly";
  if (/\bprepaid/i.test(t)) return "prepaid";
  return "unknown";
}

export function sourceFrom(text) {
  const t = String(text);
  if (/frees up again|in \d/i.test(t)) return "provider";
  if (/reset|resets? at|retryAfter|retry_after/i.test(t)) return "provider";
  return "unknown";
}


// Known provider schedules (verified 28 Dec 2026, suite/providers/hyper.md): a quota error on
// such a provider with no explicit reset hint is parked until the schedule, not an hour guess.
const SCHEDULES = {
  hyper: { window: "weekly", until: (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7 || 7)); d.setUTCHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000); })() },
};

export function scheduleReset(provider, now) {
  const s = SCHEDULES[provider];
  if (!s) return 0;
  let u = s.until;
  const n = now || 0;
  while (u <= n) u += 7 * 86400;
  return u;
}

export function scheduleWindow(provider) {
  return SCHEDULES[provider]?.window ?? null;
}
