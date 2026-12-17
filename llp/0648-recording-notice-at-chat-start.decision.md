# LLP 0648: When notices are on, a chat says whether it is being recorded when it starts

**Type:** Decision
**Status:** Draft
**Systems:** Plugins, Usage-Policy, Onboarding
**Author:** Phil / Claude
**Date:** 2026-12-01
**Extends:** LLP 0106
**Related:** LLP 0049 (the usage classes the notice reports), LLP 0066 (session opt-out), LLP 0106 (the session-start hook the Claude and Codex notices ride), LLP 0113 (why text sent to the model is not a notice), LLP 0403 (persistent session exclusions), LLP 0622 (an unmarked folder under the ask), LLP 0649 (the on/off key), LLP 0650 (the Codex hook)

> When enabled for a supported client (LLP 0649), HypAware
> tells them at the start of a chat whether that chat is being recorded and
> whether it leaves the machine. Core owns the verdict and the wording; each
> collector plugin owns only how it is shown. Chosen over leaving recording
> state to `hyp status`, which nobody runs before typing something sensitive.

## Context

A person can find out what HypAware does with a chat only by asking for it:
`hyp status`, `hyp session status`, or the privacy skill. Nothing tells them
at the moment it matters, which is before they type. The state is also not
obvious from the outside: a folder can be `ignore`, `local-only`, or waiting
for an answer ([LLP 0622](./0622-ask-mode-collects-nothing-from-an-unmarked-folder.decision.md)),
a session can be opted out ([LLP 0403](./0403-persistent-session-exclusions.spec.md)),
and the machine may or may not forward anywhere.

## Decision

### One verdict, one wording, in core {#verdict}

`describeRecording` in `src/core/usage-policy/recording_notice.js` turns four
facts into one sentence and a short label: the folder's usage class, whether
the folder is still unanswered under the ask, where the machine forwards, and
whether the session is opted out. Every client shows that sentence. No plugin
writes its own.

Where a collector has a loopback listener (Pi, OpenCode), the listener
answers `POST /notice`, not the in-app code. The listener is what records or
drops the session, so the notice reads the same ignore set and policy list
the capture path decides with, and the two cannot disagree. An answer also
proves the recorder is running. If the request fails or times out, the client
cannot confirm opt-in and stays quiet. Pi also skips unsaved sessions.
Where a collector has only a hook process (Claude Code, Codex), the hook
reads the same stores from disk and can state the policy but not that the
daemon is up.

If the folder's class cannot be read, nothing is shown. A guess is worse than
silence on this surface.
The same holds when the client's own recording switch is off
([LLP 0466](./0466-detach-stops-recording.decision.md#switch)), read the way backfill and
attach read it, and when a hook cannot tell whether the session is opted out.

### Each plugin delivers on its own surface {#delivery}

| Client | Surface | When it appears |
| --- | --- | --- |
| Claude Code | `SessionStart` hook `systemMessage` | when the chat opens |
| Pi | `ctx.ui.notify` and a footer label via `ctx.ui.setStatus` | when the chat opens |
| Codex | `SessionStart` hook `systemMessage` | after the first prompt, once the hook is trusted |
| OpenCode | a toast on `session.created` | after the first prompt |

Text that reaches only the model (`additionalContext`, plain hook stdout) is
not a notice: whether the person sees it would depend on the model that turn
([LLP 0113](./0113-classification-ask-menu-presentation.decision.md)).

A client with no such surface gets no notice: Cursor, Grok Build, and the
plain chat of the desktop apps. Copilot CLI has only a status line, a single
slot the person owns, and HypAware does not take it over.

The notice is shown for a chat a person opens. It is skipped on compaction,
in headless and CI runs, and for a subagent's session.

### A recording notice says how to opt out {#hint}

Every "recording" sentence ends by telling the person what to do if the chat
will hold something sensitive: say "don't record this chat", which the
shipped `hypaware-privacy` skill answers in every client, or run
`hyp session ignore`. It names no slash command, because skill syntax differs
by client and no `hypaware-ignore` skill ships.

## Alternatives rejected

- **A status line everywhere.** It is the only surface that stays correct
  mid-chat, but in Claude Code and Copilot CLI it is one slot the person may
  already use. Pi's footer accepts a keyed label beside others, so Pi gets one.
- **A hook for Pi and OpenCode too.** Their in-app code never boots HypAware,
  and a second process per session would duplicate what the listener knows.
- **Ask the model to tell the user.** Not reliable enough for a disclosure.

## Consequences

- The start notice is a snapshot. A mid-chat opt-out does not change a line
  already printed. Once shown, Pi's footer asks again each time an
  agent run ends (issue #3231). That is usually once per prompt; a retry or a
  queued follow-up is another run. An opt-out typed with `!` or run in another
  terminal starts no run, so it shows after the next reply.
- Codex and OpenCode create the session at the first prompt, so their notice
  arrives after the first message has been sent.
- Existing Pi and OpenCode installs keep their old plugin file until the next
  attach rewrites it.
- When notices are turned off, Pi's next check clears the label and the
  checks continue, so turning them back on restores it in the same chat. A
  chat that opened with notices off never showed a label, so the extension
  makes one loopback request when it opens and no more until it is opened
  again.
