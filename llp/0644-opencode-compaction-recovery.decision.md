# LLP 0644: OpenCode compaction recovery from the live listener

**Type:** Decision
**Status:** Draft
**Systems:** Sources, Plugins, Backfill, Privacy
**Author:** HypForge steward
**Date:** 2026-12-12
**Related:** LLP 0306, LLP 0359, LLP 0502, LLP 0576

## Context {#context}

LLP 0576 #interfaces leaves messages before a compaction to the exact-session
export, but nothing ran that export by itself. OpenCode 2.3.1 compacts in the
background and swaps the summary in at the next runner step, often
milliseconds after an assistant message settles. `session.context`, the only
history the V2 plugin API offers, then starts after that message, so a
debounced live snapshot (LLP 0502) can miss it for good (issue #3195). The
plugin's `SessionDomain` has no message read or export, and
`session.context` takes only a session id, so the plugin asset cannot read the
missing message itself.

## Decision {#decision}

The listener starts the recovery. When a V2 snapshot that passed the live
privacy gates contains a completed compaction (`type: 'compaction'`,
`status: 'completed'`) newer than the last one seen for that session, the
listener queues one exact-session export of that session. It writes the
export through the same projected-exchange writer as live capture, so part-id
dedupe drops what was already stored and only the missed rows land. A
running or failed compaction starts nothing, and OpenCode 1 snapshots never
match. The newest completed compaction anywhere in the window is used, since
OpenCode reads from an older compaction when the newest window cannot replay.

Recovered rows keep the entrypoint of the live snapshot that triggered them
and carry `gateway.source: 'opencode-export'`. No dataset field,
configuration key or dependency is added.

## Privacy {#privacy}

The export goes through the backfill provider's own per-session step, which
LLP 0306 #recovery-lane gates: session ignore, a known cwd, and the usage
policy read from the exported session's directory. The listener also checks
session ignore when the job runs, not only when it was queued, so a session
opted out while it waited is never exported. local-only rows keep their cwd
and are withheld at the export seam, as live rows are.

## Bounds and cost {#cost}

- One export at a time per listener, with no retry.
- At most 128 sessions waiting and 128 remembered compactions, oldest
  evicted. An evicted waiting session is forgotten too, so its next snapshot
  queues it again.
- The existing 60 s export timeout and 32 MiB output ceiling apply. Each
  export also runs `opencode --version` once, in a fresh runner, so an
  upgrade or a transient failure is never pinned.
- A missing `opencode` binary (a Desktop-only install) is logged once with
  `error_kind: opencode_cli_absent`, shown in source health, and stops the
  recovery for the listener's lifetime.
- At daemon restart nothing is remembered, so the first snapshot of each
  already compacted session exports it once, under the same bounds.

Telemetry is `opencode.compaction.reconcile` with ids, counts and a
disposition. It carries no content, paths or prompts.

## Alternatives {#alternatives}

- **Snapshot at once on compaction or step events.** It is still a race and
  depends on upstream event names.
- **The plugin `compaction` hook.** Its messages are model request messages,
  not stored session messages with their usage and cost, and a background
  compaction can run before the step it later hides. It would also make the
  managed plugin a model hook, a larger change than this one.
- **A scheduled sweep (LLP 0359).** It would also recover other live gaps,
  but it is a separate decision and is left as a follow-up.

## Unverified {#unverified}

The upstream behaviour is read from the 2.3.1 source at `c769de83`, not from
a live OpenCode run. That a just-settled message is in the export rests on
`opencode session export` reading the running server's store.
