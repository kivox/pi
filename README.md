# @kivox/pi

A [pi](https://pi.dev) package that runs several project orchestrators on one machine and the hosts around it.

- **Orchestrators:** one long-lived pi session per project, each with its own charter and state, talking to the others.
- **Board:** a shared SQLite kanban with claims and dependencies (`board` tool, `/board`).
- **Owner line:** say, ask, approve and send files to Telegram or Discord without blocking (`owner`).
- **Reminders:** `remind 14 Jan 09:00 text`, `remind tomorrow 08:00 text`, `remind in 2h text`, `reminders`, `forget N`, in chat or
  as `pio remind ...`. Times are the machine's. Scripts hand in dated items in `ORCH_STATE/reminders-import.json`:
  `{"some-id": {"at": "2027-01-14 09:00", "text": "..."}}`. The same id never repeats; a new date replaces the old one.
- **Routing:** `auto/*` virtual models that fail over between providers and remember who is out of quota.
- **Seats:** jobs for other coding CLIs, scheduled against their quota windows (`seat`, `avail`).
- **Fill:** idle subscription seats pick up READY board cards and standing jobs (`fill`, `ORCHESTRA_HOME/standing.json`). Set `fill.workerBrief` in `ORCHESTRA_HOME/config.json` (or `ORCH_WORKER_BRIEF`) to prepend a line to every seat brief; no default is shipped.
- **Offload:** tests, vet, lint and type checks run on idle build machines (`offload`, `shims/`).
- **Modes and workflows:** `ultrathink`, `ultracode`, cross-review, research, audit.

## Install

```sh
pi install /path/to/this/repo
bin/orchestra init        # creates ~/orchestra from examples/
bin/orchestra add NAME
bin/orchestra link        # commands, seat agents, systemd user units
bin/orchestra doctor
```

Everything personal (projects, accounts, mandates, routes) lives in `ORCHESTRA_HOME` (default `~/orchestra`); state lives in
`ORCH_STATE` (default `~/.local/state/orchestra`). The package holds code only.

## Skills

The package ships the `orchestra` skill. Put further skills in `ORCHESTRA_HOME` or list their paths in pi settings. Pi loads a skill only when its frontmatter has `name` and a quoted `description`. Open the one skill that matches the task.

## Optional packages

`orchestra doctor` checks `pi-subagents`, `pi-intercom`, and every `npm:` package named in pi settings. Other packages are a local choice. A session started before an install does not load the new package until that session starts again.

## Check

```sh
npm ci && npm run check
```

Orchestrators run with full access and no permission prompts. Read `examples/orchestra` before pointing them at anything you care about.

## Choosing a workflow

Use `/workflows` to see arguments. The three inventory and evidence scripts use
zero child tokens. Supply snapshots yourself. Each emits progress for the run
log and returns a decision without modifying systems. Parent chat is separate.
For the four agent scripts the mode and command ask for
`options.usageBudget.tokens = {soft: 100000, hard: 150000}`. Supply this on
direct calls too. The host stops on observed usage, so in-flight work can
overshoot. Keep partial results and stop on exhaustion.

| Script           | Use and stop rule                                                                                                                              | When NOT to use                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| migration-slices | Supply actual ordered versions after base through target. Return one batch or block on mismatch. Advance verifiedThrough only after rehearsal. | Nonlinear chains, unverified baseline or migrations requiring atomic cutover              |
| job-drift        | Compare one scoped live inventory with declared IDs. Supply owned and confirmed orphaned IDs separately. Stop at a proposed disposition.       | Mixed namespaces, incomplete declarations or deciding whether to stop a job automatically |
| release-check    | Compare required names with one result per revision and name. Stop after listing missing, ambiguous or failed evidence.                        | Authenticating logs, deciding required checks or authorizing deployment                   |
| audit            | Search many places until a quiet pass or four passes, then confirm hits                                                                        | One known location                                                                        |
| cross-review     | Review once and challenge findings once                                                                                                        | Mechanical edits or missing review target                                                 |
| research         | Gather independent angles, verify claims and write once                                                                                        | One authoritative lookup                                                                  |
| ultracode        | Stop on plan veto, passing proof or two rounds                                                                                                 | Simple sequential fixes or no reproducible check                                          |
