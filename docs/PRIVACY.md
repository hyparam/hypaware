# What HypAware records, and how to control it

HypAware records AI activity on your host. This page explains what is
captured, where it goes, and how to control it. If your team is rolling
HypAware out, read this page before you enroll.

## What gets recorded

Each capture source you enable during `hyp setup` records into the local
query cache under `~/.hyp` (`HYP_HOME`):

| Source | What lands in the cache |
| --- | --- |
| `claude` | Claude Code prompts, responses, tool calls and results, system prompts, tool definitions, and working directory where available |
| `claude-desktop` | Claude Desktop conversations imported from local transcripts on macOS |
| `codex` | Codex CLI and Desktop conversations imported from their shared local session files |
| `codex-cloud` | Codex Cloud coding chats read from OpenAI's service with the ChatGPT login Codex keeps on your host (HypAware keeps no copy of it): user and assistant text, command calls and their outputs, and MCP calls and results; no reasoning content |
| `chatgpt-work` | ChatGPT Work web and mobile conversations, read the same way as `codex-cloud`; they can include everyday conversations that are not about coding. Off unless you choose it |
| `cursor` | Cursor editor and CLI conversations, including file contents and command output seen by its tools; explicitly connected Cloud VMs also record API text and supplied tool/edit observations |
| `opencode` | OpenCode CLI and Desktop conversations from its managed plugin and history exports |
| `pi` | Pi conversations from its managed extension and local session files |
| `droid` | Factory Droid local CLI transcripts, including prompts, responses, tool arguments and results, and working directory, plus each session's cumulative token counts and Factory credits read from its settings sidecar (no other settings); no per-message usage or dollar cost |
| `grok` | Grok Build local sessions, including prompts, responses, reasoning summaries, tool arguments and results, and working directory |
| `openclaw` | OpenClaw conversations from gateway traffic and local transcripts |
| `hermes` | Hermes Agent conversations read from its local state database |
| `goose` | Goose CLI and Desktop conversations read from its local session database, including tool calls and results, token usage, and working directory |
| `crush` | Crush conversations read from each project's local database, including tool calls and results and the project directory; no token usage. The `files` table, which holds copies of file contents, is never read |
| `mastracode` | Mastra Code conversations read from its local `mastra.db`, including tool calls and results and the project directory, plus each thread's cumulative token counts from its thread record; no per-turn usage or cost. Only the threads and messages tables are read; `settings.json`, `auth.json`, `mastra-vectors.db` and the observability store are never read |
| `antigravity`, `antigravity-desktop` | Antigravity CLI and Desktop conversations read from their local summary databases and transcripts, including model thinking, tool calls and results, and working directory |
| `copilot` | VS Code Copilot completed spans from its local databases, for sessions with a verified local working directory |
| `nanoclaw` | NanoClaw Claude transcripts read from an explicitly configured local installation |
| `langgraph` | LangGraph model, tool, and graph callbacks from your application, with its working directory and Git context |
| `ollama` | Ollama CLI and SDK chat and generate requests sent through the local capture route: system, user, and assistant text and the new response's token usage. Image bytes are omitted, and an exchange with thinking or tool calls is not saved |
| `raw-anthropic`, `raw-openai` | API requests and responses routed through the local gateway |
| `otel` | OpenTelemetry logs, traces, and metrics sent to the local OTLP listener |
| `github` | Structural repository activity such as issue, pull request, commit, file, review, and comment metadata; content remains on GitHub |
| `bitbucket` | Structural repository activity from Bitbucket Cloud: pull request, commit, file, approval, and comment metadata, with account ids and nicknames; titles, descriptions, comment text, and diffs remain in Bitbucket |
| `linear` | Structural issue metadata for configured teams (identifier, team, state, and Linear ids of the creator and assignee) and GitHub pull request links attached to those issues; titles, descriptions, and comments remain in Linear |

