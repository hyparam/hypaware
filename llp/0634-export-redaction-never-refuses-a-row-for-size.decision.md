# LLP 0634: Export redaction never refuses a row for its size

**Type:** Decision
**Status:** Draft
**Systems:** Sinks, Privacy
**Author:** Kenny / Claude
**Date:** 2026-12-02
**Supersedes:** LLP 0503 (#custom-regex, the exceeded row budget failing the read)
**Related:** LLP 0568 (#irreversible: over-budget rows are written at record time), LLP 0572

## Context {#context}

LLP 0503 made a row past the redaction budget (100000 visited values, depth
64, 16 MiB of UTF-16 text) fail the export read. A failed read fails the whole
export, and the next tick reads the same row again, so one oversized row
stops its partition from ever exporting. On a server archive, a single row of
about 53 MB of text failed one day's export every hour for weeks. Each attempt
also left the batches committed before that row in the table, duplicating
them.

The budget protects the custom-pattern worker (a 64 MiB heap and a one-second
deadline). The built-in rules are linear text scans and need no such
protection. Record time (LLP 0568) already writes an over-budget row instead
of refusing it.

## Decision {#decision}

### An over-budget row degrades, on both seams {#degrade}

Export handles a row past the budget the way record time does: each column is
walked again on its own budget, and only a column still past it degrades. A
string gets the text rules once as flat text, a hidden file's content and a
credential key's value are masked, and a nested value the walk could not
finish is dropped. The rest of the row is redacted as usual. No row is refused
for its size, so an oversized row is exported and the partition moves on.

The conservative export rules otherwise stay: a read without a known path is
still masked at export. Export logs `cache.export_redaction_over_budget` with
the dataset and count, as record time logs `cache.record_redaction_over_budget`.

### Quoted credential keys are text rules {#quoted-keys}

A degraded column is scanned as text, so a credential stored under a key name
(`{"password": "..."}`) is no longer caught by the key walk. The built-in
assignment rule (`password=...`, `api_key: ...`) also accepts a quoted or
escaped-quoted key, so the JSON form is masked as text on both seams, and
escaped JSON inside a string, which the walk never parsed, is masked too. It
widens an existing pass rather than adding one. For the same reason the built-ins add HTTP
Basic credentials (`Basic` and 16 or more base64 characters), alongside
`Bearer`, so an `authorization` value is masked as text too.

### Custom patterns on an oversized row {#custom-oversized}

Custom patterns still run only in a worker with a heap limit and a deadline.
A row past the budget goes to a one-off worker sized to it: a heap of 64 MiB
plus four times the row's text, and one second of deadline per 16 MiB of
text. The worker is terminated after that row. Ordinary rows keep the shared
64 MiB, one-second worker.

A timeout or worker failure still fails the read, with no unredacted
fallback (LLP 0503#custom-regex).

## Consequences {#consequences}

- Inside a degraded column only the text rules apply: a sensitive file path
  nested in it is not recognized, as at record time. A credential key is
  recognized only in its `key: value` text form (#quoted-keys).
- Work stays bounded per row: one linear pass per degraded column on the main
  thread, and memory proportional to the row, which the reader already holds.
