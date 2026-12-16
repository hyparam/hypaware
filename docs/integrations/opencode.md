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

### The recording notice

After your first prompt, OpenCode shows a toast saying whether HypAware records
the chat and whether it leaves this machine
([the wording](../PRIVACY.md#what-a-chat-tells-you-when-it-starts)). The plugin
asks the running recorder; when it does not answer, the toast says the status
is unknown. An existing install keeps its old plugin until you run
`hyp client attach opencode` again. To turn it off, set `session_notice` to
`"off"` on `@hypaware/opencode`
([configuration](../CONFIGURATION.md#turn-off-the-start-of-chat-notice)). With
it off, the toast still says the status is unknown when the recorder does not
answer.

Run inside the chat, `hyp session ignore` opts out that chat: OpenCode 2.0.19
and later states its session ID to the commands it runs, and on 1.x HypAware's
plugin states it. On 1.x, an install that predates this needs
`hyp client attach opencode` again. OpenCode 2.0.0 to 2.0.18 state no session
ID, so there the command refuses: pass the session ID explicitly. A subagent
runs in its own session, so the command opts out that subagent's session when
a subagent runs it, not the chat
([pausing a session](../PRIVACY.md#pausing-a-single-session)).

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

## Token counts on OpenCode 2.4.4 and later

From OpenCode 2.4.4, OpenCode stores the input and cache token counts of some
turns sized to the context the model saw, not to the tokens billed. It still
computes cost from the billed tokens. HypAware records the counts as OpenCode
stores them, so on these turns `input_tokens`, `cache_read_tokens` and
`cache_write_tokens` can differ from what was billed:

- Anthropic turns on OpenCode's native Anthropic route that ran more than one
  iteration (server-side compaction or a fallback model): the earlier
  iterations' prompts are left out, so input and cache read low.
- Google Interactions turns where Google reports a separate raw prompt size
  (`raw_prompt_token`): input follows that number, up or down.

`output_tokens`, `reasoning_tokens` and `cost_usd` are unchanged. A
single-iteration Anthropic turn, the usual case, is stored exactly as billed.
OpenCode keeps nothing on the message that marks an affected turn or holds the
billed split, so HypAware cannot correct these counts.

For a strictly billed input or cache total, leave out OpenCode rows whose
`client_version` is 2.4.4 or later and whose `provider` is an Anthropic or
Google one. Both columns are on every OpenCode row. `client_version` is the
version recorded on the session, so a session started on an earlier OpenCode
and continued on 2.4.4 or later may not be caught. To see which versions and
providers you have:

```sh
hyp query sql "select client_version, provider, count(*) from ai_gateway_messages where client_name = 'opencode' group by 1, 2 order by 1, 2"
```

This comes from reading OpenCode's source at 2.4.3 and 2.4.4; it has not been
checked against a running OpenCode.
