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

## Not decided here

Removing a column from a table is still not supported. A dataset that
stops declaring a nullable column keeps it in its tables, null in new
rows.
