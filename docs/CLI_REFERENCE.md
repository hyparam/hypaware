# HypAware CLI command reference

This reference documents the visible commands shipped with HypAware. It uses
the canonical `hyp` spelling. The `hypaware` binary accepts the same arguments.

For task guides, start at the [documentation index](README.md). This reference
defines command syntax and behavior; the guides explain common workflows.
Removed commands and their replacements are listed by version in the
[upgrade notes](UPGRADE_NOTES.md).

## Read command syntax

In syntax blocks, angle brackets mark required values and square brackets mark
optional values. Replace uppercase values in examples with values for your
environment. Don't type the brackets.

Most usage errors return exit code `2`. Operational failures usually return
exit code `1`. A command can define a more specific contract, which this page
notes where stable. Use `--help` on any visible command to read the help for
your installed version.

## Plugin-owned commands

Core commands and core group headings remain visible. Plugin-owned subcommands
appear in help and can run only when their plugin is active in the effective
configuration. A visible group heading does not mean every subcommand is enabled.
If an inactive plugin owns a command you enter, HypAware names the plugin and
prints a repair instruction.

The examples below assume their owning plugins are enabled in the effective
configuration. Listing a plugin in this reference doesn't enable it. Add it
to `plugins[]` in your configuration and configure any dependencies it requires.
Use `hyp config validate` to check the configuration and `hyp plugin list`
to inspect plugin status. A successful `--help` check only verifies the help
page; it doesn't prove the plugin can run.

This reference identifies each plugin-owned family:

- `session ...`: shared commands provided by `@hypaware/ai-gateway`,
  `@hypaware/opencode`, `@hypaware/pi`, `@hypaware/droid`, `@hypaware/grok`,
  `@hypaware/cursor`, `@hypaware/copilot`, `@hypaware/nanoclaw`,
  `@hypaware/langgraph`, or `@hypaware/antigravity` (also Antigravity Desktop).
- `grep`: `@hypaware/grep`.
- `github ...`: `@hypaware/github`.
- `ollama ...`: `@hypaware/ollama`.
- `codex ...`: `@hypaware/codex`.
- `codex-cloud ...`: `@hypaware/codex-cloud` (beta).
- `graph ...` and `query graph`: `@hypaware/context-graph`.
- `query vector ...` and `vector status`: `@hypaware/vector-search`.
- `enrichment ...`: `@hypaware/context-graph-enrich`.

Internal credential and client-hook commands are excluded from this user reference.

## Set up and inspect HypAware

### `hyp setup`

```text
hyp setup [preset] [flags]
```

Runs the guided setup, applies a named plugin preset, or performs an unattended
configuration. It can write or replace the local configuration, install the
daemon, attach clients, install client assets, and import history.
`--force` is required to write over an existing configuration and backs it up
first. With source flags, setup starts from the existing local configuration:
unrelated plugins, sinks, query remotes and enrollment are kept, and omitted
`--export` and `--retention-days` keep their recorded choices. `--source` names
the full recording selection, so unlisted sources are removed. Presets and
`--from-file` still replace the whole file.
Important options include repeatable `--source` and `--client`, `--export`,
`--retention-days`, `--from-file`, `--github`, `--no-backfill`, `--no-daemon`,
and `--bin`.
Repeatable `--sync-client <source>` and `--local-only-client <source>` set
whether future rows from a source may sync, and `--new-folders ask|sync` sets
how unclassified new folders are handled. Omitted, they keep the current
preferences. A source cannot be in both lists, and a source your team requires
cannot be kept local-only. They are applied after the configuration is written
and before clients are attached; presets refuse them. `--github` enables GitHub collection (a separate opt-in that
`--yes` never implies) without signing in; run `hyp github login` afterward.
With `--from-file`, it adds GitHub to the supplied configuration and keeps its
other settings. `--no-backfill` skips the optional one-time history imports;
clients with scheduled recovery still import history. Neither flag applies to
a preset.

With no arguments and no output terminal, setup prints an agent guide on
stdout and exits `0` without configuring the host. It lists detected
sources, recording disclosures, choices and commands, browser sign-in
handoffs, and verification. An agent asks the person before selecting sources
or enabling cloud sync, then runs explicit unattended flags. `hyp setup
--guide` prints the same guide even on a terminal; use this flag alone.
Cloud login from an agent shell needs `hyp remote login --no-browser` (print
the sign-in URL) or `--browser` (open it); without either flag piped stdin is
treated as a static token. After setup with `--github`, `hyp github login`
opens the authorization page (`--no-browser` prints the URL and device code
instead). The person completes each browser sign-in while the command waits.

`--dry-run` reports what would be written and writes no configuration,
including with `--from-file`. It still refuses an existing configuration
without `--force`, exactly where a real run would.

```sh
hyp setup --source claude --client claude --export keep-local --yes
```

Success returns `0`. Invalid flags return `2`. A refused overwrite, an unknown
preset, or a `--from-file` configuration that cannot be read or does not
validate returns `1`. A failed daemon install is normally not fatal: setup
returns `0` and prints a note to run `hyp daemon install`, so a zero exit does
not prove the background service was installed. Refusing to persist a service
against a non-durable CLI path, which an `npx` run without a global install
hits, returns `1` instead.

### `hyp status`

```text
hyp status [--verbose] [--json]
```

Collects one read-only health snapshot without activating plugins. By default it
prints a summary: daemon state, storage, each client's attach state and sharing
policy, first-sync state (the pending deadline, or when the last early release
happened and its caller), and an Attention section whose `Next:` lines are the
commands to run. `--verbose` adds the inventory behind that summary:
configuration, active plugins, sources, sinks, cache, recent errors, proxy
trust, maintenance, recent clients, capture health, and the `repair:` lines
under each diagnostic. Configured and live listener endpoints and endpoint
drift are reported by `hyp client status`. Use `--json` for the stable machine
form; `--verbose` does not change it. In `--json`, `first_sync_release` holds
the last early release of the first-sync review hold (its time, deadline,
caller and method), or `null` if there was none.

```sh
hyp status --json
```

### `hyp ask`

```text
hyp ask ["question"]
```

With no argument, asks which skill would be useful to add based on your history.
HypAware measures the last 30 days of recorded history, writes the evidence into
`<HYP_HOME>/ask` (one folder,
rewritten each time), and starts a recorded AI client in that folder to answer
with one skill. Recorded means attached, or configured with no attach marker
to write (Codex in its transcript mode); its CLI must also be on `PATH`. If
more than one such client could be started, it asks which. A run that cannot
prompt (input or output is not a terminal, or `HYP_NO_TUI=1`) prints the
question and launches nothing, gathering no evidence; unlike the with-question
path below, it takes no fallback client.

With a question, skips the gather and starts a client on that question in the
current directory, asking which client should answer when more than one could.
A run that cannot prompt (input or output is not a terminal, or `HYP_NO_TUI=1`)
takes the first client of the offered set rather than failing. The offered set,
on the picker too, is in ascending order of client id (`claude` before
`codex`), compared character by character rather than by locale, so a newly
recorded client whose id sorts earlier becomes the first. The pick is also
time-bounded on a terminal: unanswered for 10 seconds, it takes that same
first client and says so on stdout (`No answer at the client prompt - starting
the first one.`). The first keypress lifts the deadline, so a pick someone is
answering is never cut short. The client does not receive the bare question:
it is framed with an instruction to look the answer up in the recorded
sessions with `hyp query` first, and the typed question follows verbatim.

The client takes over the terminal. An empty cache or a declined selection
succeeds. No gatherable evidence returns `1`. When no recorded client can be
started, `hyp ask` prints the same error with or without a question and returns
`1`; that check comes first, so it applies on an empty cache too. The error
says which half is missing: a client CLI that is on `PATH` but not recorded is
answered with the `hyp client attach` command to run, and no client CLI on
`PATH` at all is answered with the binaries it looked for, since an attach
would not give it anything to start. That second refusal also names any
recorded client it cannot start, since neither an install nor a `PATH` fix
would make one of those launchable either: only Claude Code and Codex declare
how to be started on a question, so a recorded Cursor, OpenClaw, OpenCode, Pi
or Claude Desktop is named there instead. In that second case, if a recorded
client has the `hypaware-query` skill installed (a Claude or Codex desktop app
with no CLI), `hyp ask` also prints the prompt to paste into the app: the typed
question framed for `hyp query`, or for the bare form a version of the skill
question that looks through the history itself, since no evidence is gathered
for an app it cannot start. The prompt is the only thing written to stdout, so
`hyp ask | pbcopy` copies it; the exit status is still `1`, because nothing was
started. A process-start failure returns `1` when a question was supplied; bare
`hyp ask` currently reports that failure but still exits `0`. Its exit status
therefore does not prove a client started.

```sh
hyp ask "which sessions changed the authentication module"
```

### `hyp usage`

```text
hyp usage [--page] ["instructions"]
```

Starts a recorded AI client that shows, in the chat, what your Claude Code and
Codex sessions went into over the last 7 days: themes, the pieces of work under
each, output tokens, and the pull requests tied to each where HypAware can see
them. It then offers up to three suggestions for making your work with agents
easier and answers the one you pick. Guided setup offers to run it as its last
step, and the agent setup guide ends on the same offer.

`--page` makes a self-contained HTML page of the same view instead, written to
`~/hypaware-reports`. Optional quoted instructions change the window or the
focus.

The instructions and scripts the client follows ship inside `hyp`. Nothing is
installed into the client's skills. The client starts in `<HYP_HOME>/usage`,
not the current directory, with its normal permissions, and works in
`<HYP_HOME>/usage/latest`. That folder is emptied at the start of every run, so
the numbers, groupings and answers are worked out fresh each time and nothing
is reused from an earlier run. Answers stay in the chat.

Recorded means what it does for `hyp ask`: attached, or configured with no
attach marker to write, with its CLI on `PATH`. If more than one such client
could be started, it asks which, with the same 10-second deadline and the same
order (ascending client id). With `HYP_NO_TUI=1`, or input that is not a
terminal, it starts the first.

When output is not a terminal, the caller is taken to be an agent already in a
session. `hyp usage` then starts no client: it empties the same folder and
prints the instructions for that agent to follow, and returns `0`. This needs
no startable client. `hyp usage | cat` shows what would be handed over.

Pull requests are optional. They come from HypAware's GitHub capture when the
machine has it and from `gh` when it is installed and signed in. With neither,
the view is the task list alone. A piece of work shown without a pull request
means none was seen for it, not that none was opened. Only Claude Code and
Codex sessions are charted; a window with no such sessions is reported in
words, after one retry over the last 30 days.

```sh
hyp usage
hyp usage --page
hyp usage "the last 14 days"
```

A started client or a declined client pick returns `0`. No startable recorded
client, or a client that fails to start, returns `1`. Invalid flags return `2`.
The exit status does not show whether the client finished the view.

## Query recorded data

```text
hyp sql <sql>
hyp grep <pattern>
hyp query <subcommand> [args...]
```

`hyp sql` and `hyp grep` are top-level commands. Use `hyp query --help` to list
the query subcommands available in the current configuration:

```sh
hyp query --help
```

Typed query commands accept shared rendering controls such as `--format`,
`--output`, `--max-cell`, and `--max-bytes`. They also accept
`--refresh never|auto|always` for local cache refresh and `--remote [TARGET]`
for remote execution when the command is a remote-capable typed verb. You
can't request an explicit local refresh and remote execution together.
With `--remote`, an operator can add `--org <label|*>` to read one org by
label or every org the account may read. It is rejected without `--remote`,
and the remote records each such read in that org's audit trail.

### `hyp query overview`

```text
hyp query overview [--json] [--sql] [--days <n>] [--include-local-only]
```

Prints a local summary of token use, models, daily activity, repositories, and
tools. It chooses a bounded date window unless you set `--days`. `--sql` prints
the underlying queries. `--include-local-only` can place private local content
in output, so use it only in a context that won't be recorded or shared.

```sh
hyp query overview --days 30
```

The command is read-only and local-only. It returns `1` if no AI traffic
dataset is registered.

### `hyp sql`

```text
hyp sql <sql> [--include-local-only] [--format <fmt>] [--output <file>] [--max-cell <n>] [--max-bytes <n>] [--remote <target> [--org <label|*>]]
```

