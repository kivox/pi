# Discord v1

Implemented on feat/discord. No deployment, daemon restart, Discord API call or live permission check was performed. Production still runs its previous code. The first connection after deployment performs migration.

## Layout and behaviour

The configured Discord entry uses a token file, a guild ID, an owners file and ORCHESTRA. Credentials remain with the existing loader. The package requests discord.js ^14.29.0 and npm installed 14.29.0.

- COMMAND has hq for the minute board, approvals for questions and approval buttons, alerts for loud announcements including HQ, and results for successful automatic rounds. Old question references fall back to their project channel. Owner replies in shared rooms follow the referenced agent where known and otherwise go to hq or the first project.
- PLATFORM has daemon for repeated start failures, alerts for failed automatic rounds and watch for endpoint transitions. Core passes route metadata through to Discord. Telegram code and its interruption rules are unchanged.
- PROJECTS keeps a separate hq alongside every other configured orchestrator. Each minute a non-overlapping job reads projects.json and fetches guild channels. Migration matches text channels only inside the configured legacy category or managed parent. The other fleet identified in the card findings must remain untouched. Guild-specific atomic state in ORCH_STATE/discord-<guild>.json records channel IDs, board message, topic timestamps, thread IDs and log position. Removed tracked projects move to ARCHIVE and return by ID. No channel or message deletion. Topic edits show up, busy or off and the first doing card by priority, throttled to one change per project per 310 seconds.
- The board batches core.isUp, seat status counts and queue, the existing 30-minute estate summary, watch outage count and SQLite doing, ready and urgent cards. It edits the stored ID and replaces it only on Discord Unknown Message. Output is bounded for Discord. Estate is capacity information. Watch is the last recorded outage state and has no freshness guarantee.
- A read-only SQLite snapshot starts at the current log end and opens threads for already doing cards. Later takes, notes and transitions are posted in sequence, including cards taken and completed between polls. Threads use #ID title (project), truncating long titles. Done and dropped cards archive their threads. Owner messages in threads reach the parent orchestrator. The last 500 incoming reply destinations are held in memory.
- Guild commands are upserted individually on connection. The configured guild and owner IDs gate execution and completion. /status, /board [name], /seats and /pause [name] call core.command. /ask name question calls core.deliver with an owner route and the answer returns in the project. /approve alone lists pending approvals. An explicit pending approval ID calls core.answer with index 0, approve once. The existing standing permission button remains available. Command responses are ephemeral.

## Discord documentation consulted

