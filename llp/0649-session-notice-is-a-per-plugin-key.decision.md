# LLP 0649: The recording notice is switched per plugin, and only the person can turn it off

**Type:** Decision
**Status:** Draft
**Systems:** Config, Plugins, Usage-Policy
**Author:** Phil / Claude
**Date:** 2026-12-01
**Extends:** LLP 0031
**Related:** LLP 0031 (the two config layers), LLP 0037 (per-plugin config sections), LLP 0466 (the recording switch, read raw from both layers the same way), LLP 0621 (an earlier key the central layer cannot set), LLP 0648 (the notice), LLP 0650 (the Codex hook)

> Each collector plugin's own config takes `session_notice: "on" | "off"`,
> default on. `"off"` counts only in the person's local config. The org config
> can require the notice with `"on"` and cannot remove it. Chosen over one
> machine-wide command-set preference, which could not differ by collector,
> and over ordinary layering, which would let an org silence the one thing
> that tells people they are recorded.

## Decision

### The key {#key}

`session_notice` sits in the collector plugin's `config`, beside its `attach`
and `backfill` blocks, and is validated by that plugin's section validator:

```json
{ "name": "@hypaware/pi", "config": { "session_notice": "off" } }
```

Absent means on. The four plugins that deliver a notice
([LLP 0648 #delivery](./0648-recording-notice-at-chat-start.decision.md#delivery))
accept it: `@hypaware/claude`, `@hypaware/codex`, `@hypaware/pi`,
`@hypaware/opencode`. Installed hooks and listeners read it at session start.
If Codex attach previously removed the hook, run `hyp client attach codex`
again after turning notices back on.

### The layers are not symmetric {#layers}

`isSessionNoticeOn` in `src/core/config/session_notice.js` reads both layers
raw and applies three rules in order:

1. Central `"on"`: the notice is shown. An org may require it.
2. Local `"off"`: the notice is not shown.
3. Otherwise it is shown. Central `"off"` is ignored.

Rule 2 holds even for a plugin the org config names, where
[LLP 0031](./0031-layered-config.decision.md) otherwise drops the local
entry at merge. That is the exception this document makes, and it is narrow:
the reader looks at this one key in the raw local file and changes nothing
about what the daemon boots.

The reason is who the notice is for. It tells a person they are being
recorded. That person turning it off loses nothing, because they already
know. An org turning it off for a team removes the disclosure from the
people it exists to inform.

An unreadable layer is silent on the question, so a broken config shows the
notice.

### Off means no hook in Codex {#codex}

With the notice off, `hyp client attach codex` removes the managed handler
([LLP 0650](./0650-codex-notice-hook-is-owned-by-command.decision.md))
instead of installing it, so Codex never asks anyone to review a hook that
prints nothing. Pi and OpenCode need nothing removed: their listener answers
"nothing to show".

## Alternatives rejected

- **A machine-local preference set by a command**, as the folder ask is
  ([LLP 0200](./0200-folder-ask-is-a-preference.decision.md)): one switch for
  the whole machine, where the surfaces differ by collector.
- **Plain layering** (central wins both ways): lets an org silence the notice.
- **A richer value set per plugin** (`start`, `footer`): deferred until a
  plugin has two surfaces worth choosing between.

## Consequences

- On an enrolled machine, a local entry that names an org-managed plugin is
  still reported by the merge as colliding with central. The notice key in it
  is honored anyway.
- There is no command that writes the key yet; a person edits the config.
- A central config carrying `session_notice` is rejected by an older client
  whose Pi or OpenCode validator refuses unknown keys. The server must not
  send the key to clients older than the release that ships this.