Runs one read-only `SELECT` statement against registered datasets. Local
queries refresh the cache automatically by default and hide local-only rows
from callers that can sync. A bare `--remote` selects the default target;
`--remote TARGET` selects a named target. Formats are `table`, `json`, `jsonl`,
and `markdown`.

```sh
hyp sql "select count(*) as rows from ai_gateway_messages"
```

A malformed flag or a missing statement returns a usage error. The statement
itself is parsed during the run, so invalid or non-read-only SQL returns `1`,
as do query and output failures. A `--remote` failure splits on
who refused: an unregistered target, no stored credential, or a stored login
the identity endpoint reports as revoked or expired returns `2`; a failure at
the remote itself returns `1`, whether a transport error, an error the remote
reports, a credential it rejects, or an `--org` refusal.

### `hyp grep`

```text
hyp grep <pattern> [--regex] [--session-id <id>] [--chain-id <id>] [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--limit <n>] [--include-local-only] [--format <fmt>] [--output <file>] [--max-cell <n>] [--max-bytes <n>] [--remote <target> [--org <label|*>]]
```

Provided by `@hypaware/grep`, which standard capture setups enable. An explicit
`enabled: false` entry keeps it disabled. An existing configuration gains the
plugin automatically on startup; the migration backs the local config up before
writing it. With a read-only config, search remains available for the current
process and a warning reports that persistence failed.

Searches recorded `ai_gateway_messages` text without SQL. The pattern is a
case-insensitive substring by default, or a regular expression with `--regex`.
Hits arrive newest first, one row per matched column, each carrying
`session_id`, `message_id`, and `part_id` locators you can pivot into
`hyp sql`. The default limit is `50` and the ceiling is `1000`. A larger
value is a usage error naming the maximum, not a quiet 1000, and so is a value
the flag cannot use at all (`0`, negative, fractional) rather than a quiet 50.

Only these columns are searched: `content_text`, `tool_name`, `session_id`,
`conversation_id`, `agent_id`, `model`, `cwd`, `git_branch`, `git_remote`. Zero
hits is not evidence the text is absent from `system_text`, `tools`,
`tool_args`, `attributes`, or `raw_frame`; read those with `hyp sql`.

Local search scans the cache directly without building or reading indexes.
Narrow the date range on large histories to reduce scan work. A remote target
keeps its own hypgrep indexes. Local-only rows are withheld with
a count on stderr, exactly as in SQL, and `--include-local-only` is the same
informed-consent override. `--remote TARGET` runs the same search remotely,
which enforces its own visibility: `--regex` is operator-only there, and
`--include-local-only` is rejected.

```sh
hyp grep "connection refused" --from 2026-08-01 --format json
```

An unknown flag returns a usage error, and so does any `--from`/`--to` that
cannot select a day: one not shaped `YYYY-MM-DD`, or a `--from` later than the
`--to`. Both would otherwise prune every file and render an empty answer that
reads like "nothing is recorded". A pattern the search cannot use is a usage
error too: an invalid regular expression under `--regex`, or one longer than
1024 characters. Those day and pattern checks are local: `--remote` hands the
request to the remote, which applies its own argument rules and its own codes
(the flag-shape and `--limit` checks still run locally, before the request is
sent). Search or output failures return `1`.

### `hyp query schema`

```text
hyp query schema <dataset> [--format <fmt>] [--json] [--output <file>] [--remote [<target>] [--org <label|*>]]
```

Prints the registered columns for one dataset. It doesn't open the dataset's
source. A dataset that declares no columns (an S3 query source with no
`schema`, for example) prints `columns: none declared` rather than a count:
SQL still resolves the source's columns when a query runs, and the output
names a query that shows them.

Without `--remote` it reads this machine's registry. With `--remote` it reads
the remote's schema for that dataset instead, resolving the target the same
way `hyp sql` does: a bare `--remote` selects the default target,
`--remote TARGET` selects a named target, and `--org` (only with `--remote`)
selects an organization. A failed remote lookup never falls back to the local
registry: it prints nothing on stdout and exits with the same codes as a
`hyp sql --remote` failure.

Formats are `table` (the default), `json`, `jsonl`, and `markdown`; `--json`
is shorthand for `--format json`. `--output` writes the rows to a file and
prints a receipt. Schema output is always complete, so `--max-bytes` and
`--max-cell` are rejected with a usage error, as is `--refresh`. A dataset the
remote doesn't serve is a remote failure. Locally, an unknown dataset returns
`1` under `--format`, `--json`, or `--output`; the default table output prints
a "no dataset registered" note and returns `0`.

```sh
hyp query schema ai_gateway_messages
hyp query schema ai_gateway_messages --remote team --format json
```

### `hyp query graph`

Plugin: `@hypaware/context-graph`.

```text
hyp query graph <node> [--depth <depth>] [--type <type>] [--edge-type <edge_type...>] [--direction out|in|both] [--limit <limit>] [--include-local-only] [--format <fmt>] [--output <file>] [--max-cell <n>] [--max-bytes <n>] [--remote <target> [--org <label|*>]]
```

Resolves a node ID, natural key, or label, then walks the activity graph in
breadth-first order. Use `--type` to resolve an ambiguous seed, repeat
`--edge-type` to restrict relations, and use `--direction` to control edge
direction. The default depth is `1`, direction is `both`, and limit is `100`.
The parser also accepts `--json` for the command's structured result.

```sh
hyp query graph src/app.js --type File --depth 2 --direction in
```

This command is read-only and supports remote execution. An unresolved or
ambiguous seed returns `1`; invalid arguments return `2`. If the graph is
empty, build it with `hyp graph project`. If its nodes are there but their
names are blank after an upgrade from an earlier release, run
`hyp graph project --refresh` once.

### `hyp query vector`

Plugin: `@hypaware/vector-search`.

Requires active `@hypaware/vector-search` and a configured embedder provider,
such as `@hypaware/embedder-openai`, plus at least one configured vector index.

```text
hyp query vector <query> [--index <name>] [--dataset <name>] [--top-k <n>] [--no-refresh] [--format <fmt>] [--max-cell <n>] [--max-bytes <n>]
```

Embeds the query and searches configured local vector shards. Automatic
refresh can write index data and call the configured embedder. `--no-refresh`
uses the shards as they are. This command is local-only; it doesn't accept
remote execution.

```sh
hyp query vector "daemon restart failure" --top-k 5 --format json
```

## Generate and manage reports

```text
hyp report <subcommand> [args...]
```

Use `hyp report --help` to list report operations:

```sh
hyp report --help
```

`generate` and `save` are local. The other report commands use a remote
target and resolve the default remote if `--remote` is omitted. `publish`,
`recommend`, `mark`, and `delete` require a write-capable credential.

### `hyp report generate`

```sh
hyp report generate
hyp report generate "Cover last week and focus on repeated debugging work"
```

