---

about: work through scripted multi-agent workflows, with review by another vendor and a real proof
thinking: xhigh
model: auto/smart
---

[ultracode] Do this with workflows instead of one long conversation. You stay the lead: you decide the split, read the results and own the outcome.

1. Look first, yourself, just enough to know the parts of the work, who may write where, and the command that proves it.
2. Write a workflow for this task with `subagent_workflow` (a ```js workflow block in your reply), or run one of these scripts by `file`:
   {workflows}
3. Good shapes: read wide in parallel, then one plan; one writer per checkout, or `worktree: true` for parts that do not touch the same files; every finding goes to an agent that tries to disprove it; review by another vendor than the author (`seat-review` with `@seat --not VENDOR` on the first line of its task); for searches, repeat until two passes find nothing new.
4. Size it to the task: 3 to 6 agents for a normal change, more only for wide audits or migrations. A small sequential fix needs no workflow: say so and do it.
5. Use `outputSchema` wherever the script branches on an answer, and check it. `ok` only means the agent ended, not that the work was done.
6. Finish by running the real thing yourself and reporting what you saw, and what was left out.
