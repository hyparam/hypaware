# LLP 0642: An `is_user_input` column on `ai_gateway_messages`

**Type:** Plan
**Status:** Draft
**Systems:** Gateway, Cache, Query, Plugins
**Author:** Kenny Daniel
**Date:** 2026-12-07
**Related:** LLP 0029, LLP 0398, LLP 0590, LLP 0631

## Summary

Add a nullable BOOLEAN column `is_user_input` to `ai_gateway_messages`. It is
`true` on a row that is the input given to the harness by whoever drives it,
`false` on a row we know is not, and NULL when the client left no marker to
tell. Each client's rule
is its own, because each client records the fact differently. Old rows are
filled by the cache maintenance backfill LLP 0590 introduced, from markers
already stored in `attributes`. No row is ever classified by its text.

## Motivation

`role = 'user'` does not mean a person typed it. Tool results, subagent
prompts, task notifications, skill expansions, injected AGENTS.md and
environment context, Codex guardian reviews and compaction summaries all
arrive under the user role.

The only filter today is the one `hyp ask` carries in
`src/core/query/first_ask_evidence.js` (`HUMAN_TURN`): not a sidechain, a
`user_type` that is null, `external` or `user`, and a text that does not start
with one of about a dozen known prefixes. It is a blocklist. Anything injected
under a prefix nobody has listed passes as human, a person who types a line
starting with `<` is dropped, and each prefix was added after a false hit was
found by accident on some machine. Every other query that wants the user's turns
has to copy that list or do without.

The positive markers already exist. Since PR #2827 the row carries Claude
Code's `origin` and `promptSource` under `attributes.claude`, and Codex's
`content_item_kinds` under `attributes.codex`. Reading them means decoding
`attributes` on every row, and knowing each client's vocabulary. A column
makes the answer one cheap predicate that means the same thing for every
client.

## Design

### The column {#column}

`{ name: 'is_user_input', type: 'BOOLEAN', nullable: true }`, declared in
`AI_GATEWAY_MESSAGE_COLUMNS`, with `SCHEMA_VERSION` going from 8 to 9. Adding
a nullable column is the additive case LLP 0029 supports, and a batch written
by an older client still appends (LLP 0631).

The value is per row, so per content part:

