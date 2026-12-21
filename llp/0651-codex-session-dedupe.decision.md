# LLP 0651: Check incoming Codex part IDs in bounded passes

**Type:** Decision
**Status:** Draft
**Systems:** Backfill, Gateway, Cache
**Date:** 2026-12-21
**Extends:** LLP 0359#bounded-dedupe
**Related:** LLP 0311, LLP 0583

## Context

LLP 0583 splits a rollout into small batches to bound message memory.
Restarting a session lookup for each batch made 166,372 incoming rows
visit 31.8 million stored IDs in one measured import. Remembering a
whole stored session would lose the saving on the largest sessions.

## Decision {#incoming}

After the first eligible item, preview the same Codex files with private
sweep bookkeeping. Group incoming part IDs by session and mark matches
in one read per committed partition. Narrow groups use the existing
session filter. Wide groups stream identity columns and check session
membership locally. The limit is 200,000 incoming keys or 16 MiB of
UTF-8 key and session text per pass, whichever comes first. Count bounds
map entries separately from text. Release the group before filling the
next one. A single oversized batch uses the ordinary lookup.

The real reader keeps the original order, policy checks, cross-batch links,
error reporting and fingerprint rules. Only its current item can use the
preview. A changed key, incomplete preview or replaced partition cursor
falls back to the existing lookup. Cursor replacement matters even when
the epoch and row count stay the same. Watch the dataset directory before
discovering sources so a first commit during discovery invalidates the
pass. Skip the preview if a writer already holds a mutation guard. Its
Iceberg commit can become visible before it replaces the cursor or releases
the guard. Pending writes and IDs emitted in the run keep their separate
checks from LLP 0359.

This trades a second bounded read of the input for fewer Parquet reads.
The new budget covers the incoming index. Existing rollout, spool and
in-run bookkeeping retain their own lifetimes. Dry runs, unchanged sweeps
and imports without committed rows skip the preview.
