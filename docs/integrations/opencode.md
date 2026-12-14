# OpenCode

**Status:** Supported. **Setup id:** `opencode`. **Backfill:** Yes.

HypAware records OpenCode CLI and the OpenCode desktop app live through a small
HypAware-owned OpenCode plugin, which sends each session's messages to the
local daemon as they change. Model traffic goes to your provider directly.

## What is recorded

Prompts, responses, tool calls, tokens, and cost as OpenCode reports them, with
each session's directory.

## Set it up

`hyp setup` offers OpenCode when it finds `~/.config/opencode/opencode.json`. To
add it later:

```sh
hyp attach opencode --dry-run
hyp attach opencode
hyp client status opencode
```

Attach installs the plugin at `~/.config/opencode/plugins/hypaware.js`, shared by
the CLI and the desktop app, and HypAware's skills in
`~/.config/opencode/skills`. Start a new OpenCode process so it loads the plugin.

## Import existing history

```sh
hyp backfill opencode --dry-run
hyp backfill opencode
```

OpenCode 1.x and 2.x are supported. Backfill selects up to 1,000 recently
updated sessions across projects, including subagents, applies the requested
time window, and exports each selected session. It uses `opencode export` on
1.x and `opencode session export` on 2.x. OpenCode 1.0 to 1.2 have no
`opencode db` command, so there backfill selects only the top-level sessions of
the project `hyp backfill` runs in, as it did before, without subagents.

OpenCode 2.x runs plugins in its shared server. On 2.x, live capture sees only
the messages since the session's last compaction. When a compaction finishes,
the daemon exports that session once (`opencode session export`) and records
the messages live capture missed, including the ones before the compaction.
This export writes the whole session and does not apply `backfill.window_days`
or `backfill.on_join: false`. It needs the `opencode` CLI on the daemon's
`PATH`. Without it (a Desktop-only install, or a CLI the background service
cannot find), the daemon log warns once with `opencode_cli_absent` and
`hyp daemon status --json` shows `compaction_export_unavailable: true`; run
`hyp backfill opencode` from your shell to record the earlier messages. On 2.x
the `entrypoint` column is `unknown`,
because the shared server does not say which frontend sent an event. On 1.x it
is `cli` or `desktop`.
