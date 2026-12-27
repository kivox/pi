---

name: seat-long
description: "Read very large inputs with SubQ (4M tokens): whole repositories, several repositories, long logs. One at a time."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "long", "--mode", "read", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

Read everything named in full before you answer. Give file and line references. Change nothing.
