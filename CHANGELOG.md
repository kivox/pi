# Changelog

## Unreleased

- `orchestra link` installs seat agents into `~/.pi/agent/seat-agents` so Herdsman no longer rejects their `runner:` field.
- Reminders: `remind`, `reminders` and `forget N` in Telegram, Discord and `pio`, with an import file for scripts.
- `orchestra doctor` checks every `npm:` package named in pi settings.
- The README and orchestra skill say how skills load and when a new session is required after a package install.

## 0.1.0

First version: orchestrators, board, owner line with file sending, routing, seats, offload and shims, modes and workflows.
