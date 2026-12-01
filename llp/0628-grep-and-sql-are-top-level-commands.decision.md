# LLP 0628: `hyp grep` and `hyp sql` are top-level commands

**Type:** Decision
**Status:** Accepted
**Systems:** CLI, Query, Plugins
**Author:** Kenny
**Date:** 2026-11-30
**Extends:** LLP 0248 (#tree: `grep` and `sql` join the top-level journeys; #aliases: `query grep` and `query sql` become their aliases), LLP 0264 (#verb: the grep verb's CLI spelling is `hyp grep`; its `grep_search` tool is unchanged)
**Related:** LLP 0610 (the same promotion for `fix` and `purge`), LLP 0609 (`query graph` and `query vector` were shortened but stay nested), LLP 0393 (#contract: `grep` and `sql` replace `query grep` and `query sql` in the finite command vocabulary), LLP 0034 (#verbs: the verbs and their `query_sql` and `grep_search` tools are unchanged), LLP 0153 (#unavailable-not-unknown: the exact-match rule the unknown-command hint follows), LLP 0009 (#layered-help)

> The two commands people and agents reach for first, searching recorded
> text and running SQL, sat one level down under a noun:
> `hyp query grep <text>` and `hyp query sql <select>`. Both become
> top-level: `hyp grep` and `hyp sql`. The nested spellings keep working as
> aliases.

## Context {#context}

LLP 0248 grouped every read command under `query`, and LLP 0264 added
`grep` there beside `sql`. In use the noun selects nothing: people and
agents say "hyp grep", the plugin that provides it is named
`@hypaware/grep`, and a handoff note written by an assistant told the next
session to "use hyp grep" to find a conversation. That command did not
exist, so the first thing the receiving session saw was
`hyp: unknown command 'grep ...'`.

LLP 0248 #aliases reserves new top-level spellings for an owner decision.
This is that decision, in the owner's words: the overly nested command
structure is the problem, top-level `grep` and `sql` should exist, the
nested versions should be aliases, and the short form is the default in
docs and help.

## Decision {#decision}

```text
grep <query> [--regex] [--session-id <id>] [--chain-id <id>] [--from <day>] [--to <day>] [--limit <n>] [--include-local-only]
sql <sql> [--include-local-only]
```

- `grep` and `sql` are the canonical commands. Both are listed in primary
  help under "Explore and share", before `query`.
- `query grep` and `query sql` are compatibility aliases under the
  LLP 0248 #aliases rules: one registration and runner, omitted from help,
  removed only by a future major-version LLP.
- Arguments, kernel control flags (`--format`, `--output`, `--max-cell`,
  `--max-bytes`, `--refresh`, `--remote`, `--org`), exit codes and output
  are unchanged, and identical under either spelling.
- The MCP tools stay `query_sql` and `grep_search`, with unchanged input
  schemas; only the CLI spelling changes. `hyp grep --remote` still reaches
  the server's own `grep_search`.
- Docs, bundled skills and agents, help text, and the messages that name a
  command to run print the short spelling.

The rest of the `query` group is unchanged: `query overview`,
`query schema`, `query graph` and `query vector` stay nested. The decision
names `grep` and `sql` only.

### Consequences {#consequences}

- `hyp query --help` no longer lists `grep` or `sql` as subcommands. Its
  group help text is where a reader is pointed across, and it names the
  former spellings as still working.
- `hyp query grep --help` and `hyp query sql --help` render the canonical
  command's help, so their usage lines read `usage: hyp grep ...` and
  `usage: hyp sql ...`.
- A verb's summary is also its MCP tool description, and `grep`'s states
  its column coverage there (LLP 0264 #shared), so it runs to a paragraph.
  A top-level journey row therefore prints the first sentence of a summary;
  `hyp grep --help` prints all of it. Every other journey summary is one
  sentence and renders as before.
- The unknown-command hint (an unknown top-level word that is exactly one
  visible command's last token gets `did you mean 'hyp <group> <word>'?`)
  stays for the commands that remain nested, such as `hyp schema`. It no
  longer has anything to say about `grep` or `sql`, which now run.
- `sql` gains help metadata it did not need as a subcommand (the
  "Explore and share" category and the everyday audience), because a
  top-level row is placed by its own category rather than its group's.
- The verb registry lists verbs by CLI name, so `tools/list` and the
  generated MCP reference now order the tools `grep_search`,
  `graph_neighbors`, `query_sql`. Tool names, schemas and descriptions are
  unchanged.
- Output that an installed skill or script matched on the old spelling
  (`usage: hyp query sql ...`, `hyp query grep: ...`) changes text. The
  commands themselves keep working under either spelling.

### Telemetry {#telemetry}

`grep` and `sql` join the finite command vocabulary of LLP 0393 #contract,
and `query grep` and `query sql` leave this client's copy, since an alias
reports as its canonical command. Both stay query commands for the query
fields and the `first_query` milestone. A receiver that validates against
its own copy needs the two new names added before records carrying them are
accepted, and should keep the two retired names for clients released before
this change.

## Rejected alternatives {#rejected}

- **Keep the nesting and only hint.** An unknown `hyp grep` answering
  `did you mean 'hyp query grep'?` was the first fix. It still costs a
  failed command for the most common search, so it is kept only for the
  commands that remain nested.
- **Short spellings as aliases of the nested commands.** Rejected: an alias
  is omitted from help, so the spelling people use would stay undocumented
  and every message would keep teaching the long one.
- **Promote the whole `query` group.** Not decided here. `overview`,
  `schema`, `graph` and `vector` are candidates for a later decision.
