# LLP 0656: Share repository discovery across bundled adapters

**Type:** RFC
**Status:** Draft
**Systems:** Sources, Plugins, Backfill
**Date:** 2026-12-27

## Ownership

Bundle the same internal Git helper into each adapter that recovers repository
metadata from a recorded working directory. This keeps adapters independent
and gives credential stripping and the two Git probes one implementation.

- @ref LLP 0032#remote-redaction [extends]: share the source for offline probes. Live hooks still redact at ingress.
- @ref LLP 0573#manifest [extends]: Crush imports the helper from core.
- @ref LLP 0586#manifest [extends]: Mastra Code does the same.

## Lookup lifetime {#lifetime}

Reuse a directory's result within one poll or import. Goose and Hermes now
follow the same rule as Crush and Mastra Code for polls. Discard the lookup
after the pass so a moved checkout or changed origin is probed again.
