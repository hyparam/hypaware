# LLP 0654: An imported chat is judged by the folder of each part

**Type:** Decision
**Status:** Draft
**Systems:** Sources, Plugins, Usage-Policy
**Author:** HypForge
**Date:** 2026-12-24
**Extends:** LLP 0050 (§Backfill filters ignored sessions; for Claude transcripts the unit is the line, for Codex rollouts the turn), LLP 0032 (§Backfill recovery: the hook's record gives the repository only to lines in its checkout)
**Related:** LLP 0049, LLP 0083, LLP 0359, LLP 0556, LLP 0583, LLP 0622, LLP 0624, LLP 0642, LLP 0655

> A Claude chat can change its folder, and Claude Code can name a folder on
> each line of the transcript. The import applies the usage policy to each line
> by that folder: ignored lines are left out, local-only lines are stored and
> not sent, and open lines are stored under their own folder. A line that can
> repeat text from elsewhere goes by the strictest folder of the whole chat. Codex
> names a folder once for each turn, and its import follows the same rule by turn
> ([below](#codex)).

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
  of a transcript with the next line of that transcript, when the daemon starts again,
  or with `hyp backfill`: the scheduled import passes over a transcript that has not
  changed.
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
as after an answer ([above](#carried)): with the next line of the transcript it stands
in, when the daemon starts again, or with `hyp backfill`. What is not there names no
folder.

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

## The Codex import {#codex}

Codex names one folder for a whole turn, once, in the turn's context. So the turn is
the unit there, and the rule is the same.

- **A short list goes by the folder of its turn:** what the person typed, what the
  assistant wrote and called, and the results of the tools that run a command, read or
  list files, patch them, look at an image, keep the plan or ask the person. What is read
  later from a command that still runs is not: it can have begun in another turn. The
  folder holds for the whole turn, also for what Codex writes before the context.
  **Everything else goes by the strictest folder the chat names:** the
  instructions and the surroundings that Codex adds, a notice, a summary, a message of
  another agent, the result of any other tool. A tool that an app brings is one of those,
  whatever its name. The row with the tokens of a summary made on the server holds no text
  and goes by its turn.
- **A command can work in another folder than its turn.** A work folder that stands in
  the arguments of a call, or in the text of a script, is a folder the chat names. A
  relative one is taken from the folder that its own turn named.
  - The call goes by the strictest of the folder of its turn and those it names, and so
    does its result when the tool is on the list. An open one never makes a call more open.
    The row carries the folder that decided, and that of the turn when both are of one
    class.
  - What the assistant sends after such a call can repeat what was read there. So to the
    end of the turn its answers and its calls go by that folder too, when it is the
    stricter one. The result of a later call goes by the folders of its own call.
  - A work folder that cannot be read counts as the strictest folder of the chat:
    - one in a script that does not stand as text right behind its name, such as a
      variable or a template. Every absolute path that stands as text in that script is a
      folder the chat names too, since it can be the value of the variable. It only makes
      the chat stricter, and never says what the work folder was.
    - a relative one in a turn without a folder, or between two turns in different ones.
  - A relative one that no turn with a folder holds names a folder of the chat from each
    side: from the turn before it, or where the chat began, and from the turn after it.
- **The chat is every rollout of its session,** those of its subagents too. The first
  record of a rollout names the session, and the thread that started this one.
- **A chat can begin with a copy of another one:** a fork, or a subagent that is given the
  history. The copied part goes by the strictest folder of both chats, since its turns can
  stand there without their folder. Codex marks where the copy ends. Without that mark the
  whole rollout goes by the strictest folder. The chat that was copied, and the ones it was
  copied from itself, count as part of the new one, and not the other way round. When the
  rollout of the copied chat is missing, and a turn of the copy does not name its folder,
  or the new rollout only points to it, this counts as a rollout that cannot be read.
- **A script that calls tools** (Codex's code mode, `exec`) is not on the list, since it
  can call any tool and keep a value for a later script. Where Codex works in this mode,
  most results of a chat that names a closed folder are held back.
- **What the person typed** is marked by Codex with the kind of each part, and the type
  of the thread is read as for `is_user_input` (LLP 0642 #codex). Without kinds, a text
  that begins with a tag or with the heading of the instructions file was added by the
  client. In a thread that another one started nothing was typed, whatever the marks say.
- **A summary that Codex makes itself** is written twice, first as an answer of the
  assistant. That answer is known by its mark, or in older versions by the checkpoint
  behind it that ends with the same text, and goes by the strictest folder too.
- **A turn has a folder when Codex marks its start and names one folder for it.** What
  cannot be placed so goes by the strictest folder of the chat: a turn without a context or
  with that of another turn, an item whose own mark names another turn, and every message
  of a stretch that does not mark where its turns begin, as older versions wrote them.
- **What stands between two turns goes by the stricter of both.** What comes before the
  first turn goes by the stricter of the folder the chat began in and that of the first
  turn, in the thread of a subagent by the strictest of the chat. A turn that never ended
  goes by the stricter of its own folder and that of the next one. What else stands behind
  the last turn goes by the strictest folder.
- **A turn that has not named its folder yet waits,** and so does a prompt behind the last
  turn. The next import brings them. In a chat that names a closed folder, the last answer
  of a turn that still runs waits too, since it can turn out to be a summary.
- **No result waits for a reply,** because a turn does not change its folder. A result is
  on the list when its call is, in the same folder, and when no other open call has the
  same id.
- **The repository** goes with every turn whose folder is in the checkout the chat began
  in, as [above](#repository), and **the base instructions** with every turn. Both stay off
  a turn when the folder the chat began in is stricter than the turn's.
- **A rollout of the chat that cannot be read** holds back what it could judge, as
  [above](#unread). One that holds no whole record counts as one, and so does one that
  names more folders than an import keeps in memory (LLP 0583). What was held back comes
  when the rollout it stands in goes on, when the daemon starts again, or with
  `hyp backfill`. A message in another rollout of the chat does not bring it, and neither
  does the repaired one alone.
- **A folder-limited import** takes the parts of a chat that hold a message which goes by
  that folder, with the other messages in them. A part comes from turns in one folder, and
  is not always a whole turn (LLP 0624 #scoped). So an answer of `local-only` brings at once
  what was held back in the other turns. After `sync` it comes when the rollout it stands in
  goes on, when the daemon starts again, or with `hyp backfill`.

Limits:

- A `cd` inside a command and a path in the arguments of a command, or of another call that
  reads or lists files or looks at an image, are not seen. The call then goes by its turn,
  also when it reads a rollout of Codex itself.
- A work folder that a script puts together from several texts, takes from a relative path
  in a variable or keeps from an earlier script closes the chat only when something else
  names a closed folder.
- In a rollout without marks, plain words of the client look typed.
- An answer in a later turn that repeats what a command read in another folder goes by its
  own turn.
- A result can be stored without its call, and has no tool name then.
- A rollout that cannot be read when the others are first listed is not noticed, and
  neither is one in a directory that cannot be listed. One that goes away during the import
  counts as one that cannot be read.
- A rollout whose first record could never be read, and that no other one links to, is not
  known to belong to the chat.
- Codex only appends to a rollout. One that is rewritten in place at the same size or larger
  can keep the chat it had, and so can a new file that got the old number.
- A rollout that Codex has archived or compressed is not read. What it names is not known,
  and that is noticed only when a copy of it is imported.
- A chat that was copied from one whose rollout is archived or gone, with a copied turn that
  does not name its folder, loses the results of scripts, the copied text, other text from
  elsewhere and its name. This is so also when no folder is marked, since the missing chat
  can name a folder that closed itself. Only the missing rollout brings them back.
- A last turn that has not named its folder, and a prompt behind the last turn, are not
  imported when the chat ends there.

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

For Codex, the first record of each rollout is read once, and again when the file is
another one or got smaller. The other rollouts of a chat are read for their folders when
they have changed, once for all of its rollouts, and their folders are judged once. Of
the other lines only those are parsed in which a text search finds a call with a work
folder. The state of each file is taken once, at the start of the import. A rollout that
has another state when it is read went on meanwhile, so the files are listed again, at
most a hundred times in one import. Each time a fresh look at all of them says whose first
record has to be read again. A later one holds back what it cannot judge.
