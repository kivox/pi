import { replaceSecrets } from "./secrets.mjs";

export const redact = (text) => replaceSecrets(text, () => "[hidden]");