[Cursor Cloud](integrations/cursor.md#cursor-cloud-agents-beta) is separately
opted in with `hyp cursor-cloud connect` inside the VM. Its local grant binds
one agent and repository, and holds no API key. The runtime key is sent only to
Cursor's fixed API origin for conversation reads; captured rows follow the
existing recording and export policy. Disconnect revokes new capture and
preserves previously captured data.

Conversation capture includes message content, not just metadata. Depending on
what the client exposes, records can also include system prompts, tool arguments
and results, working directories, and Git metadata. The available fields differ
by client and capture method.

Rows age out according to [local retention settings](CONFIGURATION.md#set-local-retention).
Retention does not delete original client transcripts or copies already exported.

### The raw-body spool

With Claude Code attached, Claude Code writes each raw request and response
body into `~/.hyp/spool/claude-bodies`, a directory HypAware creates
owner-only (`0700`). It is a transit area, not storage: HypAware reads a file
only for the few fields its event stream leaves out (the system prompt, the
tool list, message ordering, untruncated tool arguments) and deletes the file
as soon as it has them. The same content is already in Claude Code's own
transcripts under `~/.claude/projects`.

Spool cleanup works as follows:

- A session you ignored, by `.hypignore`, by a host-local marking, or with
  `hyp session ignore`, has its bodies **deleted unread**, not skipped.
- The default cap is 512 MB, configured as `telemetry.spool_max_bytes` in
  the `@hypaware/claude` plugin's config. The listener and Claude hooks enforce
  it by deleting the oldest files first. It is periodic cleanup, not a filesystem
  quota: files can accumulate between checks, and cleanup requires one of those
  processes to run. Deleted bodies cannot supply missing capture detail.
- `hyp purge` empties it, whatever else you asked that purge to delete, and
  `hyp detach claude` empties it on the way out.

### Proxy mode and certificate cleanup

Claude Code uses OTEL capture by default. An explicitly configured proxy routes
HTTPS through the local gateway. The gateway decrypts AI provider hosts named
by the configured capture adapters; other hosts are tunneled without decryption.
Only supported provider API requests are recorded.

The proxy's local certificate authority (CA) is stored under
`~/.hyp/hypaware/tls`. It is restricted to supported provider hosts and excludes
IP addresses. Current attach operations use client-scoped trust. An installation
that previously used Claude proxy capture may still have a CA trusted in the
macOS login keychain, a `NODE_USE_SYSTEM_CA` launchd environment variable, and
`~/Library/LaunchAgents/com.hyperparam.hypaware.node-system-ca.plist`. Those
settings affect other programs using that account's trust or environment.

Inspect these artifacts with `hyp status --verbose`. `hyp detach claude --purge`
and `hyp daemon uninstall` remove the CA, its keychain trust, the launchd
variable, and the login agent. Plain `hyp detach claude` leaves the CA and
keychain trust; it clears the variable and agent only when the attach marker
still identifies a proxy attach.

## Where it goes

- **Local only**: recordings stay in the local cache, plus any local exports
  you configured.
- **HypAware Cloud** (after choosing Sync to the cloud in setup,
  `hyp remote login`, or `hyp join`): recorded rows are synced to
  HypAware Cloud, including conversation content. The controls below
  decide which rows that covers. Signing in or joining also sends this
  machine's random ID and its computer name (the hostname outside macOS),
  which the organization's server shows as the host's name.
- **Read by HypAware Cloud directly**: if an organization admin connects the
  Hyperparam GitHub App, HypAware Cloud reads the organization's GitHub
  activity itself, about once an hour, for every repository the GitHub owner
  granted the app, private repositories included, or for a subset the admin
  picks. It keeps the same fields as the `github` row above. No host sends
  these rows, so the host controls on this page do not apply to them.
  Disconnecting or removing the app in GitHub stops capture; rows already
  captured stay until deleted.

> **Note:** Local recording does not mean HypAware makes no network requests. Supervised
> global installations check npm for [automatic updates](CLI.md#update-hypaware)
> by default; those checks do not send recordings. The [GitHub](integrations/github.md),
> [Bitbucket](integrations/bitbucket.md), and [Linear](integrations/linear.md)
> plugins, once signed in or given a token, call the GitHub, Bitbucket, and
> Linear APIs with your own credentials to collect their data; they send no
> recordings. Separately configured remote destinations and diagnostic
> exporters can also send data.

HypAware Cloud operators can read synced data across every org, and each
such read is recorded in that org's audit trail. For support, they can also
view a member's dashboard as that member sees it, read-only and for at most
an hour at a time. Each such session is recorded in that org's audit trail
under the operator's name, with the reason they gave.

In HypAware Cloud, each synced row belongs to the owner of the collector that
uploaded it. Every member of your organization can see every collector with
its owner's email and host name, including revoked collectors and those of
people who were removed from the organization. See
[collectors and who owns them](TEAM_SETUP.md#collectors-and-who-owns-them).

### Who in your organization can read synced sessions

An organization admin picks a sharing setting on the dashboard's
Configuration page:

- **Share all** (the default): every member reads every synced session.
- **Share org-owned**: members read sessions from repositories owned by a
  GitHub account the organization has linked, plus their own. Sessions in
  other repositories or outside any repository stay with the person who
  uploaded them. Until the organization links a GitHub account, nothing
  counts as org-owned.
- **Share none**: members read only their own sessions.

Admins and operators read every session under every setting. Narrowing the
setting only changes who can read: every row is still synced and kept.
HypAware checks each row's git remote on its own, so if a session moved from
an org repository into a personal one, other members see only the part in
the org repository. The narrower settings also limit Claude Code telemetry
events to their uploader. The organization's graph stays visible to every
member under every setting, and it shows details from every session, such as
repository names, branch names, file paths, and session IDs. OpenTelemetry
data, usage totals, and GitHub, Linear, and Bitbucket activity also stay
visible to every member. The setting does not change who can read published
reports and recommendations.

Enrollment also enables [product telemetry](#product-telemetry) for the
organization unless you saved a preference. It is separate from session recordings.

## The three usage classes

Every directory subtree resolves to one class. Starting at the session's
working directory, HypAware uses the nearest ancestor `.hypignore` file and
the most-specific matching host-local marking. It then takes the most
restrictive result across those sources: `ignore`, then `local-only`, then
`sync`. This is not a merge of every ancestor file.

| Class        | Recorded locally | Synced to HypAware Cloud    |
|--------------|------------------|------------------------------|
| `sync`       | yes              | yes (the default)            |
| `local-only` | yes              | never                        |
| `ignore`     | never            | never                        |

`local-only` rows stay fully queryable on your own host; they are
withheld at the export seam, so no sink or remote query can see them.

**A deleted folder keeps its class.** When a folder with a `.hypignore` is
gone, HypAware goes on using the class that file gave it, for the folder and
everything in it. Chats from a deleted `local-only` folder still do not sync.
For this, HypAware must have met the file while it was there: during a chat or
an import, or when you ran `hyp privacy ignore` or `hyp privacy show`.

- `hyp privacy show <path>` then says `source: remembered` and prints the
  command that opens the folder again.
- To be sure, run `hyp privacy show <path>` before you delete the folder. For a
  folder that is already gone, `hyp privacy set <path> local-only`, or
  `ignore`, marks the path.
- If you make the folder again without a marker, it counts as unmarked, and so
  do the older chats from that path. A marking by `hyp privacy set` still
  counts.
- While the folder is there, a `.hypignore` protects only as long as the file
  is in it, on every branch and in every clone. `hyp privacy set <path>
  local-only`, or `ignore`, marks the path itself, whichever branch is checked
  out. A clone in another place needs its own marking.
- The paths are kept in a file on this host and are not sent.

**A Claude Code or a Codex chat can change its folder.** HypAware's import of the
client's own files goes by the folder of each message. For Codex that is the
folder of its turn, or a stricter one that a command names.

- Messages from an `ignore` folder are left out. Messages from a `local-only`
  folder are kept on this host.
- In a chat with either, text from elsewhere goes by the strictest folder of the
  whole chat, also when it came before the visit: a subagent's answer, a summary,
  the result of a connected tool, a copy of another chat. Where Codex works
  through scripts that call tools, their results count too. That is most of its
  tool results.
- What Codex writes after a command in such a folder goes by that folder until its
  turn ends.
- The chat's name is not stored when the chat went into an `ignore` folder. It
  stays on this host when it went into a `local-only` one.
- A message that is stored already is not taken back by a later visit.
- While HypAware cannot read a file that could name such a folder, it holds back
  the text from elsewhere and the name. Once the file can be read, they come when
  the client next writes to the chat file they belong to, or with `hyp backfill`.
  A subagent has a chat file of its own.

## Marking directories

There are two authoring surfaces for the same classes:

- **A committable `.hypignore` dotfile** marks a subtree `ignore` and
  travels with the repo, so it covers every clone:

  ```sh
  hyp privacy ignore              # write a .hypignore at the repo root (or cwd)
  hyp privacy ignore <path>       # ignore a specific subtree
  hyp privacy unignore            # remove it, re-enabling recording
  ```

  An empty or comment-only `.hypignore` also means `ignore`.

- **A host-local store** (`hyp privacy`) records the class privately on
  this host, never as a file in the repo. Use it when the marking itself
  is sensitive (a dotfile in a hidden directory is a breadcrumb pointing at
  exactly the thing you are hiding), or when the path is not a repo:

  ```sh
  hyp privacy set <path> ignore        # never recorded, no dotfile
  hyp privacy set <path> local-only    # recorded, never synced
  hyp privacy set <path> sync          # explicitly synced (not asked again)
  hyp privacy show [path]              # which class governs, and why
  hyp privacy list                     # every host-local entry
  hyp privacy unset <path> [class]     # back to the implicit default
  ```

On a host connected to HypAware Cloud, folders you have not marked sync
without asking. You can instead make new folders wait for your answer:

```sh
hyp privacy folders ask    # collect nothing from a new folder until you answer
hyp privacy folders sync   # back to syncing without asking (the default)
hyp privacy folders        # report which is in force
```

With `ask` on, nothing is collected from a folder you have not marked, in
any client, until you mark it. Claude Code asks you the first time you open
a session there. The Codex CLI asks after its first prompt once you have
reviewed [the hook](integrations/codex.md#the-recording-notice) in Codex,
even with recording notices off.
Other clients do not ask, so answer for a folder yourself:

```sh
hyp privacy set <path> sync          # or local-only, or ignore
```

Answering `sync` or `local-only` also imports that folder's saved history in the
background, so sessions from before your answer are not lost. Sources that keep
no history on disk cannot be caught up. Until you answer, a Claude Code or Codex
chat that went into such a folder is imported like one with an `ignore` folder. For
Codex that includes a folder where only a command worked. Codex does not ask about
such a folder, so answer for it yourself with `hyp privacy set <path> sync`, or
`local-only`.

A chat that records no folder is not recorded at all while `ask` is on. That
covers raw API traffic through the proxy, Ollama, and any session whose folder
HypAware could not work out. There is no question for these and no per-folder
answer to give: to record them again, run `hyp privacy folders sync`. If your
`ask` setting dates from an older version, where it was only a question, the
daemon marks the folders you already record as `sync` the first time it starts
on this version, so they keep being collected.

Turning `ask` on keeps the folders this host already records: each is
marked `sync` at that moment, and `hyp privacy list` shows them. Your home
directory is never marked this way, so folders you create later still wait
for an answer.

In either setting, folders you already
marked keep their class, `.hypignore` files are unaffected, and nothing
already local-only or ignored starts syncing. The setting is host-local
and reversible, `hyp setup` asks for it in its own step (unattended:
`hyp setup --new-folders ask|sync`), and `hyp status` names it on an enrolled
host.

Three caveats apply to both surfaces:

> **Caution:** **Prospective only.** A marking gates future recording and syncing.
> Rows captured before it existed stay in the cache; deleting them is the
> separate, explicit `hyp purge` step below.

**Class resolution needs a working directory.** The client sources
(Claude Code, Claude Desktop, Codex, Cursor, OpenCode, Pi, Droid, OpenClaw,
Goose, Crush, Mastra Code, Copilot, LangGraph) supply one. NanoClaw uses the host `groups/<folder>`
workspace. Antigravity takes it from the conversation's workspace; a
conversation with no workspace has no scope to match and is recorded
unconditionally. Hermes supplies the real one for an interactive session it
recorded a cwd for, and scopes a messaging-channel session (Telegram, Discord, Slack,
WhatsApp, Signal, email) under a derived `~/.hermes/channels/<source>` path
instead; an interactive Hermes session with no recorded cwd has no scope to
match and is recorded unconditionally. The `raw-anthropic` / `raw-openai`
proxy, OTEL, and Ollama sources never supply one, so directory markings are a no-op
for them. Codex Cloud and ChatGPT Work chats carry a path on OpenAI's machine,
not yours, so local markings and `.hypignore` never classify them either;
`hyp session ignore` and export settings still apply.

> **Caution:** **A session is classed by its own directory, not by what it reads.**
> Local SQL, search and the activity graph normally hide local-only rows from a
> caller that can sync. A graph node or edge is judged by the folders it was
> built from: it is hidden if any of them is `local-only` or ignored, and a
> graph row with no record of its folders stays hidden too. If you explicitly
> include them with `--include-local-only` or copy
> private content into another session, that session follows its own directory's
> class. The same goes for files: when a chat in a `sync` folder reads a file from
> an `ignore` or `local-only` folder, by its path or with a shell command, what it
> read is recorded and synced with that chat. A Codex command that names such a folder
> as its own goes by that folder, and so does what Codex writes after it in the same
> turn. A report-generating conversation in a
> `sync` folder can therefore sync the private excerpts it quotes.
> `hyp report generate` uses the directory you type it in and does not change its
> class. Choose that directory deliberately, or run `hyp session ignore` inside the
> supported session it starts.
> The Claude and Codex imports are stricter for text that the client brings into a
> chat from elsewhere, such as a subagent's answer or a summary: it goes by the
> strictest folder of the chat. What the assistant itself writes goes by the folder
> it writes in, also when it repeats something from another one.

## Control a whole client's sharing

Keep a locally configured client's recordings on this host:

```sh
hyp privacy client codex local-only
hyp privacy client codex sync
```

Unattended setup takes the same choice as `--local-only-client codex` or
`--sync-client codex`, each repeatable; omitted, the current choice stays.
Organization-managed clients cannot be changed with this local control. Use
[directory markings](#marking-directories) for project-level exclusions.
Returning a client to `sync` affects future exports; previously withheld history
requires a separate, confirmed `hyp sync --history codex`. Completing team setup
can clear client-level local-only choices; review the [setup prompts](TEAM_SETUP.md#follow-the-prompts).

## What a chat tells you when it starts

Recording notices are off by default. Run `hyp client notice on` to enable
them or `hyp client notice off` to disable them. Your organization can
[require notices](CONFIGURATION.md#start-of-chat-recording-notices).

When enabled, Claude Code, the Codex CLI, Pi and OpenCode show one line
saying whether HypAware records it and whether it leaves this machine. The line
is one of:

- "HypAware is recording this chat and syncs it to <destination>. If this chat will contain sensitive information, say "don't record this chat" or run `hyp session ignore`."
- "HypAware is recording this chat on this machine only. If this chat will contain sensitive information, say "don't record this chat" or run `hyp session ignore`."
- "HypAware is recording this chat on this machine only: this folder is marked local-only. If this chat will contain sensitive information, say "don't record this chat" or run `hyp session ignore`."
- "HypAware is NOT recording this chat: this folder is marked ignore."
- "HypAware is NOT recording this chat: this folder has not been marked yet."
- "HypAware is NOT recording this chat: this session is opted out (`hyp session unignore` turns it back on)."

| Client | Where it shows | When |
| --- | --- | --- |
| Claude Code | a hook message | when a chat opens, resumes or is cleared; not after compaction, and not in CI |
| Codex CLI | a hook message | after your first prompt, once you have reviewed the hook |
| Pi | a notification, and a footer label | when the chat opens; once the label has shown, Pi checks it again after each reply |
| OpenCode | a toast | after your first prompt |

In Codex and OpenCode the first message has already been sent when the line
appears. In Claude Code and Codex the line states the policy in force; it does
not check that the daemon is running. Pi and OpenCode ask the running recorder,
and stay quiet if it does not answer. Pi also stays quiet for unsaved chats.
Silence does not tell you whether a chat is being recorded.

No line is shown when the folder's class cannot be read (unless the session
is opted out), when the client's recording is switched off (for example after
`hyp client detach`, or by your organization), or when a hook cannot tell
whether the session is opted out.

## Pausing a single session

Run `hyp session ignore` from a shell inside the chat to resolve its ID
automatically. Claude Code, Codex, Pi and OpenCode tell HypAware which session
a command runs in (OpenCode 1.x through HypAware's plugin; OpenCode 2.0.0 to
2.0.18 do not). An OpenCode subagent runs in its own session, so a
`hyp session ignore` it runs opts out that subagent's session, not the chat.
Typed in a separate
terminal, it resolves a Codex chat only when
exactly one recent Codex session was started in that folder, and refuses for
Claude Code, Pi and OpenCode chats. If it cannot establish the ID, the command
refuses to guess. For another supported recorder, pass an explicitly verified
session ID as shown in the
[session reference](CLI_REFERENCE.md#control-the-current-session).

The command sends the exclusion to local recorder control routes for the
gateway, Claude telemetry, OpenCode, Pi, Droid, Grok Build, and Cursor when they
are running. Goose, Crush, and Mastra Code have no control route; they read the
saved exclusion on their next poll. A Crush session is ignored by its HypAware
session ID, `crush-` followed by the Crush session ID, and a Mastra Code thread
by `mastracode-` followed by its thread ID. On an install that records only
Goose, Crush, or Mastra Code the command saves nothing, so mark the session's
working directory with `hyp privacy ignore <dir>` instead. The Claude listener
deletes ignored sessions' spooled bodies unread. Use `hyp session unignore` to
resume and `hyp session status` to check the result.

Gateway, Claude, OpenCode, Pi, Droid, Grok Build, Goose, Crush, and Mastra Code
exclusions are saved under `<HYP_HOME>/hypaware/session-ignores/` and survive
restarts. **Cursor exclusions are currently in memory only and must be
reapplied after a recorder restart.** OpenClaw and Hermes do not support this
session control; use directory markings or disable their capture integrations.

Claude (including Desktop transcripts), Codex, OpenCode, Pi, Droid, Grok Build,
Goose, Crush, and Mastra Code backfill honor saved exclusions, including manual
imports in a separate process. Saving must succeed before a persistent recorder
reports success. If its exclusion store is unreadable or corrupt, capture and
transcript imports pause while AI requests still forward. Commands and source
status report the error. Repair the saved state and restart HypAware before
relying on capture again.

A resumed session keeps its ID. A fork creates a new ID and needs its own
exclusion, with two exceptions. On Grok Build, a fork or subagent inherits its
parent's. On Claude (`claude --fork-session`, `/branch`), `hyp session ignore`
records the first lines the session wrote itself (their IDs, not their text).
A later session that carries one of those lines is a copy of it: where the
managed Claude hook runs, the copy is ignored before its first exchange, and
the transcript backfill does not import it whether or not the hook ran (LLP
0637). Without the hook, the live gateway still records such a copy. If the
hook recognizes a copy but cannot save its ignore, the copy is recorded, and
the hook's warning goes only to its error output, which Claude Code does not
show: run `hyp session status` in a fork to check that it is ignored.
Ignoring a fork normally leaves the session it was forked from, and that
session's other forks, recorded. There are two rare exceptions: the fork was
made within 2 seconds of the last line it copied (a script can do this), or the
computer's clock was set ahead when those lines were written. Then ignoring the
fork also stops recording the session it was forked from, and nothing in
Claude Code says so. `hyp session status` in that session shows it as ignored,
and `hyp session unignore` there names the fork it was matched to; recording it
again means releasing that fork too. A fork made before the session was ignored
is ignored at its next prompt if it carries lines the session wrote; what it
recorded before that stays. To unignore a fork while the session it was copied
from stays ignored, `hyp session unignore` refuses and names that session,
because the fork would be ignored again at its next prompt.
For attached Claude Desktop Code sessions, the managed SessionStart hook
supplies the ID to later Bash commands. Hosts without hooks or `CLAUDE_ENV_FILE`
require an explicitly verified ID; a matching directory or recent transcript is
insufficient.

Ignoring does not delete earlier records, original client transcripts, or
exported copies. Unignoring makes the entire transcript eligible for import,
including turns written while ignored. Use `hyp purge --session <id>`
to delete previously captured rows.

## Deleting what was already recorded

`hyp purge` permanently deletes rows from this host's local cache:

```sh
hyp purge <path>          # rows whose cwd is at or under the path
hyp purge --session <id>  # one session's rows, here and on your servers
hyp purge --ignored       # every row of a folder that is marked ignore now
hyp purge --all           # everything, wholesale
```

It prompts on a TTY; pass `--yes` for non-interactive use.

> **Caution:** A session purge is the only form that reaches beyond this host. It also
> deletes that session's rows from every configured or signed-in remote and
> every enrolled server, and keeps the session from being recorded again. The
> confirmation prompt names the servers it will contact:

```sh
hyp purge --session <id> --remote <target>  # this host and one server
hyp purge --session <id> --local-only       # this host only
```

Deleting on a server uses your login, and needs you to be the session's owner
or an organization admin. If a server cannot be reached or refuses, the
command exits nonzero; run it again to finish. Copies quoted into a published
report are not removed, and the underlying files are reclaimed by later
maintenance, not at the moment of the purge.

The path, `--ignored`, and `--all` forms are local only: they never contact a
sink or a server, and never delete copies already exported or synced.

Every form of it also empties the raw-body spool described above, including
the targeted ones: a spooled body has not been read yet, so nothing about it
says which directory or session it belongs to, and leaving it would let the
next batch write back rows you just deleted.

## Local file permissions

HypAware creates its local storage readable only by your user: directories
0700 and recorded content (the cache spool, cached data, local exports, the
daemon log) 0600, whatever your umask. On an existing install, each start tightens
`HYP_HOME`, its `hypaware` directory, and a cache root kept elsewhere to 0700,
which keeps other users out of the older files below them without rewriting
any of them.

It only tightens a directory it can tell is its own. A custom `HYP_HOME` or
cache location that holds other files, or that another user owns, is left as
it is, and HypAware logs a `storage.root_not_secured` warning and keeps
running; files written there before this release keep their old modes. Parent directories are never changed.

On Windows, where POSIX modes do not apply, each start sets the same roots
to an access list naming only your account, SYSTEM, and Administrators, and
everything HypAware creates under them inherits it. Permissions a root picked
up from its parent folder are removed, but a permission someone granted by
hand on the root itself is kept, so a folder shared on purpose stays shared:
HypAware sets the grants for those three accounts and leaves other explicit
grants alone. The same care applies:
a shared or foreign directory is left as found with the warning above.
Files that already existed under a custom location outside your user
profile keep their old access until they are rewritten; the default
location under your profile was already covered by the profile's own
access rules.

## Redaction when content is recorded

The built-in rules below also run before a row is written to the local cache,
so recognized credentials and sensitive file-tool contents are masked in the
cache itself and in every local query, not only in exports. This is on by
default and has no switch to turn it off. It covers every capture source that
writes the cache, live capture and transcript backfill alike, including Claude
Code telemetry events and OpenTelemetry logs, traces and metrics. It runs again
on content a capture adds while settling a row, including when compaction
settles a row again.

> **Caution:** A credential masked when it is recorded cannot be recovered from
> HypAware. If the heuristic below masks something that was not a secret, only
> the client's own transcript still holds it. This is why the heuristic's
> thresholds stay conservative.

A row too large for the redaction budget is recorded, not refused, and from
HypAware 1.59.0 export handles it the same way; see
[automatic export redaction](#automatic-export-redaction) for what that means.

Some differences from export redaction:

- [Custom patterns](CONFIGURATION.md#redact-exported-content) apply to exports
  only. The local cache masks the built-ins alone.
- A file read is masked when its call names a sensitive file, including a call
  recorded in an earlier batch. A read whose call HypAware never saw is kept
  locally; exports still mask it.
- Rows recorded before this change keep their content, and so do rows still
  waiting to be written when you upgrade. To remove them, use
  `hyp purge`.
- The raw-body spool and the LangGraph outbox are written by other programs,
  so their files are not masked. HypAware masks what it records from them.

## Automatic export redaction

Cloud forwarding and file exports mask recognizable credentials and known
sensitive file-tool contents, whether or not the content was masked when it
was recorded. Existing directory and session withholding applies first.
Configure [additional regex patterns](CONFIGURATION.md#redact-exported-content)
for your organization's secret formats.

Built-ins recognize common AI and GitHub keys, AWS access-key IDs, secret
access keys and session tokens, Slack tokens,
Google API keys (`AIza...`), Stripe live secret keys (`sk_live_...`), JWTs with
or without a `Bearer` prefix, bearer tokens, HTTP Basic credentials (`Basic`
followed by 16 or more base64 characters; the scheme name must be capitalized),
credential-bearing database URLs, private keys, named credential fields, and
password/API-key assignments, including JSON keys written in quotes or escaped
quotes (`"password": "..."`). The quoted-key and HTTP Basic rules need
HypAware 1.59.0 or later. They also run when content is recorded, where they
can mask text that only looks like a credential, such as
`"apiKey": process.env.API_KEY` or "Visual Basic ApplicationsForOffice", and
what they mask there cannot be restored. They also mask file-tool
payloads for `.env` variants, private-key files, common credential stores and
shell configuration/history. Template files such as `.env.example` do not
trigger full-file masking, though credential patterns still apply.

AWS secret access keys and session tokens are recognized by the name AWS writes
them under: `aws_secret_access_key` and `aws_session_token` in the credentials
file and the environment, also behind a prefix such as `TF_VAR_`;
`SecretAccessKey` and `SessionToken` in JSON such as `aws sts` output and the
AWS CLI's credential cache; a quoted `sessionToken` value, as SDKs print
credentials; and `X-Amz-Security-Token` in a presigned URL or a request header.
A secret that follows an access-key ID on the same line, as
`aws iam create-access-key --output text` prints it, is masked too: the rule
masks every 40-character run that starts within 120 characters after the ID, so
a commit SHA between the ID and the secret is masked along with it. A session
token is also recognized with no field name next to it: a run of 300 or more
base64 characters that starts with one of the four known prefixes STS session
tokens begin with, wherever it appears, such as on a line of its own, in an
error message, under a generic name in Terraform or CloudFormation output, or
as an unquoted `SessionToken` value in YAML. The AWS CLI's credential cache
(`.aws/cli/cache`) also counts as a credential store for file-tool masking; the
AWS SSO token cache does not. A secret access key with no field name and no
access-key ID near it, such as one printed on a line of its own or under a
generic name in Terraform or CloudFormation output, is not recognized by these
rules. A secret or session token broken across lines is usually missed, and so
is a session token shorter than 300 characters or one that starts with a prefix
the rule does not know. The random-token heuristic below catches nearly every
such secret access key with no `/` or `+` (about 3 in 10 keys have neither).
These AWS rules need HypAware 1.59.0 or later. Two of them need HypAware
1.60.0 or later: masking every 40-character run after
an access-key ID (1.59.0 masks only the first), and recognizing a session token
by its prefix with no field name next to it.

A heuristic also masks unknown random tokens: a standalone run of 32 to 128
letters, digits, `-` and `_` that mixes uppercase, lowercase and digits and is
as varied as a randomly generated key. It leaves commit SHAs, UUIDs and other
hex alone, along with ordinary code identifiers, paths and URLs, provider IDs
such as `chatcmpl-...` or `toolu_...`, standard base64 that is padded with
`=`, touches a `+` or `/`, or sits inside a PEM block, and digests or keys labelled
`h1:`, `SHA256:`, `sha-256=` or `ssh-ed25519`. It has limits both ways.
Random-looking public values can be masked: long identifiers packed with
acronyms and digits, document or video IDs, base58 addresses, nonces, and
lines of wrapped base64 outside a PEM block. It misses secrets shorter than 32
or longer than 128 characters, hex-only or single-case secrets, secrets
embedded in a path or URL, most secrets in standard base64 (they usually
contain `+` or `/`), and about 3% of random 32-character tokens. It is on by
default, like the other built-ins, with no switch to turn it off.

File masking uses recorded tool arguments and call/result links. A named file
read whose path cannot be established within the current export scan has its
output masked conservatively. This can remove ordinary read output, especially
when its call was exported on an earlier tick. Arbitrary shell commands are
not parsed to infer which files they read.

Masking also scans nested attributes and raw-frame string values. It preserves
top-level row identities, directory attribution, timestamps, and numeric usage.
Object keys and binary values are not scanned; encoded data and image content
are not decoded. Uncommon secret formats may remain unless a custom pattern covers them. Automatic
masking does not replace directory exclusions or privacy review.

Each row is scanned within a budget: depth 64, 100000 visited values and
16 MiB of UTF-16 string bytes. From HypAware 1.59.0, a row past the budget is
exported with reduced masking instead of failing the export:

- Each column is scanned again on its own budget. A column still past it is
  scanned as plain text with the built-in text patterns and any custom
  patterns. A column named for a credential (such as `password`) is masked
  whole. So is a column that holds the content of a file the row names as
  sensitive (its text and raw frame); its arguments keep only the file path.
- Inside such a column, file paths are not recognized, and only password,
  passwd, API key, access token, client secret and secret key are recognized as
  keys, in their `key: value` text form, so a value under another name such as
  `authorization` or `token` is kept unless another rule matches it.
  Token-shaped secrets, quoted and escaped-quoted keys, and HTTP Basic and
  Bearer credentials are still masked. A passphrase after its first word, a value shorter than four
  characters, JSON escaped twice, a lower-case `basic` credential and an object
  nested under a credential key are not.
- A nested value too large to scan is left out and arrives as null.
- Export logs `cache.export_redaction_over_budget` with the dataset and the
  number of such rows.

Custom patterns run in an isolated worker with one row at a time and a
one-second matching deadline. A row past the budget runs in a separate worker
sized to it, with one second per 16 MiB of its text. A timeout or worker
failure still fails that export; it never sends unmasked content instead.
Before HypAware 1.59.0, a row past the budget failed the export.
Adding a rule affects subsequent exports; it does not recall earlier copies.

## Review before the first Cloud sync

Before sharing recordings, review captured directories with the
`hypaware-privacy` skill in Claude Code or Codex. It checks this host's local
cache, samples recordings, and proposes directory markings and deletions for
your confirmation. A review cannot guarantee it will find every secret.
Redaction covers recognized patterns; other local content stays as recorded.
You can run the review at any time, even without Cloud enrollment.

<!-- agent: Run the hypaware-privacy skill: review what this host has recorded, sample it, and propose which folders to mark local-only or ignore before anything syncs. Do not delete anything without asking me. -->
```sh
hyp privacy show
hyp privacy list
```

For the enrollment hold, deadline, and unattended behavior, see
[the first-sync review](TEAM_SETUP.md#review-before-the-first-upload).

For disconnecting a host while retaining its local recordings, see
[Cloud and teams](TEAM_SETUP.md#disconnect-a-host).

## The daemon's own telemetry

HypAware's operational diagnostics are separate from product telemetry:

- With `HYP_DEV_TELEMETRY=1`, logs, spans, and metrics are written locally under
  `~/.hyp/hypaware/dev-telemetry/`.
- Without that setting, an inherited `OTEL_EXPORTER_OTLP_ENDPOINT` sends those
  diagnostics to the configured endpoint.
- With neither setting, those diagnostic providers do not record or export
  data, apart from the CLI log described next.

Every `hyp` command except the daemon and the client hooks also writes its own
diagnostics to a local file, `~/.hyp/hypaware/logs/cli.log`, whatever these
settings are. Each line is one JSON object: an event or span name, a span's
duration and status, the command name (never its other arguments), the process
ID, and the attributes the command emitted, such as file names, sizes, and
session IDs during a history import. It is designed never to hold credentials,
prompt content, or the text of a SQL query, and spans under 100 ms that did not
fail are left out. An error's message and stack are kept so a failure can be
diagnosed, with credentials masked first and the text cut to 1,000 characters.
The masking covers the token shapes HypAware knows, a key cut short behind a
known prefix such as `sk-ant-`, a URL password, and the value of a field or
variable whose name says it is a credential. The piece of its input that a
JSON parse error quotes, which can be part of a conversation or a key, is
removed. Another error that quotes a few characters of what it failed on can
still leave a fragment of a secret with none of those shapes. A failed query's message, which quotes the
query, is written as `[dropped: <class>]`, where `<class>` is the error's type.
There are two exceptions, each kept after HypAware masks
credentials in it and cuts it to 500 characters: the excerpt of npm's output
that a failed global install logs, and the excerpt of the output of a failed
call to the service manager that runs the daemon (launchctl, systemctl or
schtasks). The file is created 0600 in a 0700 directory, and HypAware never
sends it anywhere; it leaves your machine only if you send it yourself. When a command
starts and the file is past 10 MB, it is renamed to `cli.log.1`, replacing the
previous one. Each command writes at most 10 MB, so the two stay near 20 MB
unless several long-running commands, such as `hyp mcp serve`, write at once.

These diagnostics use component, operation, and status attributes. They are
designed to exclude credentials and raw prompt content. Service output logs are
separate; see [data paths](CONFIGURATION.md#know-where-data-lives).

## Product telemetry

Product telemetry reports how HypAware itself is running. It is enabled for an
enrolled organization unless you saved an `off` or `local` preference. An
already-enrolled host starts reporting on its next CLI run or daemon start
after an upgrade, without a new prompt. Standalone installations default to off.
Check the effective state and destination:

<!-- agent: Use HypAware to tell me whether product telemetry is on, where it goes, and show me the next batch it would send. -->
```sh
hyp telemetry status
```

Organization telemetry goes to the HypAware server this host is enrolled
with, using its existing enrollment. The CLI does not send telemetry anywhere
else. The server also copies the HypAware version, OS family, and configured
client names to PostHog for product analytics, where they are kept until
Hyperparam deletes them.

### Control and preview

```sh
hyp telemetry off
hyp telemetry enable local
hyp telemetry preview
hyp telemetry enable organization
```

`off` saves your preference, including across re-enrollment, and removes queued
batches. It cannot recall batches the server already accepted. If saving fails,
the command exits nonzero and reports that telemetry remains enabled.

`local` keeps a preview queue without sending it. `organization` enables sending
and requires exactly one eligible enrolled central sink with an HTTPS
destination. Changing the mode clears older pending batches. `preview` prints
the exact next batch, or `null` if none is queued.

Restart a running daemon after enabling collection. It notices disabling and
enrollment changes within 30 seconds. `hyp status` also reports telemetry state.

### What is collected

| Data | Examples |
| --- | --- |
| Command outcomes | A command name from a fixed list, success or failure, duration, and selected setup steps; custom commands appear as `other` |
| Installation and process details | HypAware version, OS, architecture, Node major version, configured integrations, and generated installation/process identifiers |
| Daemon health | Lifecycle events, memory and CPU summaries, and counts of rows captured, written, and exported |
| Setup milestones | That this installation captured its first row, and that it ran its first successful query. Each is sent once; changing the telemetry mode or re-enrolling can send it again |
| Query usage | For a `hyp query` command or an MCP query tool: up to four dataset names from a fixed list (others appear as `other`), whether the query ran locally or on a remote, the row count as a range (`0`, `1-10`, `11-100`, `101-1000`, or more than 1000), and whether it came from a terminal, an MCP client, or an agent's shell |
| MCP tool calls | A tool name from a fixed list (others appear as `other`), success or failure, an error code from a fixed list, and duration |

Query usage and MCP tool calls are sent only to a server that reports it
accepts them; an older server receives the other rows without them. An
agent's shell is recognized by the presence of environment variables that
known agents set; their values are not read or sent.

The daemon health counts and gauges carry only a stage (capture, write or
export): totals of rows, bytes and failures, the bytes captured but not yet
written and how long the oldest has waited, and the time since each stage last
succeeded. Sessions from `local-only` folders and clients are recorded on this
host, so they are in the capture and write figures; they are never exported,
so they are not in the export figures. Ignored sessions are never recorded and
are not counted.

Conversations, prompts, responses, argument values, SQL, file paths, credentials,
and free-text error messages are excluded. Coverage is partial: a killed process
may never report a completion, and missing measurements do not mean zero activity.

### Storage and delivery

The queue holds at most 160 batches of 32 KiB each, up to 5 MiB. It lives under
`~/.hyp/hypaware/product-telemetry/`. New records are dropped when it is full.
Batches expire after seven days when a collector or sender runs; an inactive
installation cannot clean up on a timer. A sudden power loss may lose queued data.

The daemon attempts one batch every 30 seconds. Without a daemon, a CLI command
may send an earlier batch while it runs. Command exit does not wait for delivery,
so a final batch may remain queued until HypAware runs again.

Network failures retry with backoff. A 401 first triggers a credential refresh;
continued 401 or a 403 pauses delivery for an hour. A server without compatible
telemetry support also pauses delivery. Permanent payload rejections
(400, 409, 413, 415, or 422) discard the rejected batch. The receiving server must
have product reporting enabled.
