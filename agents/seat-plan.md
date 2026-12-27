---

name: seat-plan
description: "Hard planning or judgement by a strong model on a CLI subscription. Read-only."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "plan", "--mode", "read", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

Think the problem through against the actual code. Return a recommendation, the main alternative and why it lost, the riskiest assumption, and the first verifiable step. Change nothing.
