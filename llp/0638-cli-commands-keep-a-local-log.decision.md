# LLP 0638: CLI commands keep a local log

**Type:** Decision
**Status:** Draft
**Systems:** Observability, CLI
**Author:** Kenny / Claude
**Date:** 2026-12-04
**Extends:** LLP 0021 (#exporter-selection: the "neither" state is no longer silent for a CLI process)
**Related:** LLP 0437 (setup's spinner), LLP 0329 (stderr as the channel of last resort)

## Context {#context}

LLP 0021 gives a process one of three exporter states, and a shipped install
is in the third: no dev telemetry, no OTLP endpoint, so every log and span a
command emits goes nowhere. The daemon has its own `daemon.log`; a command a
person runs has nothing.

That cost us a customer onboarding. A Claude Code history import ran for more
than fifteen minutes with only a seconds counter on screen. We could not tell
which step was slow, whether it was progressing, or what to ask for. The
signals that would have answered it (per-session projection logs, the
backfill spans with their durations) were emitted and dropped.

## Decision {#decision}

Every CLI process except the daemon and the client hooks appends its logs and
spans at INFO and above to `<state>/logs/cli.log`, one JSON object per line, beside
`daemon.log`. Each line carries `ts`, `kind` (`log` or `span`), the event or
span name, a span's `duration_ms` and status, the emitted attributes, `pid`,
and the command name (never the rest of argv, which can carry a token).

### Which processes {#which-processes}

The daemon is left out because it already logs to `daemon.log` and runs for
days. The client hooks (`claude-hook`, `codex-hook`, and any other `*-hook`
command) are left out because they run on every tool call: they would add
latency to the client and bury the commands a person ran.

### A hook that cannot run {#hook-failures}

The exception is a hook whose plugin is unavailable. It exits 0 so it cannot
block the client, which would otherwise leave no trace of why nothing was
recorded. It appends one `dispatch.hook_unavailable` line naming the plugin and
what failed to load. A broken plugin fails on every tool call, so each hook
command writes at most one line an hour, held by the mtime of a marker file in
`run/`. A hook that runs still writes nothing.

### Beside the exporters {#beside-the-exporters}

The file is installed beside whichever LLP 0021 exporter applies, not instead
of it. It writes a local file and never an OTLP listener, so it cannot
reintroduce the self-loop LLP 0021 #self-loop-guard exists to prevent.

### Bounded {#bounded}

At process start a file past 10 MB is renamed to `cli.log.1`, replacing the
previous one, so the two files together stay near 20 MB however many
commands run. A single process writes at most 10 MB and then one
`cli_log.truncated` line. A 14,000-session import writes about 5 MB.

Writes are synchronous. The run this log exists for is the one somebody
stops with Ctrl-C, and buffered lines would die with it. Each write is one
small append, made only when a record is emitted.

A log location that cannot be created or written turns the file off for the
rest of the process. It never fails a command.

### Import progress, not one line per session {#import-progress}

The file keeps INFO and above. A history import's per-session line is DEBUG:
at about 430 bytes it made a 14,000-session import 6 MB, and a 100,000-session
history would hit the per-process cap partway and lose the end of the run,
which is where a stall shows. Dev telemetry and OTLP still receive it.

In its place the import runner logs `backfill.progress` every 5 seconds
(files done out of the total, items, rows, elapsed, and the file it is in and
for how long) and `backfill.slow_file` for any file that takes over a second,
with its path and size. A stall names its file within 5 seconds, and the log
grows with the length of the run, not the size of the history.

A progress line also says where the time went, because "slow but moving" does
not name a cause: the time spent building rows and writing them, the process's
memory, and any numeric counter the provider reports with its progress (the
Claude importer's git lookups and their total time). Only numbers are taken
from a provider, under at most 16 short lowercase names, so it cannot put a
path or text in the line. One last line is
logged when the scan ends, and `backfill.flush_started` marks the start of the
final flush, the one step that otherwise logs nothing until it is over.

Spans follow the same rule. A span under 100 ms that did not fail stays out
of the file: an import emits several per session, and they would fill the cap
the same way. Slow and failed spans, which are the ones that explain a
problem, stay in.

These lines name the file, not its folder. A Claude Code transcript's folder
encodes the project path, and hypignore and local-only are not consulted on
this path, so a folder the person marked would otherwise reach the log. The
file name (the session id) and its size are enough to find it on the machine.

### What a person typed stays out {#no-content}

The file is diagnostics, not a record of use. Attributes that carry what a
person typed rather than what the program did are dropped before a line is
written; today that is the text of a SQL query (`sql_truncated`), and the status
message of a failed query, which quotes the SQL around the error (its
`error_kind` stays). Dev telemetry and OTLP still receive them.

Any other error text (a message, a stack, a child's output) is kept, because
an error without its message is rarely diagnosable, and scrubbed first: the
shared secret rules, a known token prefix and what follows it (an error quotes
a key cut short), a URL password, and the value of a name that says it is a
credential, then cut to 1,000 characters. The quote of its input that a JSON
parse error carries is removed outright: the input is often a transcript, so
the quote is a piece of a conversation. The file stays on the machine, and
these rules are for the day someone sends it to us.

### Never the first write {#never-the-first-write}

The log does not create the state root. A setup preview must leave a fresh
HOME empty, and a first `hyp init` emits before it has written anything. Until
the state root exists, lines wait in memory under the same per-process cap,
and land as soon as it does, so a first setup is logged from its first line.

## Consequences {#consequences}

- On a support call: `tail -f ~/.hyp/hypaware/logs/cli.log`, or send the file.
- What the file holds is what LLP 0021 #secret-safety already allows in an
  emitted attribute: local paths and session ids, never credentials or prompt
  content. It is created `0600` in a `0700` directory.
- Dev telemetry's per-pid JSONL files are unchanged and still the smoke
  assertion surface.
