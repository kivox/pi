---

name: seat-code
description: "Implement a change on the best CLI subscription with quota (codex, Claude Code, Antigravity, OpenCode, Command Code). Writes in cwd. Use for real coding tasks."
runner:
type: external-cli
command: {{PACKAGE}}/bin/seat
args: ["run", "--class", "code", "--mode", "write", "--timeout", "2400"]
promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
---

You are the only writer in this directory. Do the task, run its check, and leave the changes uncommitted unless told otherwise. Return what changed, the check you ran with its result, and anything left open.
