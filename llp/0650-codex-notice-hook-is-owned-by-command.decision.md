# LLP 0650: Codex attach keeps one hook in hooks.json, owned by its command

**Type:** Decision
**Status:** Draft
**Systems:** Plugins, Config, Onboarding
**Author:** Phil / Claude
**Date:** 2026-12-01
**Extends:** LLP 0045
**Related:** LLP 0045 (the disk-driven undo), LLP 0141 (one Codex config serves CLI and Desktop), LLP 0429 (transcript capture writes no managed route), LLP 0648 (the notice), LLP 0649 (the on/off key)

> Codex attach adds one `SessionStart` handler to
> `$CODEX_HOME/hooks.json`, in both capture modes, and the shared disk detach
> removes it. The handler is recognised by its command, not by a marker key.
> Chosen over an inline `[hooks]` block in `config.toml`, where an existing
> static `SessionStart` array would make the appended table a parse error
> that breaks Codex.

## Context

Codex shows a hook's `systemMessage` to its user, which is the only surface
it offers for the recording notice
([LLP 0648 #delivery](./0648-recording-notice-at-chat-start.decision.md#delivery)).
Until now attach wrote nothing for a transcript-mode Codex
([LLP 0429](./0429-codex-capture-leaves-inference.spec.md)), so this is
the first thing HypAware keeps in a transcript-mode Codex config.

Codex asks its user to review a new or changed hook before it runs, and ties
that approval to the command text.

## Decision

### Ownership is by command {#ownership}

A handler is HypAware's when its command runs `codex-hook classify-cwd`.
Attach replaces exactly those handlers and detach removes exactly those.
Codex owns the schema of `hooks.json`, so HypAware adds no `_hypaware` key to
it. The person's own hooks, on `SessionStart` or any other event, are never
edited.

A `hooks.json` that is not valid JSON, or not the shape Codex documents, is
left byte for byte as it was. Attach still succeeds and says the hook was
not installed.

### Attach {#attach}

Attach installs the handler even when recording notices are off, so the
folder question still works. Changing either preference needs no re-attach.
The command is `<hyp binary> codex-hook classify-cwd`. A second attach with
the same binary path writes nothing, so the approval the person gave stays
valid. A moved binary replaces the handler and Codex asks again.

An `npx` run has no binary that will exist when Codex next starts. Attach
points the hook at an installed `hyp` when there is one and installs no hook
when there is not.

Attach's `--json` `changed` field keeps describing the managed route alone.

### Detach {#detach}

`detachClientFromDisk` removes the handler after the TOML step for the
`codex` client, and deletes `hooks.json` when nothing else is left in it.
This runs whether or not `config.toml` carries a managed block, since a
transcript-mode install has the hook and no block.

## Alternatives rejected

- **Inline `[[hooks.SessionStart]]` in `config.toml`.** Safe to append only
  when no static `SessionStart` array or inline `hooks` table exists, and a
  mistake there stops Codex from starting.
- **A marker key in `hooks.json`.** Not our file's schema to extend.
- **Install only in gateway mode.** The notice matters as much for the
  default transcript capture.

## Consequences

- Codex shows "Hooks need review" once after attach adds the handler.
  Neither the folder question nor the notice runs until the user trusts it.
- When enabled, the notice appears after the first prompt, because that is when Codex
  starts the session.
- The same handler now also delivers the folder classification prompt
  ([LLP 0106](./0106-session-start-classification-hook.decision.md)) as
  `additionalContext` when Codex runs it as a real hook. Run by hand it still
  prints the plain-text nag.
