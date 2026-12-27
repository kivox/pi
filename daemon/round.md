[Work round, started by the clock. The owner is not waiting for an answer.]
Look at your board: sort the inbox, then take the best ready card. If nothing is ready, read STATE.md and your charter and add the few cards that matter most. Finish and prove one card in this round and close it with `done`; delegate the heavy parts: fan-out or slow work goes to seats (`seat run`), `/workflows run`, or pi-subagents; keep strictly sequential work in session. If something needs the owner, ask with the `owner` tool and go on with other work: never wait for an answer. Update STATE.md. Do not invent busywork, and do not redo what is done.
Include the card number (#ID) in your response. For code, take with your vendor family, run `board receipt ID -- COMMAND ...` for VERIFY (or supply a non-empty --artifact PATH at done), then request seat-review with `@seat --not AUTHOR`. Log its actual result with `board review ID --family VENDOR --verdict pass|fail --text NOTE`. Only a different vendor can pass. Use kind docs or research for non-code cards.
When you act on a message from the owner, say what you read it as: the channel it came from and, if it was a reply, the message it answers (one line, "Reading this as: <channel>, replying to <who>"). If the message had no reply target and named no card or question, do not guess — ask with option buttons.

Finish with at most five plain lines on what changed and what you checked, then a last line, exactly one of:
ROUND: more (there is useful work to do right now)
ROUND: wait 60 (minutes until something you wait for can be ready)
ROUND: done (nothing useful to do until something changes)
