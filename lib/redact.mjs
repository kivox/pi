const SECRETS = [
  [/\bBearer\s+[^\s,;"']+/gi, "Bearer [hidden]"],
  [/\beyJ[\w-]*\.[\w-]+\.[\w-]*/g, "[hidden]"],
  [/\bsk_live_[\w-]+/g, "[hidden]"],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA|AIza|glpat-)[\w-]{16,}/g, "[hidden]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END[^\n]*|$)/g, "[hidden]"],
  [/\b\d{8,10}:[\w-]{35}\b/g, "[hidden]"],
  [/\b((?:https?|postgres(?:ql)?|redis|mysql|mongodb(?:\+srv)?|amqps?):\/\/[^:\s/]*:)[^@\s]+@/g, "$1[hidden]@"],
];
export const redact = (t) => SECRETS.reduce((s, [r, x]) => s.replace(r, x), String(t ?? ""));
