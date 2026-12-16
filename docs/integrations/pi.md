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

When a chat opens, Pi shows a notification saying whether HypAware records the
chat and whether it leaves this machine
([the wording](../PRIVACY.md#what-a-chat-tells-you-when-it-starts)), and keeps
a short label in the footer. The extension asks the running recorder; when it
does not answer, Pi warns that the status is unknown. Each time an agent run
ends (usually once per reply), the extension asks again and updates the footer,
so a `hyp session ignore` or `unignore` partway through the chat shows there.
One you type with `!` or run in another terminal shows after the agent's next
reply. If the recorder does not answer then, the footer stays as it was. An existing install keeps
its old extension until you run `hyp client attach pi` again. To turn it off,
set `session_notice` to `"off"` on `@hypaware/pi`
([configuration](../CONFIGURATION.md#turn-off-the-start-of-chat-notice)). With
it off, Pi still warns when the recorder does not answer, and still says "HypAware
is NOT recording this chat: the session is not saved." for a chat Pi does not
save.

## Import existing history

```sh
hyp backfill pi --dry-run
hyp backfill pi
```
