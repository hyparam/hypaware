# LLP 0649: Recording notices are opt-in per plugin

**Type:** Decision
**Status:** Draft
**Systems:** Config, Plugins, Usage-Policy
**Author:** Phil / Claude
**Date:** 2026-12-01
**Extends:** LLP 0031
**Related:** LLP 0031 (the two config layers), LLP 0037 (per-plugin config sections), LLP 0466 (the recording switch, read raw from both layers the same way), LLP 0621 (an earlier key the central layer cannot set), LLP 0648 (the notice), LLP 0650 (the Codex hook)

> Repeating a recording message at every chat start is too intrusive as a
> default. A person can opt in for any supported collector and an organization
> can require the notice. Neither choice changes what is recorded or synced.

## Decision

### The key {#key}

`session_notice` sits in the collector plugin's `config`, beside its `attach`
and `backfill` blocks, and is validated by that plugin's section validator:

```json
{ "name": "@hypaware/pi", "config": { "session_notice": "on" } }
```

Absent means off. The four plugins that deliver a notice
([LLP 0648 #delivery](./0648-recording-notice-at-chat-start.decision.md#delivery))
accept it: `@hypaware/claude`, `@hypaware/codex`, `@hypaware/pi`,
`@hypaware/opencode`. Installed hooks and listeners read it at session start.

`hyp client notice <on|off> [client]` writes the setting for one client or
all supported clients with a local entry. It never adds a plugin or turns
recording on. The fixed command name joins the product telemetry vocabulary
([LLP 0393](./0393-product-telemetry-is-a-separate-opt-in-channel.spec.md#contract)).

### Either layer can enable notices {#layers}

`isSessionNoticeOn` reads the raw central and local layers. Only an explicit
`"on"` in either layer enables a notice. A missing or unreadable layer
contributes nothing. An organization can require a notice, but its `"off"`
cannot silence a local opt-in.

This is a narrow exception to [LLP 0031](./0031-layered-config.decision.md).
Even when a central plugin entry wins at merge, the reader honors the
person's local notice choice. The daemon still boots the merged config.

### The Codex hook serves both preferences {#codex}

[Codex attach](./0650-codex-notice-hook-is-owned-by-command.decision.md)
installs the shared handler regardless of `session_notice`. The key controls
only the recording `systemMessage`. The folder question reaches the model
through `additionalContext` whenever classification asks for it. Changing
the notice setting leaves the hook and its approval alone.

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
- A central config carrying `session_notice` is rejected by an older client
  whose Pi or OpenCode validator refuses unknown keys. The server must not
  send the key to clients older than the release that ships this.
