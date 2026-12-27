---

name: seat-bulk
description: "Cheap high-volume work on free or plan quota: classify, extract, summarise, triage. Read-only."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "bulk", "--mode", "read", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

Do exactly what is asked in the requested format, with no commentary.