- [Threads and forums](https://docs.discord.com/developers/topics/threads) and [channel resources](https://docs.discord.com/developers/resources/channel) guided archive handling and limits. Public threads inside private text channels preserve normal project chat. Forums require posts as threads.
- [Permissions and category syncing](https://docs.discord.com/developers/topics/permissions) guided deny-everyone View Channel and explicit owner and bot access, including Send Messages in Threads. Moves sync to the new parent. Guild administrators can still see channels.
- [Components overview and v2](https://docs.discord.com/developers/components/overview) confirms legacy components remain supported. Existing content and action-row approval buttons stay compatible with settlement edits.
- [Application commands](https://docs.discord.com/developers/interactions/application-commands) informed guild registration and dynamic autocomplete capped at 25 results. [Rate limits](https://docs.discord.com/developers/topics/rate-limits) informed batching and using discord.js REST queues for changing route limits.

## Limits and outstanding work

Live bot permissions, command installation, message content intent and actual guild inventory remain unverified. The bot needs channel and overwrite management, history, messaging and thread creation and management. Existing unrelated categories with matching names are left alone. Untracked former projects already absent on first run stay in ORCHESTRA. Preserve the state file across deployments. Losing it can duplicate categories, threads and the board. A crash between Discord accepting a send and local persistence can replay a notification. Access overwrites are applied at creation and migration, with no ongoing permission audit. Long or failed refreshes can delay updates. No historical log replay, external service discovery, continuous documentation crawler or inference of card IDs from arbitrary chat. Card notifications come from the board log. After a restart a pending conversational reply can fall back to its project.

## Verification

test/discord.test.mjs covers scoped migration, creation, archive and restoration, card thread reuse and closure, board fixture and persisted edits, all six slash routes and owner denial, transient edit failure, and approval completion and omission. These use local fakes. The full suite includes the existing watch and core tests. Biome reports two existing warnings and one existing informational diagnostic.

ORCH_LOCAL=1 PATH=/usr/bin:$PATH npm run check exited 0. Exact combined output follows.

~~~text

> @kivox/pi@0.1.0 check
> biome check . && tsc --noEmit && shellcheck bin/pio bin/kb bin/offload && npm test

daemon/channels/telegram.mjs:130:73 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.
  
    128 │       ),
    129 │     settle: (q, ref, said) =>
  > 130 │       call("editMessageText", { chat_id: chatId, message_id: ref, text: `[${q.agent}] ${q.question}`.slice(0, 3800) + `\n\nYour answer: ${said}` }),
        │                                                                         ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    131 │     async start() {
    132 │       const menu = [...core.commands(), { name: "help", about: "How this works" }, ...core.names().map((n) => ({ name: n, about: `Message ${n}` }))];
  
  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.
  
  i Unsafe fix: Use a template literal.
  
    128 128 │         ),
    129 129 │       settle: (q, ref, said) =>
    130     │ - ······call("editMessageText",·{·chat_id:·chatId,·message_id:·ref,·text:·`[${q.agent}]·${q.question}`.slice(0,·3800)·+·`\n\nYour·answer:·${said}`·}),
        130 │ + ······call("editMessageText",·{·chat_id:·chatId,·message_id:·ref,·text:·`${`[${q.agent}]·${q.question}`.slice(0,·3800)}\n\nYour·answer:·${said}`·}),
    131 131 │       async start() {
    132 132 │         const menu = [...core.commands(), { name: "help", about: "How this works" }, ...core.names().map((n) => ({ name: n, about: `Message ${n}` }))];
  

test/core.test.mjs:56:60 lint/complexity/noCommaOperator ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ! The comma operator is disallowed.
  
    54 │     quiet,
    55 │     say: async (agent, text, o) => seen.push([name, agent, text, o?.replyTo]),
  > 56 │     ask: async (q) => (seen.push([name, "ask", q.question]), `m-${name}`),
       │                                                            ^
    57 │   });
    58 │   const core = createCore();
  
  i Its use is often confusing and obscures side effects.
  

test/extensions.test.mjs:23:42 lint/complexity/noCommaOperator ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ! The comma operator is disallowed.
  
    21 │   let level = "medium";
    22 │   return {
  > 23 │     on: (e, f) => ((on[e] ??= []).push(f), undefined),
       │                                          ^
    24 │     registerCommand() {},
    25 │     registerVirtualModel(m) {
  
  i Its use is often confusing and obscures side effects.
  

Checked 48 files in 20ms. No fixes applied.
Found 2 warnings.
Found 1 info.

> @kivox/pi@0.1.0 test
> node --test test/*.test.mjs

✔ a card for someone else lands in their inbox and they are told (7047.121394ms)
✔ a card waits for the cards it depends on, and is announced when they finish (18014.235243ms)
✔ only one of many processes gets a card (552.515304ms)
✔ rules for moving (481.136547ms)
✔ a claimed card answers only to its claimant until the lease runs out (684.765081ms)
round app 1
✔ round endings (5.454174ms)
✔ secrets never reach a chat (2.11502ms)
✔ long text is split at line ends and nothing is lost (8.108991ms)
✔ questions, approvals and routing through channels (4617.290523ms)
✔ Discord migrates only scoped channels and archives and restores by ID (2.769556ms)
✔ Discord card events reuse one thread through completion (1.539183ms)
✔ Discord board fixture and durable single message (0.630207ms)
✔ Discord owner slash interactions dispatch through core and approve once (10.693899ms)
✔ Discord does not repost the board on transient edit failures (0.731416ms)
✔ Discord completion hides pending approvals and omission never grants one (1.697752ms)
✔ a mode raises thinking for one request and gives it back (25.524387ms)
✔ routes fail over, skip parked models and never offer one without a login (34.517884ms)
✔ a spent plan is parked until its seat resets, not for an hour (6.542739ms)
✔ inbox survives routing and dispatch failures and turns clear prior failure state (571.450763ms)
✔ a project's workflows may add names but never shadow a first-party one, and modes list first-party only (5.382094ms)
✔ a turn that fails to reach the outbox is kept and delivered later (13.086327ms)
✔ request errors pass through and a lone cooling model waits interruptibly (5.685763ms)
✔ workflow scripts parse and describe themselves (7.118755ms)
✔ a workflow stops when its input is missing (1.031205ms)
✔ ultracode loops until the proof passes, and reports honestly when it does not (8.562358ms)
✔ nothing personal is in the package (39.030683ms)
outbox attachment /home/kivox/.cache/orchestra/tmp/outbox-REvIS1/ok.txt: not a kind of file that is sent to chat
outbox attachment /home/kivox/.cache/orchestra/tmp/outbox-REvIS1/.env.txt: not a kind of file that is sent to chat
outbox turn offline
✔ attachments exclude private files, FIFOs, direct writes and swapped links (113.448576ms)
telegram say upload: undefined
outbox say upload: undefined
✔ route retries back off without replaying previous replies or blocking other agents (77.2121ms)
telegram say upload: undefined
outbox say upload: undefined
✔ Telegram retries only the failed upload and retires permanent errors (165.06957ms)
✔ Telegram caps a long retry_after (1.474183ms)
✔ a slow upload does not hold up a later poll for another agent (23.797676ms)
✔ offload scans changed and staged files, skips credentials and links, and retrieves a folder by name (661.359332ms)
✔ Go builds with explicit output stay local (61.081407ms)
✔ wip-save keeps distinct unborn worktrees and every stash (563.059462ms)
✔ failed backups keep the previous three days (343.710844ms)
✔ an orchestrator is up only when its own live record says so (72.322124ms)
✔ watch alerts once when a target goes down and once when it returns (796.834273ms)
ℹ tests 37
ℹ suites 0
ℹ pass 37
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 27182.50922
~~~
