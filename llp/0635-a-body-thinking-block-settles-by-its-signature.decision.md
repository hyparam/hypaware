# LLP 0635: A body-derived thinking block settles by its signature

**Type:** Decision
**Status:** Draft
**Systems:** Gateway, Sources, Plugins
**Author:** HypForge
**Date:** 2026-12-04
**Extends:** LLP 0389 (#match-key-on-bodies: the one block its content key cannot join)
**Related:** LLP 0027, LLP 0435 (the same move for tool ids)
**Tracker:** hyparam/hypaware#3075

## Context {#context}

LLP 0389 gives a body-derived row a content match-key, so flush-time
settlement can move it onto its transcript line's uuid and the `part_id`
dedupe collapses the two lanes. That works when both lanes hold the same
content. A thinking block does not: Claude Code writes the thinking text to
the transcript but redacts it in the response body it spools for the OTEL
lane, so the body-derived row's `content_text` is `<REDACTED>` and its key is
computed over that marker. The key never equals the line's, the row keeps
its fallback identity, and every thinking block on a machine running both
lanes is stored twice (hyparam/hypaware#3075).

Both copies carry the block's signature, unchanged. The body-derived row
already stores it in `thinking_signature`.

## Decision

### The signature joins a thinking block across the two lanes {#signature}

**A body-derived `reasoning` row on the `claude_code` lane settles onto the
transcript line whose single `thinking` block has the same signature.** The
transcript index maps each signature to its line, as LLP 0435 maps tool ids.
A signature found on two lines is ambiguous and matches neither, so the row
stays on its fallback id. A miss is counted by reason:
`thinking_signature_not_in_transcript`, `thinking_signature_ambiguous`, or
`thinking_line_no_uuid`.

Only single-block lines are indexed. Claude Code writes one line per block,
and a body block projected on its own keeps `part_index` 0, so the settled
`part_id` is `<uuid>#0` on both lanes.

### The kept row carries the transcript's text {#survivor}

**On settlement the row takes the line's thinking text in place of the
marker.** Once both rows share a `part_id`, the dataset keeps whichever lane
wrote first. Without this, the result would depend on timing: the real text
when the sweep wrote first, `<REDACTED>` when the OTEL lane did. With it,
both copies say the same thing. The text is the transcript's own, which the
sweep stores anyway, so nothing new is recorded.

## Consequences

- Per settled row: one map lookup, and one field copied. The index adds one
  map entry per thinking line, built in the pass that already walks the
  transcript.
- A thinking line with an empty thinking text (Claude Code often keeps only
  the signature) settles with a null `content_text`, which is what the
  sweep's own row holds.
- Rows written before this change are not collapsed. The LLP 0027 re-settle
  sweep can give an old OTEL row the transcript `part_id`, but its de-twin
  rewrites one partition, and these twins sit in sibling source partitions
  (LLP 0389 #match-key-on-bodies, Consequences). The duplicates already
  stored stay until something deletes them.
- No stored format changes: no new column, attribute, or key.
