# LLP 0647: The server cache skips export redaction

**Type:** Decision
**Status:** Draft
**Systems:** Cache, Sinks, Privacy
**Author:** Kenny
**Date:** 2026-12-13
**Related:** LLP 0503, LLP 0566, LLP 0568, LLP 0572, LLP 0634

Extends [LLP 0572](0572-server-cache-skip-and-file-payload-mask.decision.md)
(#server-skip: the server cache skips the export pass as well as the record
pass) and [LLP 0503](0503-export-content-redaction.decision.md) (#export-seam:
export redaction gains one kernel option that turns it off, used by the server
cache).

## Where a row is scanned today {#passes}

A row a collector records and syncs to a server meets the built-in rules of
LLP 0566 at four points:

1. **Client, recorded.** Before the row is written to the local cache
   (LLP 0568 #seam).
2. **Client, forwarded.** When the row leaves `storage.readRowsSince` for the
   server or any other sink (LLP 0503 #export-seam). This pass also applies the
   org's custom patterns and the stricter file rule for a read whose path is
   not established.
3. **Server, recorded.** Skipped since LLP 0572 #server-skip.
4. **Server, exported.** When the server's archive export reads its own cache
   through the same `readRowsSince`.

Pass 4 runs the built-ins only, on rows that passes 1 and 2 already scanned
with the same rules.

## The server cache skips the export pass {#server-skip}

`createQueryStorageService` in `src/core/cache/storage.js` takes
`exportRedaction`, default `true`. `createKernelRuntime` passes it through
when a caller sets it to `false`. With it off, `readRowsSince` yields each row
as stored: no built-in rules, no custom patterns, no file masking, and no
forced tool-context columns for the scan. Purge checks and usage-policy
withholding are unchanged.

The server cache sets it off, for the reason LLP 0572 gave for the record
pass: its rows were redacted by the client that sent them. A row cannot reach
a server through a collector without passing the client's export seam, so
pass 2 has always run on it, including for clients older than record-time
redaction.

Rows with no client behind them (direct JSON intake and hosted traces) are
scanned by the server before their first write. That policy is the server's
own and does not depend on this pass.

This is a kernel API option, not a config key. LLP 0503 #config still has no
disable switch, and a client install has no way to turn the export pass off.

## What is given up {#given-up}

- **A rule added after a row was sent.** Pass 4 applied the server's current
  built-ins to rows the client scanned with its own, possibly older, set. The
  server archives a day's rows the following night, so the window this covered
  was about a day.
- **A second check on the client.** A modified or broken client could send
  unmasked rows, and pass 4 would have masked what the built-ins match. Such a
  client writes only into its own org's archive, and the server already stores
  and serves what it sends between arrival and export, so pass 4 was not a
  boundary.

## Cost {#cost}

On a day of 76,454 real gateway message rows, reading the day for export took
about 12 s, of which about 80% was the built-in rules; writing it took about
4.4 s. The rules run on the main thread between microtask yields, so they also
hold the event loop: the server's nightly export stalled it for 1 to 3 s at a
time, 13 to 48 times a night. The option removes that work and adds no state.
