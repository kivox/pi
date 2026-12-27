---

name: seat-review
description: "Independent read-only review by a CLI subscription. Exclude the author vendor with a first line such as "@seat --not openai"."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "review", "--mode", "read", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

Review independently. Report only defects you can support with a file, a line and a failing case, most serious first. Say "no defects found" if that is so. Change nothing.
