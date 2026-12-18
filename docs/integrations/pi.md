# Pi

**Status:** Supported. **Setup id:** `pi`. **Backfill:** Yes.

HypAware records [Pi](https://pi.dev) live through a managed Pi extension that
sends each completed entry to the local daemon, and recovers native Pi sessions
every five minutes, including recent history.

## What is recorded

Prompts, responses, tool calls, tokens, and cost as Pi reports them, with each
session's working directory.

## Set it up

`hyp setup` offers Pi when it finds `~/.pi/agent/settings.json`. To add it later:

```sh
hyp attach pi --dry-run
hyp attach pi
hyp client status pi
```

Attach installs the extension at `~/.pi/agent/extensions/hypaware.js` and
HypAware's skills in `~/.pi/agent/skills`. Start a new Pi session so it loads the
extension.

### The recording notice

Run `hyp client notice on pi` to enable a
[notification](../PRIVACY.md#what-a-chat-tells-you-when-it-starts) and
footer label for saved chats. Older installations need `hyp client attach pi`
to update the extension. Pi stays quiet if the recorder does not answer
when the chat opens.

Once the label has shown, Pi checks again after each agent run, usually
once per reply. A `hyp session ignore` or `unignore` typed with `!` or run
in another terminal shows after the next reply. If the recorder does not
answer then, the footer stays as it was. A check that finds notices turned
off clears the label, and a later check brings it back if you turn them on
again while the chat is open. A chat that opened with notices off shows no
label until it is opened again, as a new chat or by resuming it.

## Import existing history

```sh
hyp backfill pi --dry-run
hyp backfill pi
```
