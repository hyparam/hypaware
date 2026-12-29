# LLP 0655: A deleted folder keeps the class its marker gave it

**Type:** Decision
**Status:** Draft
**Systems:** Usage-Policy, CLI, Daemon
**Author:** HypForge
**Date:** 2026-12-27
**Extends:** LLP 0049, LLP 0070, LLP 0103

> A `.hypignore` lives in the folder it marks, and what was recorded from
> that folder outlives it. So the machine-local list keeps the class.

## Decision {#decision}

<a id="rule"></a>**A folder that is gone answers with the class its
`.hypignore` had.** While the folder is there, only its own marker counts, or
its having none.

The remembered class stands where the file stood, in the resolver's walk up
the parent folders. The nearest marker still wins, a person's `sync` for a
folder further down does not open it, and the stricter of marker and list
counts, as before (LLP 0070 #resolver). Recording, imports, export and query
all ask the resolver and need no rule of their own.

<a id="purge"></a>**`hyp purge --ignored` leaves the remembered classes out.** It
deletes what it deleted before this decision. A purge cannot be taken back, and
these are folders the person no longer sees. `hyp purge <path>` deletes their
chats, and a class a person set with `hyp privacy set` counts as before.

It is an entry in `local-only.json` with a tag:
`{ "dir": "/x/project", "class": "local-only", "from": "hypignore" }`. An entry
a person set has no `from`, and one folder can have both. The commands that
list or count entries leave a tagged one out while its folder is there.

<a id="remember"></a>**Only the daemon writes these entries.** The resolver is
synchronous and cannot wait for a lock, so it notes in memory each marker it
meets that the list does not have. The daemon writes the notes once a minute
and when it stops. A note is dropped once written: kept, it would undo what a
person sets later.

<a id="start"></a>**At each start the daemon resolves every folder it has
recorded,** beside its other work. So a marked project that nobody opens any
more is remembered too.

<a id="forget"></a>**Forgetting.** `hyp privacy set <path>` and `unset` replace
or remove the entry of a deleted folder like any other. While the folder is
there they leave it, as they leave its marker. `unignore` removes it with the
file. A marker taken out by hand is forgotten at the daemon's next
start, and not when it writes: a recursive delete takes the marker out before
the folder, and in between the two look the same.

<a id="lock"></a>**Every change of the list holds its lock** while it reads,
changes and writes: `set`, `unset`, `unignore`, the switch to `ask` and the
daemon.

## Why not a file of its own {#why}

Whoever asks what is marked on this machine has one file to read, and one lock
to hold. The tag is all that tells the two kinds apart.

## Limits {#limits}

- A folder the daemon never met while its marker was there counts as unmarked.
- A folder made again without a marker answers for itself, the older chats from
  that path included.
- A marker taken out by hand still counts if the folder is deleted before the
  daemon's next start.
- Older chats of a deleted `ignore` folder stay on the machine until somebody
  runs `hyp purge <path>`.
- The list grows by one entry for each marked folder and is read as a whole.