Launches a recorded AI client with its installed `hypaware-report` skill in
the caller's current working directory. Recorded means what it does for
`hyp ask`: attached, or configured with no attach marker to write (Codex in
its transcript mode). Its CLI must also be on `PATH`, and the
`hypaware-report` skill must already be installed for it. Optional quoted
instructions set the scope (this machine or the team), the period, or the
focus; the skill asks for any it still needs, suggesting the last 7 days
including today, and compares the period with the preceding period of the same
length. If more than one such client could be started, it asks which;
a run that cannot prompt (input or output is not a terminal, or `HYP_NO_TUI=1`)
takes the first client of the offered set rather than failing. The set is in
the order `hyp ask` uses: ascending client id. That pick is
also time-bounded on a terminal: unanswered for 10 seconds, it takes that same
first client and says so on stdout (`No answer at the client prompt - starting
the first one.`), and the first keypress lifts the deadline. The client keeps
its normal permissions, and the session is recorded under the current
directory's own usage class: this is not session isolation, so excerpts it
reads out of `local-only` history are quoted into a transcript that syncs if
the directory you typed the command in does
([PRIVACY.md](PRIVACY.md#marking-directories)). No remote login is required,
and nothing is published unless requested.

The skill drafts `./hypaware-report-<from>-to-<to>/report.md` and linked
pages, using `-2`, `-3`, etc. if the folder already exists, unless you request
another destination, and once the report is reviewed runs
`hyp report save` on that folder, which moves it into `$HYP_HOME/reports`.
A declined pick starts nothing and succeeds; no recorded client carrying the
skill, or a process-start failure, returns `1`. The exit status covers the
launch only, never whether report generation completed. `hyp report list`
shows the saved report; `hyp report publish <name> ...` shares it.

### `hyp report save`

```text
hyp report save <dir> [--keep]
```

Moves a finished report folder into the store, `$HYP_HOME/reports/<name>/`
(`~/.hyp/reports` unless `HYP_HOME` is set), where `hyp report list` finds it
and `hyp report publish <name>` takes it by name. The skill ends with this
step so an agent never writes under your home directory itself.

The folder is held to the publish allow-list before anything moves: it must
hold `report.md` and otherwise only `comparison.md`, `work.md`,
`automation.md`, `repeated-work.md`, `usage.md`, `health.md`, and
`recommendation-<slug>.md` as regular files. A stray file (a working ledger,
`.DS_Store`) is named and the command exits `2` with nothing created. The
folder keeps its name, which must be a plain directory name with no hidden
prefix; a taken name gets `-2`, `-3`, etc. rather than overwriting. By default
the source folder is removed once its pages are copied: only those pages are
unlinked and the folder removed with a plain `rmdir`, so a file that appeared
since is left where it is and named. `--keep` copies and leaves the draft.

```sh
hyp report save ./hypaware-report-2026-08-01-to-2026-08-31
```

```text
saved hypaware-report-2026-08-01-to-2026-08-31 to /Users/me/.hyp/reports/hypaware-report-2026-08-01-to-2026-08-31
  list: hyp report list --local
  publish: hyp report publish hypaware-report-2026-08-01-to-2026-08-31 --kind usage-review --period 2026-08-01-to-2026-08-31
```

The period on the publish line is read off the folder name the generator
chose; a name in another shape leaves a `<period>` placeholder to fill in.

### `hyp report publish`

```text
hyp report publish <file-or-dir> --kind <kind> --period <period> [--title <title>] [--org <org>] [--remote <target>]
```

Uploads Markdown for the remote to render. The source is a path, or the name
of a saved report (`hyp report list --local`), which resolves to
`$HYP_HOME/reports/<name>` when no such path exists here. A single file must
be `.md` or `.markdown`, sent as `text/markdown`. A folder must contain `report.md` at
its root and may otherwise contain only `comparison.md`, `work.md`,
`automation.md`, `repeated-work.md`, `usage.md`, `health.md`, and
`recommendation-<slug>.md` (slug: lowercase `[a-z0-9][a-z0-9-]*`).
The legacy `change-<slug>.md` spelling is also accepted. HTML,
images, client assets, subdirectories, and symlinks are rejected before any
upload. The remote renders the HTML; there is no local render step in the
publish path. The remote identifies repeat uploads by content hash. `--org`
applies only to an operator credential that can name an organization.
On HypAware Cloud, a published report emails the organization's members,
following the organization's and each member's email settings
([Notifications](NOTIFICATIONS.md)).

```sh
hyp report publish hypaware-report-2026-08-01-to-2026-08-31 --kind usage-review --period 2026-08
```

### `hyp report list`

```text
hyp report list [--local] [--kind <kind>] [--period <period>] [--limit <n>] [--before <publishedAt>] [--org <org>] [--json] [--remote <target>]
```

Lists the newest reports you can open in the selected organization: the team's,
your own personal ones, and, if you are an organization admin, any for admins.
Other members' personal reports are never in this list. An admin who knows the
kind, period and ID of one marked for its member and the admins can still open
it, with [`hyp report get <kind> <period> <id>`](#hyp-report-get). After those
come this host's saved reports (`$HYP_HOME/reports`, as `hyp report save` leaves
them) in their own section, newest first by `report.md` mtime, at most 100
with the rest counted. A host with nothing saved prints no section.
`--local` prints the saved section alone, with no remote read, and takes none
of the remote's selectors or filters. When nothing selects or filters the
remote and it cannot be read, the saved reports are still listed under a
one-line warning and the command exits `0`; `--remote`, any filter, or
`--json` keeps the failure and its exit code. `--json` prints the remote's
records alone, so `--limit` bounds the array and the last row's `publishedAt`
is the next `--before`; `--local --json` prints the saved reports, one row
each as `{ "source": "local", "name", "path", "modifiedAt" }`.

```text
saved reports (/Users/me/.hyp/reports):
  2026-09-02T10:00:00.000Z	local	hypaware-report-2026-08-01-to-2026-08-31
  publish one: hyp report publish <name> --kind <kind> --period <period>
```

An empty remote list
succeeds. After its title, a report says who it is for, in the dashboard's
words: `For the team`, `For admins`, `For you and your admins`, or `Only you`.
A report with no title shows `(no title)` there. A remote that does not say
adds nothing. A report the server recorded as incomplete ends its line with a
notice: `incomplete:` and then `N of M slices analyzed` when the survey
analyzed fewer slices than it found, `N days not inventoried` for days it
could not list, and `generation cut short` when generation stopped early,
joined by `;`. A complete report, or one the server recorded nothing about,
has no notice. Each report's recommendations follow its line, one per line, as the
minted id, its state in brackets, the `recommendation-<slug>` page the id
names, and the page's title, with its thesis on the line below. The state is
the one the remote supplies, such as `open`, `in_progress`, `applied`, or
`dismissed` as last recorded with `hyp recommendation mark`. The label appears only
when the remote supplies a nonempty state, and an explicit `open` shows
`[open]`. A missing, empty, or malformed status, as from a remote that records
none, shows no label: a missing status does not say the recommendation is
open. The page is the artifact path
`hyp report get` takes. A remote that does not read the page's opening at
publish, or a report published before it did, lists the id and page alone.
`--json` prints the records whole, `recommendations` included, with who a
report is for as the remote's `readers`: `team`, `admins`, `person`, or
`person_before`.

```text
  2026-08-24T09:00:00.000Z	usage-review/2026-W34	REPORT_ID	48213 bytes	Usage review	For the team	incomplete: 3 of 5 slices analyzed
      hyprec-0123456789abcdef	[applied]	recommendation-batch-the-retries	Batch the retries
          Every retry is its own call, 506 times a month. One queue fixes it.
      hyprec-fedcba9876543210	recommendation-tenant-check
```

The recommendations themselves, flat across reports and including ones
published on their own, are listed by
[`hyp recommendation list`](#hyp-recommendation-list).

```sh
hyp report list --kind usage-review --limit 10 --json
hyp report list --local --json
```

### `hyp report get`

```text
hyp report get <kind> <period> <id> [path] [--output <file>] [--org <org>] [--remote <target>]
```

Fetches a report's entry document or one artifact. Without `--output`, it
writes the exact bytes to standard output, including binary artifact bytes.
A `path` with no extension of its own is tried as given and then as
`.md` and `.html`, so the `recommendation-<slug>` stem `hyp report list`
prints fetches that page without spelling out how it was published.

```sh
hyp report get usage-review 2026-W34 REPORT_ID --output ./usage-review.html
```

For a report that `hyp report list` shows, replace `REPORT_ID` with the ID it
prints.

A recommendation's page is read by id with
[`hyp recommendation get`](#hyp-recommendation-get).

### `hyp report delete`

```text
hyp report delete <kind> <period> <id> [--yes] [--org <org>] [--remote <target>]
```

**Warning:** This operation permanently deletes the report and its artifacts
for everyone who can open it. It prompts on a terminal. A non-interactive call
without `--yes` refuses with exit code `2`.

Who can delete a report depends on who it is for, in the words of
[`hyp report list`](#hyp-report-list):

- `For the team`: the member who made or published it, and organization admins.
- `For admins`: organization admins.
- `For you and your admins`: the member it is for. An organization admin can
  delete it only after that member was removed from the organization and has not
  been added back or signed in again since. If an invite to the organization, or
  a domain it claimed, still covers the email address they last signed in with,
  an admin cannot delete it. Nor can an admin if the member was removed before
  the server began to record removals.
- `Only you`: the member it is for, and nobody else in the organization.

```sh
hyp report delete usage-review 2026-W34 REPORT_ID
```

Replace `REPORT_ID` with the reviewed report ID. Avoid `--yes` during manual
work so you can confirm the target.

A recommendation published on its own is deleted with
[`hyp recommendation delete`](#hyp-recommendation-delete).

## Work with recommendations

A recommendation is one proposed change with the evidence for it. It is
either a page of a published report or published on its own; both kinds are
listed together and share one id form. `hyp rec` is a short alias for
`hyp recommendation`. The forms these commands replace still run:
`hyp report recommend`, `hyp report mark`, `hyp report list --recommendations`
and a lone recommendation id given to `hyp report get` or `hyp report delete`.

### `hyp recommendation list`

```text
hyp recommendation list [--status <state,...>] [--standalone] [--kind <kind>] [--period <period>] [--limit <n>] [--before <publishedAt>] [--org <org>] [--json] [--remote <target>]
```

Lists the recommendations themselves, flat, newest
first, from the remote's recommendation index: id, state in brackets (shown only
when the remote supplies one), the publish
time (the parent report's, or the recommendation's own for one published with
`hyp recommendation publish`), the parent report as
`kind/period/id` (or `standalone` for one published with `hyp recommendation
publish`), and the title, with the thesis below. It has no coverage
notice, because the recommendation index does not carry the report's
coverage; `hyp report list` shows it. `--status <state,...>`
filters by state; an unknown state is refused before any request.
`--standalone` lists only the ones published on their own. A remote that
predates the recommendation index returns `1` and says so. `--kind` and
`--period` filter on the parent report, so with either one, a
recommendation stored on its own is not listed. One published before the
remote stored them that way is a report of kind `recommendation`, so
`--kind recommendation` still lists it, as `standalone`. `--limit` and
`--before` apply to every row. `--json` prints the remote's recommendation rows whole.

```text
  hyprec-fedcba9876543210	[open]	2026-10-03T09:00:00.000Z	standalone	No python3 on the runner
  hyprec-0123456789abcdef	[in_progress]	2026-08-24T09:00:00.000Z	usage-review/2026-W34/REPORT_ID	Batch the retries
      Every retry is its own call, 506 times a month. One queue fixes it.
```

```sh
hyp recommendation list --status open,in_progress
hyp recommendation list --standalone
```

### `hyp recommendation get`

```text
hyp recommendation get <id> [--output <file>] [--org <org>] [--remote <target>]
```

Takes a recommendation id (`hyprec-` and its token, like `hyprec-qcyx22sjav`,
as `hyp recommendation list` prints it). It resolves
the id to its page, in its report or on its own, and prints that page
(Markdown, or HTML when the report was published without it) with a `Citations from the report record` tail: the turns the page
cites as `evidence:N`, numbered to match, and the queries the report ran to
reach the recommendation, verbatim in `sql` blocks, and then a `Status`
section: the current state with its reason, links, who recorded it and when,
followed by the history one line per event, oldest first. A change a report
made names that report (`by report <kind> <period> (<id>)`, or
`by a report (recurrence)` for a reopen), never the person who published it. A
recommendation nobody has marked reads `State: open (never marked)`. This is the read to make
from inside an AI client session when asked to fix a recommendation by id.

Ten-character ids like `hyprec-qcyx22sjav` need HypAware 1.51.0 or newer. An
older `hyp` refuses one: `fix` and `recommendation mark` say it is "not a
recommendation id", and `report get <id>` prints its usage line. The id is fine;
run `hyp update` (see [updating and recovery](CLI.md#update-hypaware)) and try
again.

```sh
hyp recommendation get hyprec-0123456789abcdef
```

```text
## Status

State: applied
Reason: Landed in hyparam/hypaware#912
Link: https://github.com/hyparam/hypaware/pull/912
By: email:dev@example.com (via cli)
At: 2026-10-03T18:21:07.000Z

History, oldest first:

- 2026-10-01T09:00:00.000Z  in_progress  by report usage-review 2026-W40 (rpt-0123abcd): Started on two hosts
- 2026-10-03T18:21:07.000Z  applied  by email:dev@example.com  via cli: Landed in hyparam/hypaware#912 https://github.com/hyparam/hypaware/pull/912
```

### `hyp recommendation publish`

```text
hyp recommendation publish <file.md> [--title <title>] [--org <org>] [--remote <target>]
```

Publishes one recommendation page on its own, with no report around it, for
an analysis that yields a single recommendation. The file must be `.md` or
`.markdown` and is written like a `recommendation-<slug>.md` page inside a
report: the first `# ` heading is the title (`--title` overrides it) and the
bold paragraph under it is the thesis. A page with no heading and no `--title`
is refused before upload. The remote stores the page as a recommendation of
its own, with no report around it, mints the `hyprec-` id, and renders it.
`hyp recommendation list` lists it as `standalone`, and
`hyp recommendation get <id>` serves the page. A repeat upload of the same content
on the same UTC day answers with the existing id (`already published`). A
recommendation published before the remote stored them this way stays a
report of kind `recommendation` whose period is its publish date, and
`hyp report get recommendation <period> <id>` still serves it. A remote that predates the standalone route returns `1` and says
so. Requires the publisher role, like `publish`.

```sh
hyp recommendation publish ./recommendation-no-python3.md
```

```text
published hyprec-0123456789abcdef (standalone)
  view: hyp recommendation get hyprec-0123456789abcdef
```

### `hyp recommendation mark`

```text
hyp recommendation mark <id> <open|in_progress|applied|dismissed> [--reason <text>] [--link <url>]... [--org <org>] [--remote <target>]
```

Records what became of a recommendation. The id is the one `hyp recommendation list`
prints (the legacy `rec-` spelling is accepted). The state is the remote's
vocabulary: `open`, `in_progress`, `applied`, or `dismissed`; any state may
follow any other, so reopening is the same verb. `--reason` (one line, up to
2000 characters) is required for `dismissed` and optional otherwise; a
dismissal without one is refused with exit `2` before any request. `--link`
is repeatable and takes absolute `http(s)` URLs, the pull request that landed
the change most of all (up to 8; a value with a literal comma is split on it,
so percent-encode one). An empty `--link` is refused with exit `2` rather than
recorded as no link. The event is appended on the remote with `via: cli`;
nothing is kept locally. The receipt is the new state line with the reason
and links as recorded. An unknown id, or a remote that predates the status
route, returns `1` and names both readings. Requires the publisher role, like
`publish`.

```sh
hyp recommendation mark hyprec-0123456789abcdef applied --reason "Landed in hyparam/hypaware#912" --link https://github.com/hyparam/hypaware/pull/912
hyp recommendation mark hyprec-0123456789abcdef dismissed --reason "The retry loop was removed in 1.39"
```

```text
marked hyprec-0123456789abcdef [applied]	Batch the retries
  reason: Landed in hyparam/hypaware#912
  link: https://github.com/hyparam/hypaware/pull/912
```

### `hyp recommendation delete`

```text
hyp recommendation delete <id> [--yes] [--org <org>] [--remote <target>]
```

**Warning:** This permanently deletes a recommendation published on its own,
for every member of the organization. It prompts on a terminal; a
non-interactive call without `--yes` refuses with exit code `2`.

The id is as `hyp recommendation list` prints it. A recommendation that is a page of a report is not
deleted, including a standalone one that a remote from before standalone
records published as a one-page report. The command says a report is deleted
whole, prints the `hyp report delete <kind> <period> <id>` command for that
report, and returns `1`. An unknown id deletes nothing and returns `1`.

```sh
hyp recommendation delete hyprec-0123456789abcdef
```

### `hyp insight get`

```text
hyp insight get <id> [--remote <target>]
```

Prints one of the server's daily insights as Markdown: the problem, the goal
(what will be true once it is dealt with), its likely cause, what was not established, the proposed fix, the recorded moments behind
it, and who closed it. Copy the id from the Insights feed. Insights are open to
HypAware Cloud operators signed in with `hyp remote login`, and an id is looked
up in the organization that session is for. A malformed id returns `2`. An
unknown id, or a server too old to look one up, returns `1`.

```sh
hyp insight get hypins-qcyx22sjav
```

### `hyp insight mark`

```text
hyp insight mark <id> <open|fixed|dismissed> [--reason <text>] [--link <url>]... [--remote <target>]
```

Closes an insight as `fixed` or `dismissed`, or opens it again. A closed insight
leaves the feed for the whole team. `--link` is repeatable and takes absolute
`http(s)` URLs, such as the pull request (a value with a literal comma is split
on it, so percent-encode one). `--reason` says why, and later runs read it.
Neither is required. The server keeps who did it and when.

```sh
hyp insight mark hypins-qcyx22sjav fixed --link https://github.com/hyparam/hypaware/pull/912
hyp insight mark hypins-qcyx22sjav dismissed --reason "Expected during the migration"
```

### `hyp fix`

```text
hyp fix [id] [--kind <kind>] [--period <period>] [--limit <n>] [--org <org>] [--remote <target>]
```

Starts a recorded AI client on one recommendation, in the current directory.
The id is the one `hyp recommendation list` prints. HypAware
resolves it to its report (or, for one stored on its own, to its own
page), checks the recommendation page still exists, and
starts the client with instructions to read it through
`hyp recommendation get <id>` and make the change in the current repository.
Nothing is written to disk. The client takes over the terminal and nothing is
pre-authorized: the client asks before running the read. The instructions end
by telling the client to record the outcome: `hyp recommendation mark <rec-id> applied
--reason "<one line>" --link <PR url>` once the change is landed, or
`hyp recommendation mark <rec-id> dismissed --reason "<why>"` if the recommendation
should not be done, with the run's `--org` and `--remote` carried along.

The id can also be an insight's (`hypins-...`), copied from the Insights feed.
The client is then told to read it with `hyp insight get <id>`, to check that
the problem is real, to give you a short plan and wait for your go-ahead before
it changes anything, and to record the outcome with `hyp insight mark`. An
insight with no known fix is given as a question to answer. `--org` does not
apply to an insight, and the picker does not list them.

With no id on a terminal, it asks in two steps: first which report, newest
first, each with its publish date and how many recommendations it carries
(a report with none is not offered). Recommendations stored on their own
are in no report, so they come last as one group, "Standalone
recommendations". Then it asks which of that report's
recommendations, labeled by the page's title and described by its thesis
when the remote lists them, else by the page name. Escape on the second
list
returns to the first. `--kind`, `--period` and `--limit` narrow which reports
are offered; `--limit` also bounds the standalone group, and with `--kind` or
`--period` the group is not offered. Without a terminal, or with `HYP_NO_TUI=1`, the id is required
and omitting it there returns `2`. The client offer set is the recorded one
`hyp report generate` draws on, without the skill requirement: attached, or
configured with no attach marker to write, and with its CLI on `PATH`. If
more than one such client could be started, it asks which; a run given an id
that cannot prompt takes the first of that set, in the order `hyp ask` uses:
ascending client id. That pick is also time-bounded
on a terminal: unanswered for 10 seconds, it takes the first of that set and
says so on stdout (`No answer at the client prompt - starting the first
one.`), and the first keypress lifts the deadline. The report and
recommendation listings above each have their own 10-second deadline, which
starts when that list is shown and is lifted by the first keypress on it;
going back to the first list starts a fresh one. A listing left unanswered
picks nothing and starts nothing: it prints `hyp fix: no answer at the
picker - nothing started.` with the usage line to stderr and returns `2`. A
declined pick succeeds, as does a listing that carries no
recommendations. A malformed id returns `2`. An unknown id, a recommendation
page the report no longer carries, a standalone recommendation with no page,
no launchable client, or a process-start
failure returns `1`.

```sh
hyp fix hyprec-0123456789abcdef
hyp fix --kind usage-review
```

## Send data now

### `hyp sync`

```text
hyp sync [instance] [--history <client|all>] [--yes] [--dry-run]
```

Prints a destination and exclusion plan, then forces the selected sink or
every configured sink to export. `--dry-run` sends nothing. It asks for
confirmation only on a newly enrolled host whose first-sync review hold is
still open: there a confirmed all-destination sync (a typed `y` or `--yes`)
releases the hold early. A single-instance sync can't
release that hold.

An early release replaces the hold with a receipt,
`hypaware/usage-policy/first-sync-release.json`, and adds a
`sync.first_sync_hold_released` line to `hypaware/logs/daemon.log`. Both record
the release time, the deadline, the caller, and the method (`prompt`,
`yes-flag`, or `organization`). The receipt keeps only the latest release. When
the environment shows a recognized AI agent (Codex, Claude Code, or Cursor's
agent), the caller is `agent-yes-flag` with `--yes` and `agent-pty` without it.
It is `organization` when the organization's `"first_sync_hold": false` ended
the hold, and `unknown` otherwise. The caller is a hint read from environment
variables, not authentication: a person and an agent HypAware does not
recognize both read `unknown`. If `hyp sync` cannot write the receipt, the hold
stays, nothing is sent, and the command returns `1`. `daemon.log` also records
when a hold is created (`sync.first_sync_hold_created`), when one expires
(`sync.first_sync_hold_expired`, with no receipt), and each destination's first
successful export after the daemon starts or reloads its configuration
(`sink.export_batch.ok`). These lines hold times, labels, and counts, never
recorded content, paths, or credentials.

`--history <client>` is a separate mode: it previews and, after its own
confirmation, replays that client's locally retained history to the
destinations that support a replay, leaving the ordinary sink watermarks
untouched. The client must already be syncing (`hyp privacy client <client>
sync`), and a replay cannot release the first-sync review hold.

`--history all` replays every client this machine has retained AI-gateway
history for, under one plan and one confirmation, for example after this
machine joins a different organization. The plan lists each replay
destination, one row count per client, the rows privacy policy withholds, and
any destination that cannot replay. A destination that leaves the machine is
shown with the organization it sends to, read from this machine's stored login
(`org unknown` when that cannot be read; the command still asks). A client
still marked `local-only` is skipped and named in the plan rather than
refused. Like the single-client form, it replays only `ai_gateway_messages`,
leaves the watermarks untouched, and refuses with `2` while the first-sync
review window is open; run `hyp sync` first. A client whose replay fails does
not stop the others: the command returns `1`, and a rerun is safe because the
server drops rows it already holds. Without a terminal it refuses with `2`
unless you pass `--yes`. `--dry-run` prints the plan and sends nothing.

```sh
hyp sync --dry-run
```

Any sink failure returns `1`. While the first-sync review window is open, a run
that finds no configured destination returns `3`: nothing was sent, and the
window still stands. `--dry-run` and `--history` still return `0` there, as
they do with no window open: neither can end the window, so neither has an
early release to report. Avoid `--yes` until you have reviewed the plan.

## Control the current session

Available through the [recorder plugins](#plugin-owned-commands). Use
`hyp session --help` to inspect the shared controls:

```text
hyp session <subcommand> [args...]
```

```sh
hyp session --help
```

If you omit the session ID, HypAware derives it from a supported Claude Code,
Codex, Pi or OpenCode context (`OPENCODE_SESSION_ID`, which OpenCode 2.0.19 and
later sets and HypAware's plugin sets on 1.x).
From a separate terminal only a Codex chat resolves, through the one recent
Codex session started in that folder. It refuses rather than guessing. An ignored session is saved
under `<HYP_HOME>/hypaware/session-ignores/` and stays ignored across recorder
and daemon restarts until you unignore it. A fork has a new session ID. A Claude
fork of an ignored session is ignored automatically (see below); a Codex fork
needs its own ignore. Supported routes include the gateway, Claude telemetry,
OpenCode, Pi, Droid, and Cursor. Droid requires an explicitly verified native
session ID. Goose has no live route: pass its session ID, such as
`20261103_4` from `goose session list`, and Goose reads the saved ignore on its
next poll. The command saves it only while HypAware also records another
client through its gateway, so on a Goose-only install use
`hyp privacy ignore <dir>` on the session's working directory instead.
Crush also has no live route: pass `crush-` followed by its Crush session ID,
as the `session_id` column of its rows shows, and HypAware reads the saved
ignore on the next Crush poll. The same gateway rule applies, so on a Crush-only install use
`hyp privacy ignore <dir>` on the project directory instead.
Mastra Code has no live route either: pass `mastracode-` followed by its thread
ID, and HypAware reads the saved ignore on the next Mastra Code poll. The same
gateway rule applies, so on a Mastra Code-only install use
`hyp privacy ignore <dir>` on the project directory instead.
OpenClaw and Hermes do not support session opt-out; use
[directory controls](PRIVACY.md#marking-directories) for them.

### `hyp session status`

```text
hyp session status [session-id] [--json]
```

Checks every live recorder that advertises the shared session-control route.
Exit `0` means every recorder confirms that the session is ignored. Exit `1`
means at least one recorder confirms that it is recording. Exit `3` means the
result is unknown; assume the session is being recorded.

```sh
hyp session status
```

Folder policy remains independent. Use `hyp privacy show` to inspect it.

### `hyp session ignore`

```text
hyp session ignore [session-id] [--json]
```

Saves the exact session ID as ignored and adds it to every available
recorder's drop set. This stops future capture only. It doesn't delete existing rows. The Claude
telemetry listener deletes ignored-session bodies from its transient spool.

A confirmed ignore prints the exact command to delete what the session already
recorded, `hyp purge --session <id>`, plus its `--local-only` form.
The default form also deletes the session's rows from configured remotes. With `--json`, the same hint is a `purge` object:
`earlier_rows` (`retained`), `command`, `command_deletes_remote` (`true`), and
`local_only_command`.

A Claude fork (`claude --fork-session`, `/branch`) of an ignored session is
ignored automatically before its first exchange where the managed Claude hook
runs, and the transcript backfill does not import it. If the hook cannot save
the ignore, the fork is recorded and its warning is not shown; `hyp session
status` in the fork says whether it is ignored. The session it was forked
from and that session's other forks are normally not affected; the rare
exceptions (a fork made within 2 seconds of the lines it copied, or a clock set
ahead when they were written) are in the privacy guide. The receipt says `fork: ... excluded automatically` when that
protection is armed, and `fork protection is UNCONFIRMED` when no Claude
transcript with lines of its own is on record for the id. With `--json` this is
`fork_protection` (`armed` or `unconfirmed`). A Codex fork still needs its own
exclusion.

```sh
hyp session ignore
```

### `hyp session unignore`

```text
hyp session unignore [session-id...] [--json]
```

Removes the saved ignore and the exact session ID from the live recorder sets.
Folder policy can still prevent recording.

A Claude fork of an ignored session is ignored too, because it carries that
conversation. Releasing the fork while the session it was copied from stays
ignored would not last: it is ignored again at its next prompt. So `unignore`
refuses, removes nothing, exits `4`, and names the ignored session with the one
command that releases both: `hyp session unignore -- <id> <id>...`. With
`--json` the refusal is `status: "refused"`, `reason: "fork_of_ignored_session"`,
`ignored_ancestors` and `command`. Releasing the session a fork was copied from
is never refused; its forks stay ignored. A release of several ids prints one
receipt per id (one JSON object per line).

Exit codes: `0` released, `2` usage error, `3` no recorder could confirm,
`4` refused (nothing removed).

```sh
hyp session unignore
```

## Manage AI clients

```text
hyp client <subcommand> [args...]
```

Use `hyp client --help` to list core and active-plugin client operations:

```sh
hyp client --help
```

### `hyp client status`

```text
hyp client status [client] [--json]
```

Projects the client portion of the overall status snapshot. It reports whether
each client is configured, attached, attachable, recently active, and healthy.
For Claude, it includes OTEL endpoint drift and recorder health.

```sh
hyp client status claude --json
```

### `hyp client notice`

```text
hyp client notice <on|off> [client]
```

Turn [recording notices](CONFIGURATION.md#start-of-chat-recording-notices)
on or off for new chats. For example, `hyp client notice on claude` enables
them in Claude Code. Omit the name to update all locally configured clients
among `claude`, `codex`, `pi` and `opencode`. Notices default to off. Your
organization can require them. Recording and sync are unchanged.

### `hyp client attach`

```text
hyp client attach [client] [--dry-run] [--json]
```

Short form: `hyp attach`, which the guides use.

Starts recording this client. Writes only HypAware-managed client settings and
installs registered skills and subagents, and turns recording back on for a
client you detached. Repeating the command is a no-op. Claude Desktop has no
settings to write, so attaching it only turns its recording back on. Claude Code uses its OTEL settings
and requires version 2.1.193 or later. Gateway-backed clients require an active
gateway configuration. OpenCode installs a HypAware-owned plugin in its shared
CLI/Desktop config home and requires no gateway. `--dry-run` writes nothing.

```sh
hyp client attach claude --dry-run
```

Codex attach covers both Codex CLI and Codex Desktop because they share
`~/.codex/config.toml` and `~/.codex/sessions`.

OpenCode attach likewise covers CLI and Desktop because they share the same
XDG config home and session store.

[Factory Droid](integrations/droid.md) attach installs managed native hooks in
`~/.factory/hooks.json` and requires no gateway. Restart Droid to load them.
Capture reads local CLI transcripts; hosted sessions without local files are
not covered.

### `hyp client detach`

```text
hyp client detach [client] [--dry-run] [--purge] [--json]
```

Short form: `hyp detach`, which the guides use.

Stops recording this client. Detach switches the client off in the local
config (`"recording": false` on its plugin entry), so the daemon's scheduled
transcript import and every other capture lane stop picking up its new
sessions, with no daemon restart. It then replays the on-disk undo marker and
removes only managed settings. Recorded history is kept; use
[`hyp purge`](#hyp-purge) to delete it. `hyp status` shows a
detached client as "Not recording", with no warning. Run
`hyp client attach <client>` to record it again. If your organization's
central config requires the client, detach refuses and changes nothing.
Claude telemetry detach removes the managed OTEL settings and sweeps the
raw-body spool. For a legacy or other proxy attach, `--purge` also
removes the local interception CA and its keychain trust. `--dry-run` writes
nothing. The command doesn't ask for confirmation.

**Warning:** Use `--purge` only when you intend to remove the interception CA
and its keychain trust. You need to approve keychain changes again if you later
reattach through a proxy.

```sh
hyp client detach codex --dry-run
```

### `hyp nanoclaw discover`

```text
hyp nanoclaw discover [root] [--json]
```

Finds a supported NanoClaw v2 installation to record. With `root`, it checks
only that path, resolved from the current directory. Without one, it checks
the configured `@hypaware/nanoclaw` `config.root`, when that is absolute, and
then the current directory and its ancestors, at most eight locations in all.
It does not search your home or other projects.

Discovery is read-only. It checks the NanoClaw catalog and directory layout,
reads no transcripts, writes no settings, and enables no capture. At least one
group's Claude projects directory must exist for a root to qualify. To record
a root, add `@hypaware/nanoclaw` with `config.root` set to it, validate the
config, and restart the daemon (see the
[NanoClaw guide](integrations/nanoclaw.md)). A run that finds nothing still
succeeds. `--json` prints `{"client":"nanoclaw","roots":[...],"changed":false}`,
where `roots` holds each qualifying absolute root and `changed` is always
`false`.

```sh
hyp nanoclaw discover /absolute/path/to/nanoclaw --json
```

### Client skill commands

#### `hyp skills install`

```text
hyp skills install [client] [--attached]
```

Replaces registered skill and subagent copies for one client, or for all
eligible clients when you name none. `--client <name>` is accepted as the
same thing. It requires a home directory and is
safe to repeat. `--attached` restricts installation to clients whose settings
currently contain a HypAware attach marker. With no attached clients it installs
nothing. Package updates use this mode so detached and never-attached clients
do not get skills installed.

```sh
hyp skills install codex
```

### Claude Desktop capture

Plugin: `@hypaware/claude-desktop`.

Claude Desktop capture is supported on macOS and uses local transcripts by
default. Select Claude Desktop in `hyp setup`; the daemon reruns the Claude history provider every
five minutes. This needs no Claude account credential and makes no changes to
the Desktop app.

Selecting Claude Desktop also enables Claude Code capture: the capture set
below includes `@hypaware/claude`, the shared transcript reader, so a
Desktop-only selection imports existing Claude Code CLI history from
`~/.claude/projects` under `client_name = 'claude'` and may attach Claude
Code by updating `~/.claude/settings.json`. Set `attach.on_join: false` on
the `@hypaware/claude` entry to withhold the attach; `backfill.on_join:
false` (below) withholds the history import.

The resulting config has this capture set:

```json
{
  "plugins": [
    { "name": "@hypaware/ai-gateway", "config": { "upstreams": [] } },
    { "name": "@hypaware/claude" },
    { "name": "@hypaware/claude-desktop" }
  ]
}
```

Tune the timer in the Claude plugin config if needed:

```json
{ "name": "@hypaware/claude", "config": {
  "backfill": { "sweep_cron": "*/10 * * * *" }
} }
```

The same block's `window_days`, if set, bounds this scheduled rerun as well
as the join-time import: see "Scheduled recovery sweeps and
`backfill.window_days`" below.

To turn the schedule off, set the same block's `on_join` to false. That is the
opt-out from automatic history import; it withholds both the scheduled rerun
and the join-time import; `sweep_cron` chooses a cadence
and has no "never" value.

```json
{ "name": "@hypaware/claude", "config": {
  "backfill": { "on_join": false }
} }
```

## Repair saved Codex chats

Provided by `@hypaware/codex`. Codex 0.166.0 and later report
`modelProviderMismatch` for chats saved while HypAware's gateway capture was
on. The daemon repairs those chats once on its own; this command previews,
applies or undoes the repair by hand. See
[reopen chats saved with gateway capture](integrations/codex.md#reopen-chats-saved-with-gateway-capture).

```text
hyp codex repair [--dry-run] [--json] [--codex-bin <path>]
hyp codex repair --restore <backup-path> [--json] [--codex-bin <path>]
```

`--dry-run` counts the chats a repair would change and changes nothing.
Without it, close Codex Desktop, the ChatGPT app and every Codex CLI session
first; the command refuses while any of them is running. It copies each
affected chat file and Codex's state database into a new backup directory,
changes the saved provider name from `hypaware` to `openai`, and prints the
backup path. It refuses custom routes and profiles. A saved chat whose file was
deleted is left unchanged, and the command says how many. When nothing needs
repair it makes no backup. If an earlier repair was interrupted, it refuses and
prints the `--restore` command for that backup.

`--restore <backup-path>`, with Codex closed the same way, puts back the chat
files and provider names saved in that backup. It refuses a backup from another
Codex home and a chat changed since the repair, so new messages are kept. It
cannot be combined with `--dry-run`. `--codex-bin` names the Codex executable
that reads your configuration; on macOS the default is the one bundled with the
ChatGPT or Codex app in `/Applications`, otherwise `codex` on `PATH`. `--json`
prints the result as one JSON object.

Each backup is a full copy of the affected chats and of Codex's state database,
under `$CODEX_HOME/hypaware-provider-repair` (normally
`~/.codex/hypaware-provider-repair`). A repair that stops before it starts
applying changes removes its backup. From the moment it starts applying them,
the backup stays, even if the repair then fails or is rolled back. HypAware
removes no backup after that: not on a later repair, a restore, `hyp privacy
purge`, detach or daemon uninstall. It stays until you delete it.

```sh
hyp codex repair --dry-run
hyp codex repair
hyp codex repair --restore ~/.codex/hypaware-provider-repair/backup-XXXXXX
```

Returns `0` on success, `1` when the repair or restore fails or is refused, and
`2` for a usage error.

## Codex Cloud collection (beta)

In attended setup, Codex Cloud is a separate row included in Record everything
when Codex is detected on first setup. ChatGPT Work bundles web and mobile and
requires Customize. Both are independent of local Codex recording.

Provided by `@hypaware/codex-cloud`; requires the installed Codex CLI and an existing
file-backed ChatGPT login. The desktop app is optional. The default origin is `codex_cloud`. `--origins` independently selects any
combination of `codex_cloud`, `codex_work_web`, and `codex_work_mobile`.
Delegated Work and unknown origins are excluded.

```sh
hyp codex-cloud connect --all [--from-now] [--origins <origin,...>]
hyp codex-cloud connect <thread-id> [thread-id...] [--origins <origin,...>]
hyp codex-cloud status
hyp backfill codex-cloud --dry-run --json
hyp backfill codex-cloud --json
hyp codex-cloud disconnect
```

`connect` replaces the local account-bound grant. `--all` enables discovery;
explicit selection permits 1-20 unique IDs. `--from-now` excludes older activity.
Otherwise the existing history window applies. Connection does not import
immediately; an active daemon sweeps every five minutes. Imported records follow
existing export settings. `status` prints the grant scope without credentials.
`disconnect` stops future imports without deleting previous records.

This integration is in beta: the hosted interface may change. Keyring and API-key logins
are unsupported. See [requirements, limits and troubleshooting](integrations/codex-cloud.md).

## Cursor Cloud collection (beta)

Provided by `@hypaware/cursor`, explicitly enabled inside a Cursor-managed Linux
VM. Requires the `CURSOR_API_KEY` Runtime Secret and one canonical repository.
Ordinary Cursor attachment does not grant Cloud access. Follow the
[Build and Start recipe](integrations/cursor.md#cursor-cloud-agents-beta).

```text
hyp cursor-cloud connect [--dry-run]
hyp cursor-cloud start
hyp cursor-cloud status
hyp cursor-cloud disconnect
```

`connect` derives the current agent and repository from local VM metadata,
installs owned repository hooks and saves a credential-free local grant.
`--dry-run` previews without writing hooks or the grant. There is no arbitrary
agent-ID or account-wide discovery option.

`start` starts a detached foreground collector for the grant. It requires an
active Cursor plugin and refuses a listener belonging to another scope.
`status` prints the saved grant, not live recovery health; use `hyp status
--json` for the Cursor source's health and `hyp sync --yes` to flush delivery.
`disconnect` revokes new capture, removes only owned repository hooks and
preserves recorded data. It does not stop the daemon; use `hyp daemon stop`.

Main-agent text recovers through the API after restart. Tool and edit hooks are
best effort during downtime. There is no arbitrary historical backfill, and
original API timestamps and usage are unavailable. See the integration guide
for API bounds, health checks and teardown order.

## Import past client history

Use backfill to import local history, list providers, or preview a scan:

```text
hyp backfill [provider...] [flags]
hyp backfill list [--json]
```

```sh
hyp backfill --help
```

`hyp client history providers` remains a compatibility alias of `hyp backfill list`.
Preview a scan with `hyp backfill <provider> --dry-run`.

### `hyp backfill`

```text
hyp backfill [provider...] [--since <iso>] [--until <iso>] [--folder <path>] [--retention-days <n>] [--dry-run] [--json]
```

Scans selected providers, materializes records into live datasets, appends
rows, and flushes the cache. Provider failures don't stop sibling providers.
`--folder <path>` limits the import to sessions recorded in that folder or
beneath it. A Claude chat that changed its folder counts when a message that is
still to be imported is in it, and is taken whole, each message by its own folder.
Of a Codex chat it takes the parts with a message in that folder, and the other
messages of those parts, each by its own folder.
`--dry-run` runs the same full scan and projection and writes no row, so it
reports what an import would take at nearly the cost of one: only
materialization, the row write, and the cache flush are skipped.

Choose providers shown by `hyp backfill list`. The example below requires
both Claude and Codex capture to be enabled.

```sh
hyp backfill claude codex --since 2026-08-01T00:00:00Z --dry-run
```

### `hyp backfill list`

```text
hyp backfill list [--json]
```

Lists every registered backfill provider, not only providers selected as
configuration defaults.

```sh
hyp backfill list --json
```

### Scheduled recovery sweeps and `backfill.window_days`

Some adapters import history on a schedule to recover sessions missed by live
capture:

| Plugin | Default interval | Does `backfill.on_join: false` stop scheduled recovery? |
| --- | --- | --- |
| `@hypaware/codex` (transcript mode) | One minute | No (it is Codex's only capture lane) |
| `@hypaware/pi` | Five minutes | Yes |
| `@hypaware/droid` | Five minutes | Yes |
| `@hypaware/grok` | Five minutes | Yes |
| `@hypaware/claude` (also Claude Desktop) | Five minutes | Yes |
| `@hypaware/cursor` | Five minutes | Yes |
| `@hypaware/openclaw` | Five minutes | Yes |
| `@hypaware/nanoclaw` | Five minutes | Yes (this is NanoClaw's only capture route) |
| `@hypaware/antigravity` (also Antigravity Desktop) | Five minutes | Yes |
| `@hypaware/goose` | 15 minutes | Yes |
| `@hypaware/crush` | 15 minutes | Yes |
| `@hypaware/mastracode` | 15 minutes | Yes |
| `@hypaware/copilot` | One minute | No (it is Copilot's only capture lane; with `on_join: false` it skips sessions from before the daemon started) |

`hyp client detach <client>` stops every client's scheduled recovery, whatever
`on_join` says; `hyp client attach <client>` resumes it.

A positive `backfill.window_days` bounds both the join-time import and scheduled
recovery. Older sessions remain on disk but are not imported. Widening the
window makes older history eligible on the next run.

```json
{ "name": "@hypaware/openclaw", "config": {
  "backfill": { "window_days": 30 }
} }
```

Without an explicit window, recovery uses `query.cache.retention.default_days`,
or 90 days if that setting is absent. A retention value of `0` means no age
limit. See [retention configuration](CONFIGURATION.md#set-local-retention).

`sweep_cron` changes the recovery cadence and has no "never" value. For the
adapters marked Yes above, `backfill.on_join: false` stops automatic history
import: any separate live capture continues, and an explicit
`hyp backfill <provider>` still imports on demand. NanoClaw has no separate
live capture route, so disabling its schedule stops automatic capture entirely.
Detach when you want to stop all capture for a client.

`@hypaware/opencode` has no scheduled sweep, but on OpenCode 2.x the live
listener exports a session once each time a compaction in it finishes, to
recover what the compaction hid from live capture. That export writes the
whole session, deduplicated against what is already stored, and ignores both
`backfill.window_days` and `backfill.on_join: false`. Detach stops it. See the
[OpenCode integration](integrations/opencode.md).

## Collect GitHub activity

Plugin: `@hypaware/github`. Capture writes structural repository activity to
`github_events` and projects it into the activity graph. See the [GitHub integration](integrations/github.md) for the workflow.

### `hyp github connect`

```text
hyp github connect [--no-browser]
```

Enables the GitHub collector and its graph dependency, runs the device-code
sign-in below, and restarts a running service daemon after sign-in. Re-run the
command to finish an interrupted connection. The default capture scope remains
the repositories seen in recorded AI sessions.

### `hyp github login`

```text
hyp github login [--no-browser]
```

Signs in with a GitHub device code. `--no-browser` prints the code and URL without
opening a browser. HypAware only needs read access,
but GitHub has no read-only option, so it asks for read and write access to all
your repositories (the `repo` scope). A configured environment token continues to
override the saved OAuth credential. Canceling returns `130`; login failure
returns `1`.

### `hyp github logout`

```text
hyp github logout
```

Removes locally saved OAuth tokens. It does not remove an environment override
or credentials available through `gh`.

### `hyp github status`

```text
hyp github status
```

Checks the effective credential with GitHub and reports its source and account.
Authentication failure returns `1`.

### `hyp github backfill`

```text
hyp github backfill [owner/repo ...]
```

Imports history for eligible named repositories or, without names, the configured
selection. Naming a repository allows a one-time import without recorded session
evidence, but repository exclusions still apply. Bounded work can continue on
later capture runs. Capture or graph-projection failures return `1`.

### `hyp github sync`

```text
hyp github sync
```

Runs one poll immediately, including graph projection. It does not perform the
full historical import. Capture or projection failures return `1`.

## Collect Bitbucket activity

Plugin: `@hypaware/bitbucket`. Capture writes structural Bitbucket Cloud
activity to `bitbucket_events` and projects it into the activity graph. The
plugin is off until `hyp bitbucket connect` enables it, or, on HypAware 1.59.0
and earlier, until it is listed in `plugins[]`. See the
[Bitbucket integration](integrations/bitbucket.md) for the workflow.

### `hyp bitbucket connect`

```text
hyp bitbucket connect [--email <address>]
```

Enables the Bitbucket collector and its graph dependency, runs the token
sign-in below, and restarts a running service daemon after sign-in. `--email`
is passed to the sign-in. Re-run the command to finish an interrupted
connection. The capture scope remains the repositories seen in recorded AI
sessions. This command needs HypAware 1.60.0 or later.

### `hyp bitbucket login`

```text
hyp bitbucket login [--email <address>]
```

Stores a credential for background capture. With `--email` (or an email typed
at the prompt) the token is an Atlassian API token; without one it is a
workspace, project, or repository access token. The token is read from a masked
prompt, or from standard input when it is not a terminal, and is never accepted
as an argument. It is checked with Bitbucket before anything is saved. A
configured environment token continues to override the stored credential.
Canceling returns `130`; a rejected credential returns `1`.

### `hyp bitbucket logout`

```text
hyp bitbucket logout
```

Removes the stored credential. It does not remove an environment override and
does not revoke the token at Bitbucket.

### `hyp bitbucket status`

```text
hyp bitbucket status
```

Checks the effective credential with Bitbucket and reports its source and
account. A missing or rejected credential returns `1`.

### `hyp bitbucket backfill`

```text
hyp bitbucket backfill [workspace/repo ...]
```

Imports history for the named repositories or, without names, the repositories
your recorded sessions ran in. Naming a repository imports it for that run
without recorded session evidence, but repository exclusions still apply. Each
run is bounded; repeat the command to continue a named import. Capture or
graph-projection failures return `1`.

### `hyp bitbucket sync`

```text
hyp bitbucket sync
```

Runs one poll immediately, including graph projection. It does not perform the
full historical import. Capture or projection failures return `1`.

## Collect Linear activity

Plugin: `@hypaware/linear`. Start with `hyp linear connect` to sign in, choose
teams, and enable collection outside onboarding. See the
[Linear integration](integrations/linear.md) for advanced configuration.

```text
hyp linear connect [--no-browser] [--team <key-or-uuid> ...]
hyp linear login [--no-browser]
hyp linear logout
hyp linear status
hyp linear backfill
hyp linear sync
```

Connect saves the selected team scope in local config. Repeat `--team` to set
the scope directly. Login updates credentials for an already enabled plugin.
Both commands use read-only browser OAuth with a registered loopback callback and
automatic token refresh. `--no-browser` prints the URL; the callback still
requires a browser on the CLI's machine. `status` verifies the account and
workspace. Logout removes local OAuth credentials; an API-key environment
override remains active.

Backfill restarts a bounded import of configured teams. Sync resumes capture
and projects issue-to-PR links into the activity graph. Remaining work resumes
on later sync or daemon ticks. Invalid arguments or an empty capture scope
return `2`, capture/authentication failures return `1`, and cancellation
returns `130`. Login uses the shared HypAware Local OAuth app unless `client_id`
in the plugin config or `LINEAR_CLIENT_ID` names your own.

## Record Ollama

<!-- @ref LLP 0474#setup [explains]: setup checks readiness and prints routes without loading a model; verify needs a fresh saved request and response -->
Plugin: `@hypaware/ollama`, added when you choose **Ollama** in `hyp setup`.
See the [Ollama integration](integrations/ollama.md) for the workflow.

### `hyp ollama setup`

```text
hyp ollama setup [--upstream URL] [--json]
```

Checks the direct Ollama service and its model inventory and prints the routes
to use for your next CLI or SDK launch. It never starts Ollama, downloads or
loads a model, or sends inference. `--upstream` saves a custom service address
in place of the default `http://127.0.0.1:11434`. A failure, or a daemon restart
that failed or could not be confirmed, returns `1`; invalid arguments return `2`.

### `hyp ollama verify`

```text
hyp ollama verify --model NAME [--json]
```

Sends one fixed check prompt to the named model. It succeeds only when a fresh
request and its completed response are saved and visible to your queries; any
other result returns `1`. A missing or invalid model name returns `2`.

## Control privacy

```text
hyp privacy <subcommand> [args...]
```

Use `hyp privacy --help` to list privacy operations:

```sh
hyp privacy --help
```

Directory classes are `sync`, `local-only`, and `ignore`. A policy marking is
prospective; it doesn't delete rows already in the cache. Use purge only when
you intend to delete existing local data.

### `hyp privacy show`

```text
hyp privacy show [path] [--json]
```

Resolves the governing class and source for a path, which defaults to the
current directory. It also reports a best-effort residual cache count.

```sh
hyp privacy show . --json
```

### `hyp privacy set`

```text
hyp privacy set <path> sync|local-only|ignore
```

Upserts an exact host-local path marking. It doesn't write a dotfile or
delete rows. An `ignore` marking prints a line naming
`hyp purge --ignored`, which deletes what was already recorded in
ignored folders, with [one exception](#hyp-purge) for deleted folders.

```sh
hyp privacy set ./private-research local-only
```

### `hyp privacy unset`

```text
hyp privacy unset <path> [sync|local-only|ignore]
```

Removes host-local entries governing the path. Add a class to remove only
entries of that class. The operation is idempotent and doesn't delete rows.

```sh
hyp privacy unset ./private-research local-only
```

### `hyp privacy list`

```text
hyp privacy list [--json]
```

Lists host-local path and client policy plus the new-folder prompt
preference. It also lists deleted folders that keep the class of their
`.hypignore`, such as a clone or worktree you never marked yourself. It can't
globally enumerate `.hypignore` files; use `hyp privacy show PATH` for a
specific path.

```sh
hyp privacy list --json
```

### `hyp privacy ignore`

```text
hyp privacy ignore [path]
```

Writes a shareable `.hypignore` file in an existing directory at the explicit
path. With no path, uses
the repository root, or the current directory when outside a repository.

The `.hypignore` this command writes at home stops recording and history
imports for projects it governs. A closer `.hypignore` takes precedence. Check
a project with `hyp privacy show <path>`.

Before creating the file at home, even through a symlink, the command asks
`[y/N]` if standard input is a terminal. Only `y` or `yes` confirms. With piped
or redirected input it writes without asking and warns on standard error. To
undo that write, run `hyp privacy unignore` from your home directory.

Use `hyp privacy set <path> sync|local-only|ignore` for host-local markings
and `hyp privacy show [path]` to report without writing. The receipt names
`hyp purge --ignored` to delete what was already recorded in ignored
folders, with [one exception](#hyp-purge) for deleted folders.

```sh
hyp privacy ignore ./customer-data
```

### `hyp privacy unignore`

```text
hyp privacy unignore [path]
```

Removes the nearest governing `.hypignore`. Use `hyp privacy unset <path>`
to remove host-local markings. It does not remove cached rows.

```sh
hyp privacy unignore ./customer-data
```

### `hyp privacy client`

```text
hyp privacy client [<name>] [sync|local-only] [--json]
```

Lists or changes per-client export policy. `local-only` withholds future rows
from remote sync. Returning to `sync` affects future rows only: the policy flip
itself syncs nothing that was withheld. To sync that retained history, run the
separate, separately confirmed `hyp sync --history <client>` (or `--history
all` for every client). A client required by central configuration can't opt
out.

```sh
hyp privacy client codex local-only
```

### `hyp privacy folders`

```text
hyp privacy folders [ask|sync] [--json]
```

Reports or changes whether unclassified folders sync by default, or wait for an
answer. With `ask`, nothing is collected from a folder you have not marked
until you mark it with `hyp privacy set`; Claude Code asks once when you open a
session there. Turning `ask` on marks the folders this host already records as
`sync`, so they keep being collected. With `ask`, a chat that records no folder
is not recorded. Existing markings and `.hypignore` files don't change.

```sh
hyp privacy folders ask
```

### `hyp purge`

```text
hyp purge <path> | --session <id> [--remote <target> | --local-only] | --ignored | --all [--yes] [--json]
```

**Warning:** This operation permanently deletes matching rows from this
host's local cache. Select exactly one target. Every form also sweeps the
Claude raw-body spool so pending bodies can't recreate deleted rows. A terminal
prompts for confirmation; a non-interactive call requires `--yes`.

A `--session` purge also deletes that session's rows from every configured or
signed-in remote and every enrolled server, and excludes the session from
future recording. `--remote <target>` limits the remote scope to one server;
`--local-only` skips servers. The two flags are mutually exclusive and apply
only with `--session`. Remote deletion uses your login credential and requires
the session owner or an organization admin. Physical files remain until
compaction, and copies in published reports aren't covered.

On an enrolled server, the session's token and message counts leave the
organization's usage totals at the server's next usage-rollup pass, not at
once. The pass runs every 15 minutes by default. If the server cannot tell
which days the session covered, for example soon after it restarts, that pass
rebuilds every day of the organization's usage totals instead.

With `--json`, each entry in a `--session` purge's `local.cache_cleanup`
admits background file cleanup for one cache partition; it is not a durable
deletion certificate. Its `job_id` names the partition (`job_scope:
"cache_partition"`), so a later purge of the same partition reuses it. The
cleanup status API reports `completed` only until maintenance retires the
finished cleanup, with no minimum window, and `unverified` after that.
`unverified` means the completion can no longer be certified, not that cleanup
failed or that the files remain.

The `<path>`, `--ignored`, and `--all` targets purge locally only. They never
contact a sink or HypAware Cloud and can't retract exported copies.

`--ignored` leaves the chats of a deleted folder whose `.hypignore` said
`ignore`, unless another marking covers them. To delete those too, run
`hyp purge <path>` with the folder's path.

```sh
hyp purge --session SESSION_ID
hyp purge --session SESSION_ID --local-only
```

Replace `SESSION_ID` with the reviewed session ID. Avoid `--yes` during manual
work. A remote failure returns a nonzero exit status; repeat the command to
finish an incomplete purge.

## Connect to or leave HypAware Cloud

### `hyp join`

```text
hyp join <url> [token] [--token-file <path>] [--bin <path>] [--no-daemon] [--force]
```

Validates the URL syntax and requires a nonempty token, writes a
permission-restricted central seed layer, and installs or restarts the daemon.
It does not authenticate with the server. Authentication and the full organization
configuration arrive when the daemon connects. A join sends this machine's random ID
and its computer name (the hostname outside macOS) as its label. Local configuration
and history remain.
`--no-daemon` writes only the seed. Start `hyp daemon run` under your own
supervisor that relaunches it on exit code `75` (see [`hyp daemon run`](#hyp-daemon-run)), or install the service separately where a service manager exists. `--force` allows the existing CLI path if global
installation fails.

```sh
hyp join https://api.hypaware.ai --token-file ./enrollment-token
```

Prefer `--token-file` or standard input. A positional token can appear in shell
history and process listings.

### `hyp leave`

```text
hyp leave
```

Removes the central layer, identity, and sync credential, restarts the
daemon, and reverses organization-driven client attaches. It keeps the local
configuration, daemon service, recordings, and remote query sign-ins. Use
`hyp remote remove <name>` to remove a query target and its stored sign-in
separately. Partial failure
returns `1` and prints repair commands.

```sh
hyp leave
```

## Manage the daemon

```text
hyp daemon <subcommand> [args...]
```

Use `hyp daemon --help` to list service operations:

```sh
hyp daemon --help
```

Daemon commands don't activate plugins.

### `hyp daemon install`

```text
hyp daemon install [--config <path>] [--bin <path>] [--force] [--dry-run [--json] [--platform darwin|linux|win32]]
```

Installs the persistent launchd or systemd user service, or on Windows the
per-user Scheduled Task. When invoked from an ephemeral `npx` path, it
installs a durable global package before it writes the service. `--force`
allows the existing CLI path if that global installation fails; removing that
directory later can break capture. `--dry-run` renders the exact service
definition without changing the host; add `--json` for structured plan output.
With `--dry-run`, `--platform darwin`, `linux` or `win32` renders the plan
for that platform instead of this one.

On success it names the service it installed, such as
`LaunchAgent: com.hyperparam.hypaware`, `systemd unit: hypaware.service` or
`Scheduled Task: \hypaware`, then its target and the config path. The Windows
label names the task folder; the `target` line names the task itself,
`\hypaware\<SID>`. On macOS and Linux it also prints the service log path. On
Windows the task keeps no service log, so there is no `logs` line; it says
instead that Windows restarts a crashed daemon within about a minute. A Windows install also writes the
windowless launcher the task runs, `daemon-launcher.vbs`; `--dry-run` shows its
content after the task definition.

```sh
hyp daemon install --dry-run --json
```

### `hyp daemon uninstall`

```text
hyp daemon uninstall
```

**Warning:** This command stops persistent capture and detaches clients. Check
`hyp status` before you uninstall the daemon so you know which clients it
changes.

Removes the persistent service, then detaches every attached client so no
client points at a dead gateway. It keeps configuration, recordings, and logs.
The command doesn't ask for confirmation. If service removal succeeds but a
detach fails, the command returns `1` and prints the detach command needed to
finish.

```sh
hyp daemon uninstall
```

### `hyp daemon run`

```text
hyp daemon run [--config <path>]
```

Runs the daemon in the current terminal until it receives a stop signal.
`daemon start` starts the installed service.

When the daemon applies a new organization configuration or a plugin change,
it restarts as a new process to load the new code. An installed service
relaunches it automatically. A foreground run with no service manager (a
container, say) relaunches itself with the same arguments, environment and
output, up to 5 times in 10 minutes, waiting a little longer each time. Past
that it stops, prints the staged configuration it was applying, and exits with
code `75`. A run under systemd or launchd, or started by a Node process manager
such as pm2, exits with `75` on every restart instead and leaves the relaunch to
it. To keep relaunching after the limit, run it again on `75`. This loop does
that and exits with the daemon's own status otherwise, so a supervisor still
sees a failed start:

```sh
rc=75
while [ "$rc" -eq 75 ]; do hyp daemon run && rc=0 || rc=$?; done
exit "$rc"
```

The first daemon start after `hyp join` or `hyp remote login --no-daemon`
usually takes this path, because that is when the organization configuration
arrives.

```sh
hyp daemon run
```

### `hyp daemon start`

```text
hyp daemon start
```

Starts the installed service. It returns `1` if no service is installed or the
service manager can't start it.

```sh
hyp daemon start
```

### `hyp daemon status`

```text
hyp daemon status [--json]
```

Reads the daemon status and process ID files without activating plugins. A
missing status file prints `not started` and returns `0`. Malformed status or
read failures return `1`.

```sh
hyp daemon status --json
```

### `hyp daemon stop`

```text
hyp daemon stop
```

Signals the running daemon and waits up to 10 seconds. An already stopped
daemon succeeds. A timeout returns `1`.

On Windows, when the installed task's daemon is still running after those 10
seconds, stop force-ends the task and the daemon it launched instead of
returning `1`. It prints a warning that the daemon was force-stopped and that
anything it had not saved yet may be lost.

```sh
hyp daemon stop
```

### `hyp daemon restart`

```text
hyp daemon restart [--processing]
```

Restarts an installed service. If no service is installed, it stops a
foreground daemon and tells you how to relaunch or install it.

On Windows the restart is graceful: it asks the daemon to exit cleanly, then
runs the task again. It force-ends the task only when that request does not
land.

`--processing` replaces only the supervised processing daemon (recording,
sinks, backfill and maintenance) and leaves the gateway listener, its sockets
and its in-flight streams alone. It asks the running gateway to bounce its
child and returns as soon as the request is written; the gateway allows the
child four seconds to stop before killing it. With no gateway supervising a
processing daemon it prints that and returns `1`.

```sh
hyp daemon restart
hyp daemon restart --processing
```

## Validate configuration

```text
hyp config <subcommand> [args...]
```

Use `hyp config --help` to list configuration operations:

```sh
hyp config --help
```

### `hyp config validate`

```text
hyp config validate [file]
```

Loads the effective configuration or an explicit file and cross-validates
plugin, dataset, source, and sink contracts. It is read-only. Validation
failures return `1` with detailed pointers.

```sh
hyp config validate ./hypaware-config.json
```

## Manage the local cache

```text
hyp cache <subcommand> [args...]
```

Use `hyp cache --help` to list cache operations:

```sh
hyp cache --help
```

### `hyp cache status`

```text
hyp cache status
```

Prints dataset registration and cache freshness. It is read-only.

```sh
hyp cache status
```

### `hyp cache refresh`

```text
hyp cache refresh [dataset]
```

Forces refresh for one dataset or every registered dataset. It writes refreshed
partitions to the local cache.

```sh
hyp cache refresh ai_gateway_messages
```

### `hyp cache maintain`

```text
hyp cache maintain [dataset] [--dry-run] [--force] [--compact-only] [--expire-only]
```

Runs legacy migration, snapshot expiration, compaction, and settlement work for
one dataset or all datasets. `--dry-run` writes nothing. `--compact-only` and
`--expire-only` limit the operation. Maintenance continues past partition
failures and returns `1` if any partition failed.

`--force` rewrites partitions that aren't due yet. It never rewrites one whose
table metadata can't supply the schema, partition spec, and sort order the
replacement must keep. That partition is left as it was, and its line ends:

```text
FAILED: refusing to rewrite <generation>: <reason>, so the replacement could not keep the recorded schema, partition spec and sort order (compaction_metadata_unavailable); the walk continued
```

The next run after the metadata is readable again rewrites it.

```sh
hyp cache maintain ai_gateway_messages --dry-run
```

Downgrade warning: v1.28.0 and newer migrate `ai_gateway_messages` to a
date-partitioned layout. Maintenance reports it on that partition's line as
`re-partitioned to the declared layout`. Once a cache has been migrated, a
build older than v1.28.0 can't append to it and fails each append with:

```text
cache-iceberg: partition field "session_id" is new - adding a partition field is spec evolution and requires an explicit migration
```

To recover, go back to v1.28.0 or newer. Don't delete or rebuild the cache:
that discards captured history the newer build still reads.

## Maintain exports

```text
hyp sink <subcommand> [args...]
```

Use `hyp sink --help` to list sink operations:

```sh
hyp sink --help
```

### `hyp sink maintain`

```text
hyp sink maintain [instance] [--compact] [--dry-run]
```

Expires table-format export snapshots for one sink instance or all eligible
instances. Only `--compact` rewrites data files. `--dry-run` writes nothing.

```sh
hyp sink maintain --dry-run
```

## Manage plugins

```text
hyp plugin <subcommand> [args...]
```

Use `hyp plugin --help` to list plugin operations:

```sh
hyp plugin --help
```

### `hyp plugin install`

```text
hyp plugin install <source> [--ref <ref>] [--path <subdir>] [--yes]
```

Installs a plugin from a recognized name, Git source, or local directory and
updates the plugin lock. For remote code, HypAware fetches and validates the
manifest, then shows the source, resolved revision, permissions, and warnings
before confirmation. Non-interactive remote installation requires `--yes`.
Pin a commit with `--ref` when the source has no fragment. `--path` is reserved
but isn't currently supported for Git subdirectories.

```sh
hyp plugin install github:example/hypaware-plugin-widget --ref COMMIT_SHA
```

Replace `COMMIT_SHA` with a reviewed commit. Installing code authorizes it to
run during plugin activation, so don't approve an unreviewed source.

### `hyp plugin list`

```text
hyp plugin list [--json]
```

Lists active bundled plugins and installed plugins with source and state.

```sh
hyp plugin list --json
```

### `hyp plugin info`

```text
hyp plugin info <plugin>
```

Prints version, source, and lock details for one installed plugin, including
its update state when a check has run. An install under a name this package
bundles also gets a `shadowed:` line: boot selects the bundled copy, so that
install never runs, and the line names the `hyp plugin remove` that clears it.
Answers for a bundled plugin too: those have no install record, so it prints
the version and root directory from the manifest instead. A name that is
neither installed nor bundled exits 1.

```sh
hyp plugin info @example/hypaware-plugin-widget
hyp plugin info @hypaware/claude
```

### `hyp plugin outdated`

```text
hyp plugin outdated [--json]
```

Lists installed plugins whose cached update metadata reports a newer revision.
It doesn't install an update.

```sh
hyp plugin outdated --json
```

### `hyp plugin update`

```text
hyp plugin update [plugin] [--yes]
```

With a plugin name, fetches, validates, confirms, and installs that plugin's
new revision. It applies the same remote-code trust gate as install. Without a
plugin name, it refreshes update metadata and doesn't install code.

```sh
hyp plugin update @example/hypaware-plugin-widget
```

### `hyp plugin remove`

```text
hyp plugin remove <plugin>
```

Removes installed plugin code and its lock entry. It doesn't edit the active
configuration, so validate or reconfigure afterward if the configuration still
names the plugin.

```sh
hyp plugin remove @example/hypaware-plugin-widget
```

## Manage remote query targets

```text
hyp remote <subcommand> [args...]
```

Use `hyp remote --help` to list remote operations:

```sh
hyp remote --help
```

### `hyp remote add`

```text
hyp remote add <name> <url>
```

Registers a named Model Context Protocol (MCP) query target in local
configuration. It doesn't authenticate. Give the server's base URL; HypAware
appends `/v1/mcp` itself, and a URL that already ends in `/v1/mcp` is used as
given.

```sh
hyp remote add team https://hyp.example.com
```

### `hyp remote login`

```text
hyp remote login [name] [--token-file <path>] [--org <org>] [--host <label>] [--browser] [--no-browser] [--no-forward] [--no-daemon] [--force]
```

Signs in through a browser by default, or reads a static token from
`--token-file` or standard input. It stores the credential with mode `0600`.
Omit `name` to sign in to the default target. Unless you set `--no-forward`,
login can enroll this host, set up sync, and install the daemon.

- `--org <org>` selects an organization.
- `--browser` forces browser sign-in when stdin is piped, unless an explicit
  `--token-file` is supplied.
- `--no-browser` prints the sign-in URL instead of opening a browser.
- `--host <label>` sets the name this host is shown under on the server, which defaults
  to the computer name on macOS and the hostname elsewhere.
- `--no-forward` signs in for queries only, with no organization enrollment.
- `--no-daemon` sets up sync without installing the service.
- `--force` allows the existing CLI path if global installation fails.

```sh
hyp remote login
hyp remote login team --no-forward
```

### `hyp remote mint`

```text
hyp remote mint [name] [--scope query] [--label <label>] [--expires-days <n>]
```

Mints a long-lived CI enrollment token from your logged-in session and prints
it once, for pasting into CI secrets. It requires a session stored by
`hyp remote login`. Omit `name` to mint against the default target.
`--label` names the host the token is bound to, and `--expires-days`
overrides the 365-day default. Every CI run that joins with the token shares
that one host record, and the token itself never rotates. Mint prints its
id on standard error, shown as gateway in the current CLI output; this is the
host record.

```sh
hyp remote mint team --label repo-ci --expires-days 90
```

The token is written to standard output on its own; the summary line, the
warning, and the recipe go to standard error, so `hyp remote mint > ci.token`
stores exactly the secret.

For the complete join, capture, and flush workflow, see
[CI and headless deployment](integrations/ci-and-headless.md).

With `--scope query`, it mints a personal agent token instead, for a headless
agent or CI job that queries and publishes as you. It holds two permissions
until it expires or you revoke it: `read` (Query organization)
reads your organization's recorded history, and `report-publish` (Publish and
manage reports) publishes reports and recommendations, changes a
recommendation's status, and deletes reports.
`--label` names it, and `--expires-days` sets its lifetime; without it, the
server's default applies. As with the CI token, only the token goes to
standard output, and HypAware keeps no copy. At your own computer you don't
need one: `hyp mcp serve --remote` already uses your session.

A personal token belongs to you and expires. For an integration that should
outlive any one person's account, an organization admin creates a service
token on the Service accounts page in HypAware instead: it belongs to a service
account and lasts until it is revoked. See
[Personal or service token](MCP.md#personal-or-service-token).

```sh
hyp remote mint team --scope query --label nightly-agent
```

### `hyp remote tokens`

```text
hyp remote tokens [name] [--json]
```

Lists your agent tokens on a target: the token ID (`jti`), label, creation
time, expiry, and whether it's revoked. It never prints a token value. You
can hold at most ten live agent tokens at a time.

It then lists your live MCP connections on that target, the ones a client
such as Claude made when you signed in through its connector: the
connection ID, the client, the org, creation time, and expiry. With
`--json` it prints `{"tokens": [...], "connections": [...]}`.

Both lists need a `hyp remote login` session on this computer. If you
connected only through Claude, sign in with `hyp remote login` first, or
remove HypAware from Claude's connectors to cut the connection there.

```sh
hyp remote tokens team
```

### `hyp remote tokens revoke`

```text
hyp remote tokens revoke <jti> [--remote <name>]
```

Revokes one of your agent tokens or MCP connections by its ID, on the
default target unless `--remote` names another. The connection's client
loses access at its next request and has to sign in again.

```sh
hyp remote tokens revoke rt-0123456789abcdef --remote team
hyp remote tokens revoke oauth-0123456789abcdef --remote team
```

### `hyp remote list`

```text
hyp remote list [--json]
```

Lists target URLs and credential status. It never prints credential values.

```sh
hyp remote list --json
```

### `hyp remote remove`

```text
hyp remote remove <name>
```

Removes the named target and its locally stored token. It doesn't leave
HypAware Cloud enrollment; use `hyp leave` for that.

```sh
hyp remote remove team
```

## Serve MCP tools

### `hyp mcp serve`

```text
hyp mcp serve [--remote <target> [--org <label|*>]]
```

Serves active typed verbs over standard input and output, or proxies a named
remote target. Standard output is protocol-only. Human diagnostics go to
standard error. The current release refuses an HTTP serving mode.

```sh
hyp mcp serve --remote team
```

## Build and maintain the activity graph

Plugin: `@hypaware/context-graph`. Use graph help to list the active commands:

```text
hyp graph <subcommand> [args...]
```

```sh
hyp graph --help
```

### `hyp graph project`

```text
hyp graph project [--source <dataset>] [--refresh] [--dry-run]
```

<!-- @ref LLP 0564#incremental-evidence [explains]: a default project merges new skill evidence into existing ran edges; --refresh replaces -->
Reads registered projection contracts and writes the derived `node` and `edge`
datasets. It is idempotent, and existing nodes and edges keep their properties
unless you pass `--refresh`, which replaces matching rows with what the
recordings show now. One exception: a session's skill evidence edge (`ran` to a
`Skill`) gains any new evidence flags on a default project, and never loses the
ones it had. `--source` limits projection to one source dataset, and
`--dry-run` writes nothing. An empty successful result means that no
eligible recordings exist.

`--refresh` is also what an install upgraded from an earlier release needs
once: it records the folders each graph row was built from, and until it runs
every graph name stays blank. Rows whose recordings have since been deleted
are not replaced, and stay blank.

```sh
hyp graph project --dry-run
```

### `hyp graph compact`

```text
hyp graph compact [--dry-run]
```

Merges duplicate graph rows and rewrites affected partitions in sorted order.
Queries don't require compaction, but large graphs can read faster afterward.

```sh
hyp graph compact --dry-run
```

## Inspect vector indexes

Plugin: `@hypaware/vector-search`.

### `hyp vector status`

```text
hyp vector status [--json]
```

Reports local vector-index configuration, shard coverage, and staleness. It is
read-only and requires active vector-search and embedder capabilities.

```sh
hyp vector status --json
```

## Enrich the activity graph

Requires active `@hypaware/context-graph-enrich`, `@hypaware/context-graph`,
and `@hypaware/vector-search`, plus configured embedder and completion
providers. Bundled providers include `@hypaware/embedder-openai` and
`@hypaware/completion-anthropic` or `@hypaware/completion-openai`.
Adding only the enrichment plugin is not sufficient.

The `hyp enrichment` group lists its operations:

```text
hyp enrichment <propose|curate|backfill|status>
```

```sh
hyp enrichment --help
```

Enrichment can call configured completion providers and write proposal,
resolution, committed-knowledge, and derived graph data.

### `hyp enrichment propose`

```text
hyp enrichment propose
```

Analyzes settled sessions once and writes proposed knowledge for review.

```sh
hyp enrichment propose
```

### `hyp enrichment curate`

```text
hyp enrichment curate
```

Reviews pending proposals once. It can call the configured completion provider
and record which proposals were accepted or rejected, along with accepted knowledge.

```sh
hyp enrichment curate
```

### `hyp enrichment backfill`

```text
hyp enrichment backfill [--propose-only|--curate-only] [--since <YYYY-MM-DD>] [--dry-run]
```

Processes historical sessions. The parser also accepts `--since YYYY-MM-DD`
to scope curation and `--dry-run` to avoid submitting curation batches.
`--propose-only` and `--curate-only` are mutually exclusive. Proposal work can
write prospect rows before a later dry-run curation phase, so use
`--curate-only --dry-run` when you require a completely read-only check of the
curation pool.

```sh
hyp enrichment backfill --curate-only --since 2026-08-01 --dry-run
```

### `hyp enrichment status`

```text
hyp enrichment status
```

Prints proposal and curation watermarks plus prospect, resolution, and
committed-knowledge counts. It is read-only.

```sh
hyp enrichment status
```

## Update HypAware

### `hyp update`

```text
hyp update
```

Checks the npm registry and installs a newer HypAware release into a global
installation, then restarts the installed daemon. It also repairs a daemon
still running an older version than the package on disk. Foreground daemons
need a separate relaunch; source checkouts and npx-cache copies do not
self-update. Failures return `1` with a reason and repair guidance.

See [updating and recovery](CLI.md#update-hypaware).

### `hyp entrypoint`

```text
hyp entrypoint [show|claim|release] [--node <path>] [--owner <label>] [--config <path>] [--force] [--json]
```

Shows or sets which copy of `hyp` owns this machine, recorded as the
`entrypoint` key in the local config. When it names another copy that still
exists, every command run from this copy runs there instead, so the service,
the client hooks, and updates come from one place. An installer that bundles
its own copy (the native app, an MDM package) runs `claim` through that copy;
`--node` names the runtime to start it with. `release` clears it, from the
owner or with `--force`. With nothing set, each copy runs its own commands.
`HYP_NO_HANDOFF=1` runs the invoked copy regardless.

## Control product telemetry

### `hyp telemetry`

```text
hyp telemetry [status|preview|off|enable local|enable organization]
```

Product telemetry is automatic for enrolled organizations and defaults off on
standalone installations. `status` reports consent, destination, and queue
state; `preview` prints the next serialized batch or `null`. `enable local`
retains an allowlisted preview queue without delivery. `enable organization`
requires an eligible HypAware Cloud enrollment. `off` removes pending copies
and stops collection, but cannot retract records already accepted remotely.

See [product telemetry](PRIVACY.md#product-telemetry) for daemon restart requirements,
what is collected, and delivery limits.

## Print version information

### `hyp version`

```text
hyp version
```

Prints the HypAware version, Node.js version, platform, architecture, and
effective `HYP_HOME`. It doesn't activate plugins.

```sh
hyp version
```

## Develop plugins

The plugin authoring commands sit beside the other `hyp plugin` commands.

### `hyp plugin new`

```text
hyp plugin new <name> [--kind source|sink|dataset] [--dir <path>]
```

Creates a source, sink, or dataset plugin scaffold. It refuses to overwrite an
existing target.

```sh
hyp plugin new @example/hypaware-plugin-widget --kind source --dir ./plugins
```

### `hyp plugin doctor`

```text
hyp plugin doctor [dir] [--json]
```

Aggregates static manifest and entrypoint checks, then imports and activates
the plugin in an isolated state directory. This is a dry-run for state paths,
not a security sandbox. Run it only on code you trust. Warnings can return `0`;
errors return `1`.

```sh
hyp plugin doctor ./plugins/hypaware-plugin-widget --json
```

## Use canonical command names

Use the canonical names below in new scripts and documentation. Other spellings
remain compatibility aliases and use the same runners:

| Compatibility spelling | Canonical spelling |
| --- | --- |
| `hyp init` | `hyp setup` |
| `hyp unattach` | `hyp detach` |
| `hyp client history providers` | `hyp backfill list` |
| `hyp client skills install` | `hyp skills install` |
| `hyp policy ...`, `hyp ignore`, `hyp unignore` | `hyp privacy ...` |
| `hyp privacy purge` | `hyp purge` |
| `hyp report fix` | `hyp fix` |
| `hyp query grep` | `hyp grep` |
| `hyp query sql` | `hyp sql` |
| `hyp report recommend` | `hyp recommendation publish` |
| `hyp report mark` | `hyp recommendation mark` |
| `hyp report list --recommendations`, `hyp report list --status ...` | `hyp recommendation list` |
| `hyp report get <rec-id>` | `hyp recommendation get <id>` |
| `hyp report delete <rec-id>` | `hyp recommendation delete <id>` |
| `hyp query status`, `hyp query refresh`, `hyp query maintain` | `hyp cache status`, `hyp cache refresh`, `hyp cache maintain` |
| `hyp graph neighbors`, `hyp query graph neighbors` | `hyp query graph` |
| `hyp vector search`, `hyp query vector search` | `hyp query vector` |
| `hyp client discover nanoclaw` | `hyp nanoclaw discover` |
| `hyp dev plugin new`, `hyp dev plugin doctor` | `hyp plugin new`, `hyp plugin doctor` |
| `hyp mcp` | `hyp mcp serve` |
| `hyp enrich ...` | `hyp enrichment ...` |

`hyp attach` and `hyp detach` are the preferred short forms of `hyp client attach`
and `hyp client detach`; both spellings run the same command.

Plugin-owned aliases are available only when the owning plugin is active.
