# LLP 0654: The Claude import judges each line by its own folder

**Type:** Decision
**Status:** Draft
**Systems:** Sources, Plugins, Usage-Policy
**Author:** HypForge
**Date:** 2026-12-24
**Extends:** LLP 0050 (§Backfill filters ignored sessions; for Claude transcripts the unit is the line), LLP 0032 (§Backfill recovery: the hook's record gives the repository only to lines in its checkout)
**Related:** LLP 0049, LLP 0083, LLP 0359, LLP 0556, LLP 0622, LLP 0624, LLP 0642, LLP 0655

> A Claude chat can change its folder, and Claude Code can name a folder on
> each line of the transcript. The import applies the usage policy to each line
> by that folder: ignored lines are left out, local-only lines are stored and
> not sent, and open lines are stored under their own folder. A line that can
> repeat text from elsewhere goes by the strictest folder of the whole chat.

## The folder of a line {#line-folder}

- **A line belongs to the folder it names.** One that names none could have been
  written anywhere in the session, so it gets the strictest folder the session,
  its hook records or its subagents name. A session that nothing names a folder
  for is imported without one.
- **The hook's records do not judge a line that speaks only of its own folder.**
  They are written at other moments than the line and are evicted from their file
  (LLP 0286), so the answer would change between two imports. They count for a
  line that can repeat another one ([below](#carried)), and give the repository
  columns ([below](#repository)).
- **The folders are decided on the whole session,** before the import window
  cuts it.
- **A line keeps its place within the import window** (`message_index`) when lines
  before it are left out. What is stored is found again by the line's own id, and
  an import never changes a stored row.

A folder-limited import still takes a session whole (LLP 0624 #scoped), and
judges its lines the same way.

## The repository of a line {#repository}

One import knows one repository for a session: that of the newest line taken. It
comes from the hook's record when that line is in the record's checkout, and is
looked up in the line's folder otherwise.

Another line has these columns when its folder is in the same checkout: the
nearest `.git` above it is the one at the repository's root. A worktree or a
clone inside the repository has a `.git` of its own, so its lines do not get the
branch and the commit of the outer one. They are left empty, and so are those of
a folder that is gone. This takes a few looks at the disk for each folder, and no
git process.

## A folder that is gone {#gone}

A folder that is gone keeps its class (LLP 0655).

## What a line carries from elsewhere {#carried}

**A short list of lines speaks only of its own folder:**

- what the person typed;
- what the assistant wrote, and its calls;
- the results of `Bash`, of the tools that read, write and search files (`Read`,
  `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `Grep`, `Glob`), and of
  `AskUserQuestion`, `WebSearch`, `WebFetch` and `TodoWrite`.

**Every other line belongs to the strictest folder the chat names,** wherever it
stands: a subagent's task and its answer, the notice of a background task, the
result of any other tool, a summary, what the client adds. The chat is its
transcripts, those of its subagents, and the hook's records. Such a line can
repeat what was said or read in any of them, and links between lines do not
settle which: they are many, they differ between versions, and one that is missed
makes a line too open. The list names what is safe, so a kind that Claude Code
adds later is judged strictly until someone looks at it. A transcript counts for the
chat its first line names, and for the one its name and its place below the
transcript root say.

- **A chat that names no closed folder loses nothing by this.** A closed folder is an
  ignored or a local-only one.
- **In one that does, more than the visit is held back.** With an ignored folder
  these lines are left out of the whole chat, the part before the visit too. With
  a local-only one they stay on the machine. What is stored already is not taken
  back, so what is kept depends on when the import ran. The scheduled one runs
  every five minutes.
- **A folder that waits for an answer** counts as ignored (LLP 0622), and closes the
  chat in the same way. An answer of `sync` or `local-only` starts an import of the
  chats with a line in that folder (LLP 0624), which brings what was held back of
  them. A chat that only its subagent or its hook's record puts there gets the rest
  with its next line, when the daemon starts again, or with `hyp backfill`: the
  scheduled import passes over a transcript that has not changed.
- **A line with several blocks** is on the list only when each block is. A command, a
  read or a search is not on it when it names a file that Claude Code wrote an earlier
  result to: the output of a background task, or a result too long for the chat.

**The result of a tool that can change the folder** names the folder before the
change or the one after it. So it also goes by every line from the first call of its
message up to the reply that follows it, and is not imported before that reply
exists. Results that wait at the same time go together. A line that is not on the list
and stands behind such a result waits with it. This holds in every chat, also in one
that names no folder yet. A fixed list names the tools that keep the folder.

**What the person typed** is marked by Claude Code from 2.1.241 on. The marks are read
as for `is_user_input` (LLP 0642 #claude), one that says otherwise comes first, and
one nobody knows is not the person's. Nor is a line without a mark from 2.1.241 on. In
a line without a mark from an older version, or from one that names no version, text
that begins with a tag was added by the client, except the few tags that a person's
own line has. In every line, a block of a kind nobody knows is not the person's, and
neither is a text that holds one of the tags the client is known to add, such as a
notice or a reminder.

**A summary that opens a chat's only transcript** sums up a chat that is not in it.
It is left out, and so is the name of that chat, also in a chat that names no
closed folder.

**The name of the chat** goes by the whole session. With an ignored folder in it no
name is stored. With a local-only folder the name stays on the machine, so the
open part of such a chat can be without a name on the server.

### Something cannot be read {#unread}

The file of the hook's records, a transcript of the chat, or the directory of its
subagents can be there and not be readable. It may name a closed folder. Until it can
be read, only the lines of that chat that speak for themselves and name their folder
are imported, also in a chat that looks open. The others, and the name of the chat,
are held back. The hook's records are one file, so then this goes for every chat. The
log says so at each import that finds it so. What is held back comes in the same way
as after an answer ([above](#carried)): with the next line of the chat, when the
daemon starts again, or with `hyp backfill`. What is not there names no folder.

### Limits {#limits}

- What the assistant writes after a visit goes by its own line, also when it repeats
  something from the visit.
- A session that ends on the result of a tool that can change the folder never
  gets that result from the import, nor the lines that wait behind it.
- A command or a read that reaches into another folder goes by the folder it was
  called in. So does one that reads a transcript of Claude Code, or reaches a file with
  an earlier result by another name.
- What the client adds inside the result of a tool on the list goes with that result.
- A result that waits holds back the lines behind it in its own thread of its own
  transcript, and not the name of the chat.
- No line names a folder that is entered and left within one command. A folder that
  only a line without a message names counts for the chat, and not for a result between
  its call and its reply.
- A subagent that went into an ignored or a local-only folder by itself, in a
  session that names none, counts as open once its transcript is gone.
- In a line without a mark from an older version, plain words of the client look
  typed.
- From 2.1.241 on, a command of the person that Claude Code does not mark, such as
  `/clear` or a shell command typed with `!`, counts as a line of the client.
- A transcript that cannot be read, or whose first line with an id lies more than 16 MB
  in, counts only for the chat of its place and name. One that lies beside its chat
  under another name, as older versions wrote them for subagents, is then not noticed.
- A message from one subagent to another goes by the folders known when the session's
  own transcript was read.
- A transcript that is named after one chat, begins with it, and holds lines of a
  second one further in does not count for the second one's other transcripts.
- A prompt typed in one folder and delivered after a move goes by the folder it was
  delivered in.
- A plan that opens a new chat goes by the folder of the new chat.
- The lines after a summary that opens a chat go by the folders of that chat, a later
  summary too.
- With two windows on one chat, or a clock that was set back, another line can count
  as the reply to a result.
- A link is judged by where it points at the time of the import.

## Cost {#cost}

A fixed number of steps for each line, however many results wait, over lines that are
already in memory, and one policy question for each folder of a session. The
transcripts of a session are found by the first line of each that holds a session id.
It is read once a file, and again when the file has another inode or got smaller. A
file that is rewritten in place at the same size or larger keeps the id it had, and so
does a new file that got the old number. When the session's own transcript has been
read, the others are listed once and asked for their folders. A subagent's transcript
costs one more look at the session's own, since the chat can go on in between. A
transcript is read for its folders again only when it has changed, and the import keeps
the set of them.
