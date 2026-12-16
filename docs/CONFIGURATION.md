# Configure storage, exports, and plugins

Prefer `hyp setup` for routine changes. It composes the required plugins,
preserves centrally managed settings, and reports the actions it will take.

## Locate and validate configuration

The local file is `<HYP_HOME>/hypaware-config.json`; `HYP_HOME` defaults to
`~/.hyp`. Run `hyp status --verbose` to see the paths and effective setup.

```sh
hyp config validate
hyp plugin list
```

Configuration uses `version: 2`, an explicit `plugins` list, optional `sinks`,
and `query.cache` settings. The top-level `auto_update` setting defaults to
`true` for supervised global installations; see [automatic updates](CLI.md#update-hypaware).
To disable automatic updates, set `"auto_update": false` and restart the daemon.
The same setting switches the [background service repair](CLI.md#update-hypaware),
which rewrites a service file that names a versioned Homebrew Node.js path;
`false` in the config file turns that repair off at once.
Organization policy may control this setting. The top-level `first_sync_hold`
setting is organization policy only: `false` in the organization's config turns off the
[first-upload review](TEAM_SETUP.md#review-before-the-first-upload), and a local value has no effect. Each plugin owns its own `config` block. Use
`hyp plugin info PLUGIN` to inspect an installed plugin's manifest.

The top-level `entrypoint` setting names the copy of `hyp` that owns this
machine, as `{ "bin": "<path to bin/hypaware.js>", "node": "<runtime>", "owner": "<label>" }`.
An installer that bundles its own copy sets it with `hyp entrypoint claim`;
every other copy then runs its commands there. It is local only: an
organization's config cannot set it. See [`hyp entrypoint`](CLI_REFERENCE.md#hyp-entrypoint).

On an enrolled host, a separate central layer in `hypaware/state/managed-config.*` is
authoritative. Local settings are additive and cannot override central locks.
`hyp status --verbose` identifies each layer and any rejected local entries.
Joining does not replace your local configuration; leaving removes central
management.

## Make a repeatable setup

For a fresh installation, use the [unattended setup example](CLI.md#install-hypaware).
On an existing installation, interactive `hyp setup` is the usual reconfiguration
path. An unattended run over an existing file
requires `--force` and backs up the previous local file. Source flags start
from the existing local configuration and keep unrelated settings and
enrollment, but `--source` names the full recording selection, so supply every
source to keep. A preset or `--from-file` replaces the whole file.

To apply a complete configuration file you have prepared:

```sh
hyp config validate ./hypaware-config.json
hyp setup --from-file ./hypaware-config.json --force
hyp status
```

For direct edits to the active file, validate afterward and restart the daemon
to load the change. Set a custom `HYP_HOME` consistently for the CLI and daemon;
changing it in one shell does not move existing recordings or a running service.

## Redact exported content

Exports automatically mask recognized credentials and sensitive file-tool
contents before cloud forwarding or file export. The same built-in rules run
when content is recorded, so the local cache holds the masked text too. See
[privacy and redaction](PRIVACY.md#redaction-when-content-is-recorded) for
coverage and limits.

Add your own patterns at the top level of `hypaware-config.json`:

```json
{
  "redaction": {
    "custom_patterns": [
      { "pattern": "internal-token-[A-Za-z0-9]+" },
      { "pattern": "customer-[0-9]{8}", "flags": "i" }
    ]
  }
}
```

Merge this fragment into your existing configuration. Patterns use JavaScript
regex syntax without `/` delimiters. Matching replaces every occurrence with
`[REDACTED]`; optional flags are `g`, `i`, `m`, `s`, and `u`. JSON requires
backslashes to be doubled, for example `"\\d{8}"`. Each layer accepts up to
32 patterns, each up to 2048 characters. Invalid expressions fail validation.
Local patterns add to organization patterns and built-in masking. Custom
patterns apply to exports only; the local cache keeps what they match.

Run `hyp config validate`, then `hyp daemon restart` to apply changes.
Pattern matching has a one-second worker deadline per row; a row past the
[redaction budget](PRIVACY.md#automatic-export-redaction) gets one second per
16 MiB of its text. A timeout or worker failure stops that export with an
error; it never sends raw content as a fallback. From HypAware 1.59.0 a row
past the budget is exported with reduced masking instead of stopping the
export; before that, it stopped the export. Earlier exports are not changed by adding a pattern.

## Set local retention

First-time guided setup uses 120 days for local collection and 90 days for team
collection. Unattended setup defaults to 90 days, including local-only installs.
Existing retention survives interactive reconfiguration. `--retention-days`
overrides the setup default. In a configuration file, the
following is a fragment to merge into the existing `query` block:

```json
{
  "cache": {
    "retention": {
      "default_days": 120,
      "datasets": { "logs": 30 }
    }
  }
}
```

This retains local logs for 30 days and other datasets for 120 days. A value
of `0` means no age limit. Shortening retention allows maintenance to remove
older cache data; it does not delete exported files or copies in HypAware Cloud.

Retention also supplies the fallback history-recovery window when an adapter
has no explicit `backfill.window_days`. See [clients and history](CLIENTS.md).

## Choose an export destination

Capture always writes to the local cache first. A sink is a scheduled export
from that cache, not a prerequisite for querying it.

| Setup choice | Result |
| --- | --- |
| `--export keep-local` | Keep the local query cache without composing a local export sink. |
| `--export local-parquet` | Also write Parquet files under `<HYP_HOME>/exports` every five minutes. |
| `--export configure-later` | Defer local export configuration. |

These `--export` flags select unattended setup; they are not extra choices
inside the guided walkthrough. New guided setups default to local Parquet
exports; interactive reconfiguration preserves the existing export choice. An enrolled host may also have a
centrally managed sync sink regardless of its local export choice.

For previewing destinations and sending recordings now, see
[Cloud sync](TEAM_SETUP.md#send-recordings-now).

The generated Parquet sink instance is named `local`.

Cache maintenance is separate from export: it acts on the local query cache,
not on that sink. Inspect it with:

```sh
hyp cache maintain ai_gateway_messages --dry-run
```

`hyp sink maintain` is a separate command, and it covers iceberg table-format
export sinks only. The Parquet sink the guided setup composes is a blob sink,
so that command does not accept it.

For custom destinations, keep writer and destination plugin settings in their
documented config blocks and run `hyp config validate` before restarting.
The [plugin authoring guide](PLUGIN_AUTHORING.md) explains the sink contracts.

## Maintain the query cache

The cache is Iceberg storage backed by Parquet files. Local queries use this
cache; optional Parquet exports are an additional copy for external use.

Use `hyp cache refresh DATASET` when a query reports stale cached data, and
`hyp cache maintain DATASET --dry-run` to inspect maintenance before applying
it. Cache refresh does not import client transcripts; use
[history imports](CLIENTS.md#bring-in-existing-history) for that. Cache
maintenance does not delete exported copies.

## Know where data lives

All paths below are relative to `HYP_HOME`:

| Path | Purpose |
| --- | --- |
| `hypaware-config.json` | Local configuration |
| `hypaware/machine.json` | This machine's random ID, which keeps it one host on your organization's server across updates and re-joins; `hyp leave` keeps it |
| `hypaware/credentials.json` | Sign-in tokens for enrolled servers (mode `0600`) |
| `hypaware/state/` | Settings written on a user action or a server sync: the managed configuration (`managed-config.*`), client action markers, the update check record |
| `hypaware/state/config-backups/` | The newest five timestamped copies of `hypaware-config.json` taken before a rewrite |
| `hypaware/cache/` | Local query cache |
| `hypaware/plugins/` | Per-plugin state |
| `hypaware/sinks/` | Export progress and retained failure diagnostics |
| `exports/` | Default local Parquet destination |
| `spool/claude-bodies/` | Transient Claude raw bodies |
| `hypaware/logs/daemon.log` | Main structured daemon log |
| `hypaware/logs/cli.log` | Log of the `hyp` commands you run (not the daemon or client hooks); renamed to `cli.log.1` when a command starts and it is past 10 MB |
| `hypaware/logs/daemon.out.log` | Service stdout log |
| `hypaware/logs/daemon.err.log` | Service stderr log |
| `hypaware/session-ignores/` | Persistent session exclusions for supported recorders |
| `hypaware/usage-policy/` | Folder, client, and first-sync policy records, including the receipt of the last early first-sync release |
| `hypaware/product-telemetry/` | Product telemetry policy and pending batches |
| `hypaware/tls/` | Local proxy certificate authority and certificates |
| `hypaware/processing/logs/daemon.log` | Processing daemon log |
| `hypaware/dev-telemetry/` | Local development diagnostics |

An install upgraded from an older release keeps its settings at their old paths
until the second start of the daemon on the new release.

<!-- @ref LLP 0471#diagnostic-history: prune owned diagnostic evidence without acknowledging cache payload -->
Each destination's `hypaware/sinks/<instance>/outbox/` holds failure diagnostics,
not rows waiting to be uploaded. HypAware writes the new record atomically,
then retains up to 100 recognized records per destination after successful cleanup.
It protects the new record and the newest failure dated no later than cleanup,
then fills the remaining places with the newest history.
An unsuccessful write prunes nothing.
Cleanup preserves unfamiliar files, symlinks and other destinations' records.
It does not delete cache rows, advance export progress or clear an export warning.

If filesystem access prevents cleanup, history can temporarily exceed 100.
The daemon logs a separate cleanup failure and retries on its existing cache
maintenance schedule, rather than rescanning old history on each export failure.
With automatic cache maintenance disabled, no cleanup timer runs: a new sink
handle after restart can retry cleanup when it next publishes a failure.
Check directory permissions and the [diagnostic logs](TROUBLESHOOTING.md#find-diagnostic-logs).
`hyp sink maintain` maintains export tables; it is not a command for pruning
these diagnostics.

## Turn off the start-of-chat notice

Claude Code, Codex, Pi and OpenCode show a line when a chat starts saying
whether HypAware records it ([what it says](PRIVACY.md#what-a-chat-tells-you-when-it-starts)).
Each client's plugin has its own `session_notice` key, `"on"` or `"off"`;
absent means on. No command writes it: edit the plugin's entry in
`hypaware-config.json`:

```json
{ "name": "@hypaware/codex", "config": { "session_notice": "off" } }
```

The plugins are `@hypaware/claude`, `@hypaware/codex`, `@hypaware/pi` and
`@hypaware/opencode`. The two layers are not alike: your local `"off"` turns
the line off, an organization's `"on"` keeps it on even over your `"off"`, and
an organization's `"off"` is ignored. For Codex, `"off"` also means attach
removes HypAware's hook; after turning it back on, run `hyp client attach codex`
again. In Pi and OpenCode, `"off"` does not silence everything: when the
recorder does not answer they still say "HypAware could not confirm recording
status. This chat may be recorded or imported later.", and Pi still says the
chat is not recorded when Pi does not save the session.

## Manage optional plugins

```sh
hyp plugin list --json
hyp plugin info @hypaware/codex
hyp plugin outdated
```

Bundled does not always mean active. The effective configuration determines
which plugins load and which commands appear. If a command is missing, the CLI
names its owning plugin and prints a repair instruction.

Third-party plugins can be installed from supported local, npm, or git sources
with `hyp plugin install`. Review the source, revision, manifest, and requested
permissions before approving remote code. Use the
[plugin command reference](CLI_REFERENCE.md#manage-plugins) for install, update,
and removal syntax. Updating a plugin is separate from `hyp update`, which
updates the HypAware package.
