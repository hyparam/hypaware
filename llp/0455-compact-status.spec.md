# LLP 0455: Compact status puts client sharing and attention first

**Type:** Spec
**Status:** Draft
**Systems:** CLI
**Author:** Brendan / Codex
**Date:** 2026-09-29
**Related:** LLP 0009, LLP 0188, LLP 0200, LLP 0257, LLP 0330, LLP 0385

<!-- @ref LLP 0009#central-help-interception [extends]: add the verbose option to status registration and parsing -->
<!-- @ref LLP 0188#never-silent [extends]: present the sharing split per client in the compact view -->
<!-- @ref LLP 0330#capture-health-line [extends]: bounded flush evidence moves under Attention in compact text -->
<!-- @ref LLP 0385#sources-state-is-a-verdict [constrained-by]: preserve collector and JSON verdicts -->

## Compact view {#compact-view}

The default `hyp status` text answers whether the daemon is running, how much
storage it uses, which clients are configured, their sharing policies, and what
needs attention. `--verbose` retains the detailed inventory and setup history.
`--json` retains its existing report and takes precedence over `--verbose`.
Both text views share the Attention summary and primary next steps. Verbose
places it before the detailed inventory, which retains source health and full
diagnostic repair details for inspection.

The presentation heading says `Needs attention` when there are warnings,
errors, source health problems, unfinished client actions, or a stopped daemon.
It is an attention cue, not a change to the collector's `overall` verdict
(LLP 0385). Configured or attached does not mean capture has been verified.
An existing `unknown` capture-health answer reads `Capture unconfirmed` in the
client table and needs attention in both text views, without changing the
collector verdict or inventing a capture outage. One case reads differently:
a transcript-lane Codex answer with no row ever captured, no failing history
import, and no sign Codex ran on this machine (its sessions directory missing
or empty) reads `No activity yet` and needs no attention (issue #3080). The
`status` command reads that directory, one read of its first entry; the report
and `--json` keep `unknown`. A sessions directory with entries keeps the
warning, so a Codex that runs but is not captured still needs attention. Local Codex users without the
hosted plugin also see that Codex Cloud and ChatGPT Work are separate setup
choices. This describes source coverage, not evidence that work was missed.

Each configured client or picker source carries `Sync` or `Local only` from
the existing sharing split (LLP 0188). An enrolled host without a readable
policy shows `Unknown`; it must not infer permission from configuration
provenance. A host whose central config layer status cannot read (the
collector's `config_central_unreadable` diagnostic, whichever way the layer is
unreadable) is the same case: compact `Sharing` reads `Unknown`, each client
reads `Unknown`, and verbose prints the split as unknown and an empty sink
list as none visible rather than keeping data local, never `No organization
sync` or `Local only`. Unknown says what the report cannot see; it does not
claim a running daemon stopped forwarding. `--json` keeps its null
`client_sync` and carries the evidence in that diagnostic, so all three views
rest on one collection. Sync is policy, not delivery confirmation.
Unconfigured clients are omitted unless attached or carrying a probe error.
Sources without attach probes, including Hermes and raw gateway sources,
remain visible in the split.

First-sync holds, directory withholding, and the new-folder policy remain
visible in both views. Product telemetry remains visible when enabled.

A telemetry gap is labeled `Telemetry may be interrupted`, with last telemetry
and transcript activity ages and a primary next step. This does not claim an
exact set of missing records. The compact view prints each gap once under
Attention rather than repeating its diagnostic message. Other diagnostics
retain a message and their first repair; all repairs remain in `--verbose`.

Cache flush failures retain their attempt tense, bounded table evidence, exact
overflow count, and JSON pointer (LLP 0330). Routine maintenance keeps its
diagnostic and inspection command but moves the partition inventory to verbose.
Paths, plugin inventory, proxy trust details, configuration etags, recent
entrypoint inventory, and completed setup actions also move to verbose.

## The verdict rides on the heading {#verdict-headline}

The heading is the compact view's only rank. `Needs attention` alone cannot
separate an outage from an advisory, so the heading appends ` (degraded)`
whenever the collector's verdict is not `healthy` or any diagnostic carries
`error` severity: `HypAware · Needs attention (degraded)`. The two existing
words are unchanged and the marker only ever follows `Needs attention`, so a
`Healthy` heading and anything reading either word still see what they saw.

The marker is the verdict and the rank at once because the collector derives
one from the other: an `error`-severity diagnostic is what degrades
`overall`. Reading both is what keeps the heading from contradicting the
`[ERROR]` tags `--verbose` prints for a report whose `overall` disagrees with
its own diagnostics. The heading prints a literal, never `overall`'s bytes,
and both inputs are collector enums rather than anything read back out of
`status.json`.

The per-diagnostic `[ERROR]`/`[WARN ]` tag stays in `--verbose`, where the
diagnostics section already prints it. The compact Attention block keeps its
uniform `!`: severity is a property of diagnostics only, and the block also
carries a stopped daemon, capture gaps, source and client probe errors,
unfinished client actions, and flush failures, which have no severity to
print. Ranking only the rows that have one would read as ranking the rest
below them. `--verbose` and `--json` are unchanged.

## Which install answered {#identity}

Both text views open with the install's identity: the facts `hyp version`
prints (version, platform and arch; verbose adds node and `hyp_home`, since
paths stay out of the compact view) and the gateway id this host forwards
under. Status reuses `hyp version`'s own helper, so the two commands never
disagree.

The gateway id is minted by the server and read from each `@hypaware/central`
sink's persisted identity (its `identity.persisted_path`, else the per-plugin
default), the same file the sink and `hyp remote login` use. Only `gateway_id`
is read out; the JWT beside it never is. A host with no central sink reads
`Not enrolled`. A configured sink whose identity is absent, or names another
server while a join token is configured, reads `Pending (not issued yet)`: the
sink mints on first activation. An identity another server minted, with no
join token to replace it, reads `Enrolled with another server`, because the
sink refuses it until `hyp join` or `hyp remote login` runs. A file that names
no gateway id reads `Unreadable identity`. Several central
sinks are each named. `--json` carries the same values under `identity`, with
a null `gateway_id` when none is issued.

## Cost and validation {#validation}

Both views use one existing status collection. Rendering adds no filesystem,
network, process, or cache probes. Client and health maps bound lookup work to
the number of report entries; flush evidence keeps its eight-table text cap.

Tests cover mixed sharing, unknown policy, probe-less clients, quiet unused
clients, warning and degraded headlines, gap timestamps, privacy notices,
bounded flush failure evidence, and verbose/JSON CLI dispatch. Existing
detailed renderer tests continue to cover the verbose report.