- `true`: this part is input to the harness from its driver. Typed text, a
  pasted image, a queued prompt, an accepted prompt suggestion, and a prompt
  passed in through the SDK or a headless run (#driver).
- `false`: we know they did not. Every row whose `role` is not `user`, every
  tool result, every sidechain row (`is_sidechain = true`), and every
  user-role part whose client marker names another source.
- NULL: a user-role part from a client, a client version, or a capture lane
  that left no marker.

NULL means unknown and is never a guess. A reader that wants "typed for sure"
writes `is_user_input`, and one that wants "not known to be injected" writes
`is_user_input is not false`.

### The driver may be a program {#driver}

The column separates one side of the conversation from the other: what came
in from outside the session, and what the harness and its agents produced.
It is named for that, not `is_human`, because it is not proof of a keyboard,
and a session started by a program will only get more common. A
script that starts Claude Code through the SDK to fix an issue or review a
pull request is the user of that session, and its first message and every
later message it sends are `true`. No client can tell a person's SDK call
from a program's, and the column does not try.

What it separates is the driver's input from everything the harness or an
agent produced under the user role: tool results, subagent prompts and
replies, task notifications, peer messages, injected context, compaction
summaries. A subagent's prompt stays `false` even though it is that thread's
first message, because an agent inside the session wrote it.

### Rules that hold for every client {#common}

Applied first, in this order, from plain columns:

1. `role <> 'user'` is `false`.
2. `part_type` of a tool result or a tool call is `false`.
3. `is_sidechain = true` is `false`: a subagent's prompt is written by the
   parent agent, whatever the client labels it.
4. `is_compact_summary = true` is `false`.

A row that passes all four goes to its client's rule.

### Claude {#claude}

Claude Code stamps the transcript line, never the wire, from version 2.1.241:
`origin.kind` is `human`, `task-notification`, `peer` or `coordinator`, and
`promptSource` is `typed`, `queued`, `suggestion_accepted`, `sdk` or `system`.
Both are absent on skill expansions, interrupts and other injected turns.

- `origin.kind = 'human'`: `true`.
- any other `origin.kind`: `false`.
- no `origin`, `promptSource` of `typed`, `queued`, `suggestion_accepted` or
  `sdk`: `true`.
- no `origin`, `promptSource` of `system`: `false`.
- neither marker, on a row read from its transcript line and whose
  `client_version` is 2.1.241 or later: `false`. The client had the chance to
  mark it and did not. "Read from its transcript line" means the row has a
  `provider_uuid`, is not an OTEL row (`attributes.gateway.source = 'otel'`),
  and is not still waiting on its line (`attributes.gateway.identity_source`).
- neither marker otherwise: NULL. This covers older Claude Code, the OTEL
  lane, and a proxy row whose transcript line has not been matched.

The unmarked rule was checked on 475 such rows from one machine. They are
skill bodies (111), local-command caveats and output (about 140), compaction
summaries (56), interrupts (28), system reminders (26), and the local
commands themselves: `/clear`, `/compact`, `/model`, `/copy`, `/login` (about
100) and four `!` shell lines. Claude Code does not record a local command
or a shell line as a prompt, and neither does the column: they are `false`.
A skill's slash command is different. It is sent to the model, Claude Code
marks it `human`, and it is `true`.

An `sdk` prompt is the driver's input (#driver). Measured on one machine
since 2026-10-01, 568 of 575 `sdk` prompts carried `origin.kind = 'human'`,
all from Claude Desktop, which drives Claude Code through the SDK; the other
7 had no `origin` and are `true` by their `promptSource`.

The marker reaches a row in three places: the transcript projector, the
transcript backfill, and the settle step that stamps a proxy row from its
transcript line later (`withTurnOrigin` in `claude/src/settle.js`). All three
happen before the column is derived (#derivation), so a proxy row that starts
NULL becomes `true` or `false` when its transcript arrives.

### Older Claude rows: the prompt history {#prompt-history}

Claude Code appends every line submitted at its prompt to
`~/.claude/history.jsonl`: the text as displayed, a timestamp, the project,
and (from November 2025) the session id. It is a record of typing, written by
the client, and it reaches back before the `origin` marker existed.

A user-role text row whose whole text equals a history entry of the same
session, after whitespace is collapsed, is `true`. This is an equality test
against a record of what was typed, not a rule about what typed text looks
like.

Measured against the `origin` marker on 3,096 Claude CLI user-text rows from
one machine, 2026-11-01 on:

| `origin.kind` | Rows | Matched history |
| --- | --- | --- |
| `human` | 2,123 | 2,006 |
| `task-notification` | 318 | 0 |
| `peer` | 46 | 0 |
| none, sidechain | 134 | 0 |
| none, main thread | 475 | 6 |

No row marked as something other than human matched. The 6 unmarked matches
are all `/compact`, which the person typed. The 117 human rows that did not
match are slash commands (69, stored as `<command-name>` markup while history
keeps the `/name` line), pastes (39, history keeps a `[Pasted text]`
placeholder) and 9 others.

So the match only ever answers `true`. A row that does not match stays as the
other rules left it, NULL on older data. It applies to the CLI on the machine
that holds the file: Claude Desktop prompts are not in it, and the server
never sees it.

### Codex {#codex}

Codex labels each content block of a `message` item in
`content_item_kinds`. `user.text` and `user.image` are what the person
submitted. Everything else under the user role (`agents_md.instructions`,
`environments.environment_context`, `plugins.recommendations`,
`shell.user_command`, and so on) is injected by the harness.

- any kind in the message's list starts with `user.`: `true`, for every part
  of the message.
- no kind does, and none is `unknown`: `false`.
- no `user.` kind, and one is `unknown`: NULL.
- no usable list (older rollouts, a provider that strips it): NULL.

The thread is settled before its kinds are read. Codex stores who the thread
belongs to as `thread_source`, kept in `user_type`, and labels text it writes
into a thread itself `user.text` like any prompt. So only a thread with a
driver reads its kinds (issue #3172):

- `user_type = 'user'` or `'agent_created_thread'`: the kinds decide, as
  above. An agent-created thread is a handoff: it is then driven like any
  other thread (on the team server, Nov 2 to Dec 8, its `user.text` rows were
  the driver's follow-ups and answers), and its context is labeled apart.
- `user_type` set to anything else (`thread_title`, `system`,
  `guardian_review`, a type Codex adds later): `false`.
- `user_type` missing, or `chatgpt_handoff`: NULL. Who wrote the text is not
  known.

Codex's approval reviewer is one such thread (`guardian_review`): it is
handed the agent's history labeled `user.text`, and nothing in it is the
driver's input. On one machine this was 84,134 rows, against 783 real
prompts, found by running the backfill on a copy of the real cache.

The list is read for the whole message, not by the part's index. Both
Codex projectors drop image and empty blocks when they build parts but store
the whole list, so a part's index does not name its kind: with
`[user.image, environments.environment_context, user.text]` and the image
dropped, the context would read as the prompt and the prompt as context.
Rows already stored carry such lists, so the rule cannot depend on them
being in step. Read whole, a message that holds the driver's input is the
driver's input: context that rides in the same message as a prompt is marked
`true` with it, since it arrived on that side of the conversation. Codex
sends its context and the prompt as separate messages, and no list in one
machine's rows mixed `user.` kinds with others, so this marked no context
there.

### Every other adapter {#others}

`ProjectedMessage` gains an optional `is_user_input`. An adapter that knows sets
it in its own projector, and the gateway copies it to the row the way it
copies `is_sidechain`. An adapter that sets nothing gets the common rules
(#common) and NULL on the user-role parts they do not settle.

A rule is added only where the client records a marker. An adapter whose
format has none stays NULL rather than borrowing a text rule.

Settled, each in its projector:

| Adapter | `true` | `false` |
|---|---|---|
| Cursor (native) | the turn's user record | a subagent thread (#common) |
| Cursor (cloud API) | message type `user_message` | |
| OpenCode | a text part not flagged `synthetic` (v1), message type `user` (v2) | a `synthetic` text part, or a session with a `parentID` |
| pi | a `message` entry with role `user` | a `custom_message` entry |
| Goose | user text Goose shows the user | the same in a `sub_agent` session |
| Grok | a `user_message_chunk` run | a run marked `syntheticPrompt` |
| Crush | a user row's parts in a root session | a task session, or a `!` shell part |
| Mastra Code | a `signal` of type `user` | |
| Copilot | a root `invoke_agent` span's input | a child chat's input |
| Antigravity | step type `USER_INPUT` | a subagent conversation (#common) |
| Codex cloud | thread item type `userMessage` | |
| Droid | | a session with a `callingSessionId` |
| NanoClaw | Claude Code's markers on its transcript lines (#claude) | the same |

Still NULL, because no marker was found: a Droid root session's user text,
Hermes, OpenClaw, a LangGraph root `human` message, a Cursor cloud hook
prompt, and a nested Copilot span with no parent chat id.

A row stored before its adapter set the value mostly keeps NULL. The value
is the projector's knowledge and is not in the stored row, so the backfill
(#old-rows) cannot recover it, and neither can the server for a day table
written before the column (#server). The exception is an adapter that
rewrites a whole session when it changes (Crush, Goose, Mastra Code): an old
session that changes again gets the value on its old rows.

OpenCode flags harness text part by part, so a part may carry its own
value, which the gateway prefers to its message's. A typed prompt reads
`true` and an attached file's text in the same message reads `false`.

Grok records a `!` shell line as an ordinary user chunk with no marker, so
it reads `true`. Telling it apart would take a rule on the text.

### One function decides {#derivation}

The value is a function of the stored row: `role`, `part_type`,
`is_sidechain`, `is_compact_summary`, `client_name`, `client_version`, and the
markers under `attributes`. One pure function of a row decides it,
`deriveIsUserInput` in `ai-gateway/src/is_user_input.js`, beside the dataset's other
rules about stored Claude and Codex rows. The Claude and Codex rules read
markers their plugins already store, so those plugins do not change.

It runs as the last step of `settleBatch`, after the enrichers, so a row a
transcript line has just stamped is decided by that stamp. The maintenance
re-settle runs it again on the rows it upgrades, and the backfill calls the
same function, so a row captured tomorrow and the same row backfilled from
last month cannot disagree.

After the common rules, a value the projector set is kept. The markers decide
only a row that has none.

### Old local rows {#old-rows}

Files written before the column read NULL, which is already the "unknown"
value, so nothing is wrong before the backfill. It is only less useful.

The backfill is the `DatasetColumnBackfill` the dataset already declares for
the token columns (`USAGE_COLUMN_BACKFILL` in `ai-gateway/src/dataset.js`).
`is_user_input` joins its `columns`, and its pass applies the function in
#derivation to each row. A partition whose first schema lacks any declared
column is due for one whole-generation rewrite, so every partition created
before this change is rewritten once more, including the ones the token
backfill already covered. LLP 0590 measured that rewrite at 40 seconds and
894 MB peak for a 505 MB partition of 233,000 rows.

What the backfill can fill depends on what was stored:

- Claude rows captured from the transcript since PR #2827, with Claude Code
  2.1.241 or later: `true` or `false`.
- Codex rows captured since PR #2827 with a kinds list: `true` or `false` in
  a `user` or agent-created thread, `false` in any other typed thread, NULL
  with no thread type (#codex).
- Every row the common rules settle (assistant rows, tool results,
  sidechains): `false`. This is most rows.
- Claude CLI user-role text from before the markers, whose session is in
  the prompt history (#prompt-history): `true` where it matches. The Claude
  plugin loads the history once per rewrite, keyed by session, and the pass
  consults it for user-role text rows only.
- Other user-role text from before the markers were recorded: NULL,
  permanently.

### Server rows and mixed client versions {#server}

This follows LLP 0590 #mixed-fleet step for step.

Checked by forwarding real client rows to the real server daemon on a
temporary data dir, in the four combinations:

| Client | Server | Result |
| --- | --- | --- |
| new | new, fresh data | Stored and queryable: `true`, `false` and NULL round-trip. |
| new | old | Accepted and stored without the column. A query naming it fails with "column not found". No row is lost. |
| new | new, on a day table created before the column | Accepted, but the day's table keeps its old schema and the value is not stored. `select is_user_input` returns no value and `where is_user_input` fails with "Unknown scan column". |
| old | new | Accepted. The column reads NULL on every row, assistant rows included. |

So on a server with existing data the column is not usable until its tables
are rewritten, and a query that names it fails rather than reading NULL.
For Claude and Codex nothing is lost in the meantime, because the value is
derived from `attributes`, which is stored either way. A value that came
from another adapter's projector (#others) is not in the stored row, so a
day table written before the column cannot get it back.

- The server's catalog entry for `ai_gateway_messages` has to gain the
  column. An upgraded client's registration does not add it.
- A client older than this change forwards rows without the column. The
  server's mover fills it with the same exported function, as it does with
  `withUsageColumns`.
- Rows the server already stores are filled by a one-off script run against
  the stopped server: cache maintenance with the backfill for the cache days,
  then the archive's per-day compaction for every message-day partition
  holding a file written before the column. Estimate bytes read and duration
  on a copy of the largest org before any downtime; the token pass took under
  10 minutes there for 9.2 GB.

## Phases

1. **Column and common rules.** Declare the column, bump the schema version,
   add `is_user_input` to `ProjectedMessage`, copy it through the row builder, and
   apply #common. Tests over the row builder.
2. **Claude and Codex rules.** The two pure functions, wired into the live
   path and the three Claude stamping sites. Tests from recorded transcript
   lines and rollout items, one per marker value. Extend the
   `gateway_claude_capture` and `gateway_codex_capture` smokes to assert a
   typed turn reads `true` and an injected one `false`.
3. **Local backfill.** Add the column to the dataset's column backfill.
   Test that a partition created without the column is rewritten once and
   not again, and that the rows match what live capture writes.
4. **Server.** Catalog column, mover fill, then the one-off script.
5. **Readers.** `first_ask_evidence.js` uses `is_user_input` where it is not NULL
   and keeps the prefix list only for NULL rows. Document the column in the
   `hypaware-query` skill and `sql.md`.
6. **Other adapters**, one at a time, each when a marker is found.

Phases 1 to 3 can ship together. Phase 5 waits for the backfill to cover
every table, for the reason LLP 0590 gives.

## Alternatives

- **Fill unmarked rows from the prefix list.** Rejected. It would put a guess
  in a column whose value is that it is not one, and the list is known to
  miss.
- **A string column naming the source** (`human`, `tool`, `subagent`,
  `harness`). More information, but each client's vocabulary differs and the
  question people ask is the boolean. The verbatim markers stay in
  `attributes` for anyone who wants the detail.
- **Leave it to queries.** That is today: one copy of the rule in `hyp ask`,
  and a full `attributes` decode for everyone else.

## Open questions

- Server rows cannot use the prompt history (#prompt-history). A row a
  client fills to `true` locally after it was already forwarded stays NULL on
  the server unless the client forwards it again. Whether that is worth a
  re-forward is not decided.
- Whether Codex's own `~/.codex/history.jsonl` supports the same match. Not
  measured.
- How the dataset's backfill pass, which lives in the ai-gateway plugin,
  reaches a file only the Claude plugin knows about.
- An OTEL prompt row whose transcript line was found but carries no marker
  stays NULL, because it looks the same as one whose line never arrived.

## References

- LLP 0029: additive schema evolution
- LLP 0398: the `hyp ask` evidence and its human-turn filter
- LLP 0590: token columns, the column backfill, and the server pass
- LLP 0631: a writer older than a column still appends
- PR #2827: Claude `origin` and Codex `content_item_kinds` recorded on the row
