# LLP 0631: A writer older than a column still appends

**Type:** Decision
**Status:** Draft
**Systems:** Cache
**Author:** Kenny / Claude
**Date:** 2026-12-01
**Extends:** LLP 0029 (#additive-vs-breaking-boundary: what counts as a dropped column)
**Related:** LLP 0013

> A batch whose columns omit a nullable column the table already has is
> appended, and its rows read `null` there. The table's schema does not
> change. Omitting a required or a partition column is still rejected.

## What went wrong {#jam}

LLP 0029 let a newer writer add a nullable column in place. It left the
other direction as a breaking change: `mergeFieldIdsFromTable` threw
`column "x" cannot be dropped` whenever the columns it was handed lacked
one the table had.

A spooled batch carries the columns of the process that wrote it. During
an upgrade two versions write to the same spool, so a batch written
before a column existed can reach a table that already has it. The flush
drains in order and retries a failed batch, so one such batch stopped the
whole partition. On one machine a single batch of three rows, written
without the token columns, held back two weeks of Codex history.

## Decision {#omitted-nullable}

An omitted column is not a dropped column. Nothing is removed from the
table: the merged schema keeps the field with its id, and the batch's
rows simply have no value for it, which reads as `null`. This is the
mirror of what LLP 0029 already relies on, that a data file older than a
column reads `null` for it.

Two cases stay rejected, because a row cannot be null there:

- a **required** column the batch omits
- a **partition** column the batch omits

The merge adds no field and widens none in this case, so
`schemaNeedsEvolution` sees no delta and no schema commit is made.

## A retired column is dropped {#retired}

An omission cannot mean a drop, because an older writer omits every column
added after it. So a drop has to be said. A dataset lists the columns it has
stopped declaring in `cachePartitioning.retiredColumns`, and a table that
still holds one has it removed from its schema:

- on the next append to the table, in the same merge that adds a column, and
- on the maintenance tick, for a table nothing appends to any more.

Both are one metadata-only commit. No data file is rewritten: the old files
keep the bytes, no reader sees a field id the schema does not name, and a
later compaction writes files without them. On a copy of one local cache,
four partitions and 331,453 rows, the tick took 282 ms and every row read
back the same.

Three rules keep this safe:

- Only a nullable column that is not a partition column can be retired. A
  required or a partition column named in the list is left alone.
- A batch from an older writer that still carries a retired column has it
  left out, or the merge would add it straight back.
- A new column never takes a dropped column's field id. The merge counts up
  from the table's `last-column-id`, not from the highest id still in the
  schema, so a file that holds the dropped column cannot surface its values
  under the new name.

A retired name must not be declared again. The first use is
`logical_parent_uuid` and `attachment_type` on `ai_gateway_messages`, which
no row ever filled.

This covers the client cache. The server's cache and archive tables are
its own and still hold a retired column.

## Not decided here

A dataset that stops declaring a nullable column without retiring it keeps
it in its tables, null in new rows. Removing a required or a partition
column is still not supported.
