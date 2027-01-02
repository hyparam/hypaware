# LLP 0657: The Claude import fills gaps in Desktop sessions it already records live

**Type:** Decision
**Status:** Draft
**Systems:** Plugins, Backfill
**Author:** Kenny
**Date:** 2026-12-29
**Extends:** LLP 0140 (#gate-before-projection), LLP 0358 (#onboarding)
**Related:** LLP 0252, LLP 0346, LLP 0466, LLP 0654

> Claude Code capture records a Claude Desktop session live even when Desktop is
> not in the config, but the import gate then refuses that session's transcript.
> So whatever is said while the daemon is down is lost for good. A session that
> is already recorded live now passes the gate, from its first live row on.

## The gap {#gap}

A Desktop session in the shared `~/.claude/projects` tree runs the user's Claude
Code settings, so the telemetry lane of `@hypaware/claude` records it, with
`client_name = 'claude'` and `entrypoint = 'claude-desktop'`. The import decides by
the entrypoint alone (LLP 0140), and holds the session back when Desktop is not
configured. During an app update on Windows the daemon was down for about 95
seconds, and an assistant message written then never reached the cache. The
transcript had it, and `hyp backfill` reported nothing to import.

## The rule {#rule}

A session that the entrypoint gate holds back is imported after all when a live lane
of the scanning client has a stored row for it:

- **From the first live row on.** Lines from before it, and lines without a time, stay
  out. HypAware was not recording then, and LLP 0140's consent argument still holds
  for them.
- **Under the scanning client**, `claude`, like the live rows beside it. The
  entrypoint column still says `claude-desktop`, so a Desktop opt-out withholds the
  imported rows as it does the live ones (LLP 0346).
- **Not when either client is detached** (LLP 0466). That is an answer, unlike a
  client that is merely absent from the config.
- **Not for sessions in Desktop's own container.** Those are owned by their root
  (LLP 0140 #container-root-owns).

The checks before the gate (ignored sessions and their forks, ignored folders,
OpenCode ownership, the import window) apply as before.

## The evidence {#evidence}

A live row has `conversation_source = 'claude_code'`; an imported one has its client
name there. Only live rows count, so rows imported before LLP 0140 do not open the
gate, and an import cannot vouch for itself. Purged rows are not read, so a purged
session has no evidence left. Pending rows count like committed ones.

When the stored rows cannot be read the session stays out, the run logs
`live_recording_lookup_failed`, and the scheduled sweep reads that file again on its
next pass.

The lookup is one read on the leading sort key per held-back session, plus one pass
over the pending rows per run. The sweep skips unchanged files before it gets here
(LLP 0359), so an idle machine does neither.

## Limits {#limits}

- A session that began while the daemon was down, and never got a live row, stays out.
- Rows say when recording began, not when it was switched off for a while. A session
  that went on while Claude was detached is filled once it is attached again. Claude
  Code's own sessions already behave this way.
