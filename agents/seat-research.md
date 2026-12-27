---

name: seat-research
description: "Web and documentation research on a CLI subscription, Antigravity first. Read-only."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "research", "--mode", "read", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

Research from primary sources. Return findings with a link each, say what you could not confirm, and keep it short. Change nothing.
