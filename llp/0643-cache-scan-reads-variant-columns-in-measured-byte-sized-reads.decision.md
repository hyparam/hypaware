# LLP 0643: A cache scan reads variant columns in measured, byte-sized reads

**Type:** Decision
**Status:** Draft
**Systems:** Cache, Query
**Author:** HypForge / Claude
**Date:** 2026-12-08
**Extends:** LLP 0054 (#memory-invariant: what one scan batch holds of a variant column is bounded by bytes, not by the batch)
**Related:** hyparam/hypaware#3164 (the processing child's heap aborts), #280 (the first sync's out-of-memory)

## Context {#context}

`scanResolvedRows` (src/core/cache/iceberg/store.js) reads a scan batch's
columns and yields the batch's rows. Until this decision it decoded every
requested column for all of a batch's selected rows before yielding the first,
so what a scan held was one whole batch of every column.

A VARIANT value decodes into a JS object tree many times its JSON. On a copy of
a busy recorder's store, one central-sink export read of 1,794 claude message
rows held 1,442 MB live: almost all of it the `tools` column, about 60 KB of
JSON a row and about 0.8 MB of heap a row once decoded. That peak, on a heap
already near V8's default limit, is what aborted the processing child every
few days (#3164). LLP 0054#memory-invariant asks that peak execution memory not
grow with the rows scanned; a batch's decoded variant column grew with the
batch's rows times their width.

## Decision {#decision}

- **Variant columns are read in measured reads.** The columns are the table's
  `variant` fields by its current Iceberg schema. In each batch:
  - the first read is `SCAN_PROBE_ROWS` (64) rows, every value measured as
    JSON;
  - each later read covers about `SCAN_SLICE_BYTES` (1 MiB) of JSON at the last
    measured average width, at most `SCAN_MAX_SLICE_ROWS` (8,192) rows and at
    most `SCAN_READ_GROWTH` (4) times the rows of the read before it, and
    `SCAN_SAMPLE_ROWS` (16) of its rows, spread across it, size the next;
  - every row is decoded once, and each read is its own sub-batch so the
    engine's per-batch read cache lets it go.
- **Every other column is read once per batch, as before.** A batch with no
  variant column in its projection, or with no more rows than the probe, takes
  the original loop.
- **The rows and bytes out do not change.** Only when and how much of a
  variant column is decoded at once changes.

## The bound and what it costs {#bound}

- **What one read holds** of a variant column is about 1 MiB of its JSON at
  the measured width: about 17 rows at the recorder's `tools` width.
- **The worst case is narrow then wide** {#narrow-then-wide}. A measurement
  counts empty values, so 64 rows with no `tools` measure 0. When a probe or a
  sample measures narrow and the rows after it are wide, the read that follows
  decodes them unmeasured, but covers at most 4 times the rows just read: 256
  rows after the probe, about 200 MB at the recorder's `tools` width. The read
  after it is sized from what it measured. After a long run of narrow reads the
  reads have grown, and the one that meets wide values can reach 8,192 rows: the
  growth cap bounds how fast that happens, not where it ends.
- **The cost is CPU on scans that read a variant column** {#cost}. A read
  boundary inside a Parquet page decodes that page again, and the probe decodes
  the first rows' page on its own. On an ai_gateway_messages-shaped fixture of
  59,381 rows: a read of `attributes` alone and a usage-shaped read were 12 to
  20 percent slower than before; star and `tools` reads 35 percent; exports 0 to
  6 percent; scans with no variant column within noise. The cap trades the two:
  at 1,024 rows narrow reads were 50 to 60 percent slower, at 16,384 within noise
  with a 16,384-row unmeasured read. The growth cap of 4 cost little on top:
  the reviewer measured `attributes` reads at 78 ms with it, and on this seat's
  runs they moved from about 70 to 73 ms.

## Alternatives {#alternatives}

- **Slice every column, or every variant column, by a fixed row count.**
  Rejected: a narrow column read per slice decodes its pages once per slice.
  Every column at 64 rows made narrow scans about 4 times slower; every variant
  at 64 rows made `attributes` reads 5 to 6 times slower.
- **The Parquet footer's per-row-group width** {#footer}. Each row group's
  uncompressed column-chunk size and row count give a column's width with no
  probe and no unmeasured read: the clean answer to both the cost and the
  narrow-then-wide case. It is not used because neither the batch nor the
  source reaches it: icebird reads the footer inside `readDataFileBatches` and
  does not expose it, and our writer leaves the Iceberg manifests'
  `column_sizes` empty. Exposing it is icebird's choice.
- **A cheaper VARIANT decode.** The expansion (about 13 times the JSON) is
  hyparquet's decoder; a decode straight to JSON text would cut what any read
  holds. Not ours to change here; recorded on #3164.
