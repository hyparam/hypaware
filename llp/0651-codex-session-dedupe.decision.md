# LLP 0651: Reuse committed IDs across Codex batches

**Type:** Decision
**Status:** Draft
**Systems:** Backfill, Gateway, Cache
**Date:** 2026-12-21
**Extends:** LLP 0359#bounded-dedupe
**Related:** LLP 0311, LLP 0583

## Context

LLP 0583 splits a rollout into bounded batches. Each batch can restart
the same session lookup from its first row. The cost grows quadratically
when the batch count and committed session length grow together. Even
an initial import needs duplicate checks across files and pending writes.

## Decision {#reuse}

Keep the first batch's early exit. For a second consecutive indexed Codex
batch in the same session, finish the scoped read and reuse its part IDs
across threads in that session. Keep only the current session per run
token. Check partition paths, epochs and row counts before reuse so an
append or generation change prompts a new read. This is a short-lived
snapshot. A concurrent rewrite preserving all three can escape detection
until the next session or run.

Limit the set to 160,000 keys and 8 MiB of UTF-8 key text. One measured
session needed 128,694 keys and about 6 MB of text. Count and bytes bound
the set overhead and key storage separately. On overflow discard the set
and use candidate checks for the rest of that session. A failed or
unrestricted read never supplies a reusable set.

The pending-write snapshot, in-run duplicate checks and flush settlement
keep their existing behavior. No message bodies or durable index are added.
