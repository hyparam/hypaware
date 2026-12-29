# LLP 0654: The Claude import judges each line by its own folder

**Type:** Decision
**Status:** Draft
**Systems:** Sources, Plugins, Usage-Policy
**Author:** HypForge
**Date:** 2026-12-27
**Extends:** LLP 0050 (§Backfill filters ignored sessions; for Claude transcripts the unit is the line)
**Related:** LLP 0032, LLP 0049, LLP 0556, LLP 0624, LLP 0642

> A Claude chat can change its folder, and Claude Code names a folder on each
> line of the transcript. The import applies the usage policy to each line by
> that folder: ignored lines are left out, local-only lines are stored and not
> sent, open lines are stored under their own folder.

## The rule {#rule}

- **A line goes by the folder it names.** That covers what the person typed, and
  what the assistant wrote and called.
- **A result goes by its call too** ([below](#results)).
- **Text that Claude Code brings in from elsewhere goes by the strictest folder of
  the chat** ([below](#carried)).

The folders are decided on the whole session, before the import window cuts it. An
import never changes a stored row, so what is kept of a chat also depends on when
the import ran.

Before this, the import used one folder for a chat: the newest one the hook recorded,
or without a record the first one in the import window. When that was an ignored or a
local-only folder, the whole chat was left out, or stayed on the machine. Now its lines
judged open are stored and sent.

A folder-limited import (LLP 0624 #scoped) takes a session when a line that is still
to be imported is in that folder, and then takes it whole, each line by its own folder.

## Results {#results}

A command can change the folder. In our own transcripts about 10,900 calls did, and in
2,548 of them the line of the result still named the old folder. The next message of
the assistant has the new one. So a result goes by the strictest of three folders: its
call's, its own and that of the reply. Without a reply it waits for the next import.

## Text from elsewhere {#carried}

A summary, the notice of a background task, the answer of a subagent and the output of
a background task can repeat what was said anywhere in the chat, and nothing on the
line says where. So these go by the strictest folder the session names, also when they
came before the visit. So does the result of a call whose `file_path` or `command` names
a file whose path looks like one where Claude Code saved such an output, or a result too
long for the chat, by its folder and name. An ordinary file with such a path is treated
the same.

The same holds for every other user line without Claude Code's mark that the person
sent it (LLP 0642 #claude), and for the name of the chat: the message that carries it
goes by the strictest folder too. In an ignored folder they are left out, in a
local-only one they stay on the machine. A name that was stored before the visit stays.

A chat that names no such folder loses nothing but a last result
([limits](#limits)).

## The repository {#repository}

The repository columns belong to the session. A line has them when its folder is at or
below the root path of that repository, and else they are empty. This compares paths
only, so a clone inside the repository gets the columns of the outer one.

## Limits {#limits}

- A call that reads any other file goes by the folder it was made in, whatever the file
  holds. So does one that reaches a saved output by another name.
- What the assistant writes after a visit goes by its own line, also when it repeats
  something from the visit.
- Each transcript is judged by the folders it names itself. A subagent has its own, so
  a folder that only the subagent went into does not count for the chat, and the
  chat's do not count for it. That goes for a fork too, and for a summary in it.
- No line names a folder that is entered and left within one command, and a folder
  that only a line between a call and its reply names does not count for the result.
- Claude Code marks what the person sent from 2.1.241 on. In a chat from before that,
  prompts go by the strictest folder too.
- A session that ends on a result never gets that result from the import.
- When an import runs after the second call of a message and before the reply, that call
  can be stored before the first one's result, and its link to the message before it
  skips that result. No text is lost, and the place in the session is right.
