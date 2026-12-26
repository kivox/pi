# @kivox/pi

A [pi](https://github.com/badlogic/pi-mono) package that runs several project orchestrators on one machine and the hosts around it.

- **Orchestrators:** one long-lived pi session per project, each with its own charter and state, talking to the others.
- **Board:** a shared SQLite kanban with claims and dependencies (`board` tool, `/board`).
- **Owner line:** say, ask, approve and send files to Telegram or Discord without blocking (`owner`).
- **Routing:** `auto/*` virtual models that fail over between providers and remember who is out of quota.
- **Seats:** jobs for other coding CLIs, scheduled against their quota windows (`seat`, `avail`).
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

## Check

```sh
npm ci && npm run check
```

Orchestrators run with full access and no permission prompts. Read `examples/orchestra` before pointing them at anything you care about.
