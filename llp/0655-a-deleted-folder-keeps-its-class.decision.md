# LLP 0655: A deleted folder keeps the class its marker gave it

**Type:** Decision
**Status:** Draft
**Systems:** Usage-Policy, CLI, Daemon
**Author:** HypForge
**Date:** 2026-12-24
**Extends:** LLP 0049, LLP 0070, LLP 0104, LLP 0105, LLP 0111
**Related:** LLP 0050 (#canonicalization), LLP 0071 (the machine-local store), LLP 0622 (the resolver finds its siblings from the list path), LLP 0623, LLP 0367 (#triggers)

> A `.hypignore` lives in the folder it marks, and what was recorded from
> that folder outlives it. The resolver remembers each marked folder it
> meets, and answers with the remembered class while the folder is gone.

## Decision {#decision}

<a id="rule"></a>**A folder that is gone keeps the class its marker gave
it, and so does everything under it.** While the folder is there, its own
marker decides, or its having none. The remembered class is one more source
of the shared resolver, merged like the others: the most restrictive wins,
so a marker further up still counts and cannot loosen it.

The rule lives in the resolver and nowhere else. The recorders, the imports,
the export and its preview, the local query, `hyp purge --ignored` and the
switch to `ask` all resolve a folder there. Two of them add something: the
purge ([below](#purge)), and the export while the memory cannot be read
([below](#unreadable)).

<a id="gone"></a>**Gone is every way of not being able to ask.** The folder
does not exist, a file stands in its place, its drive is away, or it may not
be read. That is stricter than "deleted", and it ends by itself when the
folder answers again.

<a id="remember"></a>**A folder is remembered when it is resolved,** for
example when a chat is recorded or imported from it, when a client's session
hook runs in it, and when a `hyp privacy` command names it. A marker that
could not be read is not remembered: its `ignore` is a fail-safe answer.

The folder that holds the marker is what is remembered, under each spelling
it was resolved by. A link that leads into a marked tree, below its marker,
is remembered itself, because it leads nowhere once the tree is gone.

<a id="forget"></a>**A marker taken out on purpose is forgotten.** `hyp
privacy unignore` takes the marker out and forgets it at once. For a folder
that is gone, `unignore` and `hyp privacy set <path>` do it, and the path is
the folder that held the marker. For a path below it nothing is opened, and the
command names the folder that holds it. For a folder that is gone `unignore`
never removes a file: a marker it could find belongs to a folder further up that
nobody named, so it says that one and the command for it.

A looser class that a person sets for exactly this folder replaces the
remembered one, also when the entry was there before or an earlier try could not
write. An equal or a stricter one stands beside it. A word that opens is taken by
the memory first and written to the machine-local list after it, so the list
does not say `sync` for a deleted folder whose class could not be taken back.

A marker removed by hand stops deciding at once, because the folder is there and
answers. Its class is forgotten when the folder has not changed for ten
minutes: a recursive delete takes the marker out first and the folder last,
and in between the two look the same.

<a id="purge"></a>**`hyp purge --ignored` deletes nothing by a remembered
class,** because a delete cannot be taken back and the file that asked for it is
gone. A marker that is there and a person's own `ignore` decide; the command
names the deleted folders it left, and `hyp purge <path>`.

<a id="explicit"></a>**A class from a file never stands in for one a person sets
for the path.** `hyp privacy set <path> local-only|ignore` writes its entry also
when a `.hypignore` or a remembered class already gives that class, and says when
a file that is there marks it too. Only the list's own entries make it a no-op. This changes
the no-op rule of LLP 0111 #set: a file goes with a branch or a folder, and the
entry holds by the path. `hyp privacy unignore` takes the file's class back and
leaves the entry, so it names the entry and the command that takes it back:
`hyp privacy unset`, or `hyp privacy set <path> sync` where an entry above marks
the path too, because `unset` would take that one away as well.

<a id="once"></a>**The daemon resolves the folders in the cache once,**
beside its normal work, so a marked folder that nobody visits any more is
remembered too. The class a marker has today replaces the one in the file,
stricter or looser. What was found is written in batches, and also when the pass
is stopped or a folder fails. Only the note that it was done waits: a pass that
failed, that was stopped, or that met a marker it could not read or found the
file of the memory unreadable for a moment is done again at the next start. A
class read in such a moment gives way to a stricter one in the file. A pass that
is stopped after its last folder counts as done.

<a id="unreadable"></a>**While the memory is damaged, a folder that is gone
counts as `local-only`.** It may have been a marked one. It is not `ignore`,
because a purge must not delete by a guess and recording goes on. Nobody sees
more by the guess either: a query from such a folder is an unknown caller
(LLP 0105 #unknown).

- **The file cannot be read at all:** the export stops at the first row of
  such a folder and tries again later, as it does for an unreadable list (LLP
  0080 #fail-safe). That can be over in a minute, and a row that is passed
  over is passed over for good.
- **A line is damaged:** the readable lines count, and the export holds the
  rows of the other folders that are gone back and goes on. The damaged line
  could have named any of them, so only an explicit `hyp privacy set <path> sync`
  after it opens one. Said of a folder that is gone it covers everything that was
  in it, except folders whose class is still remembered, and the command says so.
  Said of a folder that is there it covers that folder alone, not what was deleted
  inside. A line that is damaged after the word is not covered by it. `unignore`,
  and a looser class set over a remembered one, take back what is remembered of
  exactly that folder and answer for no damage.

`hyp status` names the file and the repair, in this order: mark the folder a
broken line names, then remove the line. Removing it first would open that
folder. A line that names no folder stays, and the folders that are gone stay
held back, except those a person opens. Rows that were passed over are sent again
only by a person's `hyp sync --history all`.

<a id="seen"></a>**`hyp privacy show` says `source: remembered`** and names
the marker that went with the folder, and the command that opens it.

## The file {#file}

`usage-policy/remembered-folders.jsonl`, beside the machine-local list. One
JSON line for each change, the last line for a folder wins, and
`"class":"full"` forgets it. It is appended to and never rewritten, for two
reasons: the resolver is synchronous and cannot take the lock the other
stores use, and two processes that append cannot lose each other's line.

A line that could not be written is tried again only if it is stricter than what
the file says, the file has no newer line for that folder, and the folder has
not been there without its marker for ten quiet minutes. One that would open a
folder is given up, and the command that asked for it says so. What the one-time
pass holds is dropped by the same rule.

What a person takes back is always written, unless the marker is there, with a
line for each spelling of the folder, also when nothing was remembered or the
file says the same already. So whatever another process still has to write for
that folder finds a newer line and is dropped: the lines of a folder are counted,
not only the last one compared.

`"said":true` marks an explicit `sync`, the one word that answers for a damaged
line, and `"gone":true` beside it says that the folder was gone when the word was
given, because nobody can tell that later. A plain `full` line after it does not
end the word, a class after it does.

It is not an entry in the machine-local list. An entry there counts while
the folder exists, so it would outlive a marker somebody took out.

Cost: one line for each marked folder and each later change, and one each time a
person opens a folder. The resolvers of a process share what was read. For each
folder in a resolver window one `stat` of the file, a read only when another
process changed it, one map lookup for each level of the path, and one or two
`stat`s for a remembered folder. The file is looked at after the folder and not
once for a window, and a change drops the answers made before it, as a changed
list does. So a folder that was remembered and deleted a moment ago is known to
every process, at the latest when its window ends. A read of rows for an export
or its preview looks once at its start, because what it hands out cannot be
taken back.

The memory is not part of the policy fingerprint. The inventory of repositories
holds no rows of a folder, and a marker that is new to it is met by its
seven-day pass, whether the folder is there or gone (LLP 0367 #triggers).

## Limits {#limits}

- A folder that was never resolved while its marker was there counts as
  unmarked once it is gone.
- A folder that stands there without its marker, for whatever reason, answers
  as unmarked for its path, the older rows included, and after ten quiet minutes
  for good. Rows carry a path and not the identity of a folder.
- The one-time pass counts a folder whose drive is away as resolved.
- When the memory file is removed, what it knew is gone.
- A link that is pointed elsewhere answers for where it points now. The
  class of a link into a marked tree is only forgotten by a person.
- A marker removed by hand less than ten minutes before its folder is
  deleted still counts.
- A process that appends looks at the file just before, not in the same step. A
  withdrawal that another process writes in between comes before a class that
  waited, and the class counts until the person takes it back again.
- While the one-time pass or any process that runs for long holds a class and
  cannot read the file, a class that a person takes back in that moment can come
  back. That is the safe side, and the same command ends it once the folder is
  gone.
- A read of rows that is under way uses each answer for its window of five
  seconds.
- The file is parsed as a whole when another process changed it, and only grows,
  so a very long one costs time and memory at each such change.
- Outside the one-time pass each new marked folder costs one sync to disk.
