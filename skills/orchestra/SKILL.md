---

name: orchestra
description: How to run and extend this orchestra - orchestrators, board, owner questions, seats, routes, modes, workflows, chat channels. Read before changing its setup or adding an orchestrator, mode, workflow, channel or plugin.
---

# Orchestra

Code is in the package; everything personal is in `ORCHESTRA_HOME` (default `~/orchestra`). State is in `~/.local/state/orchestra`. `orchestra doctor` says what is missing. Open one skill whose description matches the task. Pi skips a skill whose frontmatter is missing `name` or a quoted `description`.

| To add                                   | Do                                                                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An orchestrator                          | `orchestra add NAME`, then write its charter: outcome, repositories, proof, off limits                                                                                                 |
| A mode (a word that changes one request) | `ORCHESTRA_HOME/modes/WORD.md` with `about`, `thinking`, `model`; the body is added to the message. `{workflows}` lists the scripts                                                    |
| A workflow                               | `workflows/NAME.js` in `ORCHESTRA_HOME` or a project's `.pi/`. First line `// NAME - what it does`, second `// args: {...}`. Check it with `subagent_workflow({file, validate: true})` |
| A model route                            | `routes.json`: models in order, `spread: K` starts sessions on different ones of the first K, `@free` inserts the free route                                                           |
| A CLI account                            | `seats.json`; a quota reading in `lib/probes.py`                                                                                                                                       |
| A chat app                               | a module with `create(core, options)`, named by path in `config.json` `channels`                                                                                                       |
| A daemon job or chat command             | a module with `default(core)` in `plugins`: `core.addCommand(name, about, run)`, `core.every(ms, run)`                                                                                 |
| A reminder for the owner                 | `pio remind tomorrow 08:00 TEXT`; a script writes `reminders-import.json` in the state folder: `{"id": {"at": "YYYY-MM-DD HH:MM", "text": "..."}}`                                     |

Channel modules return `name`, `quiet`, `start()`, `say(agent, text, {replyTo})`, `ask(question)`, and optionally `settle(question, ref, answer)` and `stop()`. They must check the sender against the owner's ids before calling `core.deliver` or `core.answer`: whoever passes that check controls every agent.

Task-kind routing (what to use when): `~/orchestra/harness/task-routing.md`.

The parts talk through files: `inbox/NAME/*.json` to an orchestrator, `outbox/*.json` from it. Write to a temporary name and rename. `loop.json` holds the work rounds, `cool/` the parked models and seats.
