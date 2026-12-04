# LLP 0637: A fork of an ignored session is ignored automatically

**Type:** Decision
**Status:** Draft
**Systems:** Privacy, Plugins, Sources, Backfill
**Author:** Phil / Claude
**Generated-by:** neutral
**Date:** 2026-12-04 (first written 2026-09-18 in #1897)
**Related:** LLP 0066, LLP 0085, LLP 0256, hyparam/hypaware#1891
**Extends:** LLP 0403 (#contract: a Claude fork no longer needs its own exclusion); LLP 0067 (#cli: `unignore` takes several ids, and exits 4 when it refuses)

> `hyp session ignore` holds one key per opt-out, the raw session id, and a
> fork mints a new one over a copy of the conversation. So an opted-out
> conversation was recorded in full under the fork's id, live and through
> backfill. It is now closed by the client: `hyp session ignore` records the
> first lines the ignored session wrote itself, and the managed Claude hook and
> the transcript backfill treat a session that carries one of those lines as a
> copy of it. Only copies match: the session it was forked from and its
> siblings never carry those lines, except in the narrow cases #match names.
> The Codex lane of hyparam/hypaware#1891 is
> not in this document.

## Context {#context}

LLP 0403 made session exclusions durable and left one sentence standing from
LLP 0066: "Forks with a new session ID require another exclusion." Nothing
enforced it. hyparam/hypaware#1891 established what that costs:
`claude --resume <id> --fork-session` (and `/branch`) copies the transcript
into a new JSONL under a new `session_id`, and the fork's requests replay the
copied history as context. Ignore a conversation, fork it, and it is recorded
under the new id.

The decision here is that this is the product's problem, not the user's. An
opt-out that a single keystroke silently undoes is not an opt-out.

## What a copy keeps {#copy}

Claude Code's hook input carries `session_id`, `transcript_path`, `cwd`, and
since 2.1.214 `source: "fork"` on `SessionStart`. It carries **no parent id**,
and upstream requests for one were closed as not planned. So a copy is
identified by what it keeps, checked on a real fork pair on this host
(Claude Code 2.1.322, 2026-12-04):

- every copied line keeps its `uuid` and its `timestamp`, and only `sessionId`
  is rewritten (the same length, so byte offsets are kept too);
- the fork's own first line is stamped 0.4 s before its transcript file's
  creation time, while the copied lines are as old as the conversation;
- no line names the session it was copied from. A `forkedFrom` field exists on
  some transcripts (OpenCode's SDK sessions); the CLI fork carries none.

Claude Code can also copy from an earlier point: `--resume <id>
--resume-session-at <message uuid> --fork-session` forks the conversation as it
stood at that message.

A compaction (`/compact`, or automatic) does not start a new file. It appends a
`compact_boundary` line whose `parentUuid` is null and whose
`logicalParentUuid` names the last line before it, then a summary line
(`isCompactSummary`), and the conversation goes on from there. Earlier lines
keep their offsets: the file only grows. Whether a fork taken after a
compaction copies the whole file or only the conversation since the boundary
was not observed here, so both are covered.

## The fingerprint: the lines the session wrote itself {#fingerprint}

`hyp session ignore` stores, for a Claude session with a transcript on record,
a *fork fingerprint* of three parts, all line uuids or an offset, never text:

- **`own`:** the first lines the session wrote itself, at most eight, on its
  active chain at ignore time. A line is its own when it is stamped no earlier
  than 2 s before its transcript file was created; a copied line keeps its
  older timestamp. The chain is followed from its newest own line back through
  `parentUuid`, and across a compaction through `logicalParentUuid`, so a line
  a rewind abandoned is not taken and a compaction does not cut the chain
  short.
- **`ownStart`:** the byte offset where its own lines begin. A copy of it
  carries them at the same offset.
- **`head`:** its first line uuids, at most eight. Every relative carries
  these, so they are only a cheap filter.
- **`recent`:** its own lines since its latest compaction, at most eight, when
  it has one. A copy of only the conversation since that compaction begins with
  them.

The fingerprint lives in `<HYP_HOME>/hypaware/session-fork-fingerprints/`, one
file per ignored session, named like its marker. Kept out of
`session-ignores/`, the marker store and its loader are unchanged, and "is any
fingerprint stored" is one directory read whatever the number of markers.

- **Written only once the marker is on disk.** Not every recorder that answers
  the control route persists the exclusion (the Cursor and OpenCode listeners
  hold a process-lifetime `Set`), and a fingerprint with no marker would be an
  exclusion nothing can remove.
- **A fingerprint whose marker is gone counts for nothing,** and a damaged one
  is skipped: both can only lose fork protection, never ignore a session.
- **Removed with the marker,** in the recorder's own `delete`.
- **Bounded:** canonical uuids only (a short or constant token would match
  every session), 4 KiB per file, 1 MiB for the directory.
- **Nothing to fingerprint** (no transcript on record, a file system that gives
  no creation time, or no line of its own yet) means no fingerprint, and the
  receipt says fork protection is unconfirmed.

## The match, and its direction {#match}

A session is treated as a copy of an ignored session S when it **shares one of
S's head uuids and carries one of S's own uuids near `ownStart`**, or when **its
own head holds one of S's `recent` uuids** (a copy of the conversation since S's
latest compaction).

- **A copy of S** taken at any point inside S's own lines carries S's first own
  line, so it matches: a fork, a fork of a fork, and a `--resume-session-at`
  copy from a point after S began writing.
- **S's parent, S's siblings, and a copy of only what S inherited** never carry
  a line S wrote, so they never match. Ignoring a fork does not touch the
  conversation it was forked from.
- **Two unrelated sessions** share no uuid (random v4).

The failure directions are not symmetric. Missing a copy records a conversation
the user opted out of. Wrongly matching stops capture of a session the user
never opted out of, silently. So every unreadable or absent input resolves to
**no match**: an unreadable store or transcript, a head with no uuids, a copy
whose lines moved more than the read window.

The rule rests on two clocks: the timestamps in the transcript and the file
system's creation time. Where either is wrong, it can err. The review of
2026-12-04 reproduced each case:

- **A fork made within 2 s of the last line it copies** takes that copied line
  as its own, so ignoring that fork also matches the session it copied, and
  stops recording it. Forking by hand takes longer; a script
  (`claude -p --resume ... --fork-session` in a loop) can be that fast.
- **A clock that was ahead when the parent wrote its lines**, and right again
  at the fork, makes the copied lines look newer than the fork's file. The
  effect is the same: ignoring the fork also stops recording its parent.
- **A file system that reports a creation time equal to the last change**
  (Node's documented fallback where birth time is unknown) leaves only the
  lines written in the last 2 s counted as own. Then only a copy carrying those
  latest lines matches. A copy from an earlier point, or a fork made before the
  ignore, is recorded. That only narrows protection.
- **A file system that reports no creation time,** and a transcript re-created
  before the ignore (a restore, a sync, a copy), give no own lines. Then there
  is no fingerprint, and the receipt says fork protection is unconfirmed.

The first two stop capture of a session nobody opted out of, and **silently**:
the hook's message goes to output Claude Code does not show. `hyp session
status` in that session shows it as ignored, and `hyp session unignore` there
names the fork it was matched to. Releasing it means releasing that fork too.

## The hook closes it, through the ordinary path {#hook-closes-the-fork}

The fork check runs in the managed Claude hook on:

- `SessionStart`, unless `source` is present and names something other than
  `fork`;
- `UserPromptSubmit`, unconditionally and idempotently: the backstop for a copy
  that lands after `SessionStart`, before the prompt reaches the model.

On a match the hook runs `hyp session ignore` in this same install, so the copy
lands in the persistent marker and in every live recorder's set by the path a
hand-typed opt-out takes (LLP 0256 #cli-posts-to-both).

A copy closed at `SessionStart` has written nothing of its own, so it gets no
fingerprint: the ignored session above it covers its forks.

**On a failure** (the ignore cannot be written), the hook records the fork and
writes a warning to its stderr, which Claude Code does not show in normal mode.
Whether a `UserPromptSubmit` hook should instead hold the prompt (exit 2, which
Claude Code shows) is open, for a person to decide.

## The backfill applies the same match {#backfill}

A copy the hook never saw (hooks off, a broken hook, a fork made before this
release) would be imported by the Claude transcript backfill and sweep, which
dropped by id only. They now load the fingerprints once per run and skip a
session that carries one of an ignored session's own uuids, logged as
`policy_source: fork_of_ignored_session`. The live gateway lane for such a
session still depends on the hook.

## The receipt says which {#receipt}

`hyp session ignore` states, per session, whether fork protection is **armed**
(a fingerprint was stored, or the session is itself a copy covered by the one
above it) or **UNCONFIRMED**. `--json` carries `fork_protection: armed |
unconfirmed`. A failure to fingerprint is never a failure to ignore.

## Unignoring a forked conversation {#unignore-family}

Releasing a copy of S while S stays ignored does not last: the hook matches the
copy against S's fingerprint at its next prompt and ignores it again, after the
receipt said it was out.

- **`unignore` refuses that release and names S.** Before it removes anything,
  it runs the hook's match on each session it was given, up the chain. If an
  ignored session is found that is not among them, it removes nothing, exits
  **4** (distinct from 2, a usage error), and names it with the one command
  that releases both. `--json`: `status: "refused"`,
  `reason: "fork_of_ignored_session"`, `ignored_ancestors`, `command`.
- **Releasing S itself is never refused.** Its copies stay ignored. Each one
  that has written lines of its own first gets a fingerprint of its own, so its
  later forks stay closed. A copy with nothing of its own holds only S's
  conversation, which the user has just released, so it gets none.
- **`unignore` takes several ids**, so the named command works. Each id gets
  the ordinary receipt (with `--json`, one object per line). `ignore` and
  `status` still take one.
- **Why this and not the alternatives:** releasing only the named id prints a
  receipt the hook then contradicts; releasing S's whole family from a copy
  would end an opt-out the user did not touch. This is one of three readings
  and the choice is open; this section changes before the doc is accepted if
  another is chosen.

## What this does not do {#scope}

- **Content recorded before the ignore is not purged.** Unchanged from
  LLP 0403.
- **A fork made before S was ignored is closed at its next prompt** when it
  carries any line S wrote, because each of its requests replays S's
  conversation. Its turns recorded before that stay recorded. A fork taken
  before S wrote anything of its own carries only what S inherited and is
  recorded.
- **A compaction of S** appends lines; S's own lines and `ownStart` do not
  move. A copy of the whole file carries S's first own lines where they were;
  a copy of only the conversation since the compaction begins with S's
  `recent` lines. Both match. Which of the two Claude Code does is an
  acceptance item.
- **The Codex lane is not here.** It needs a hook installed into Codex's
  `hooks.json` and a match key with a container-versus-thread grain no fixture
  here can settle. It remains open in hyparam/hypaware#1898.
- **Other clients are unchanged.**

## Verification {#verification}

Traditional tests cover the store, the match, the hook, `unignore` and the
backfill:

- **The store:** markers load as before, a stray file in `session-ignores/` is
  still corruption, fingerprints are bounded and removed with their marker, and
  "is any fingerprint stored" does not grow with markers.
- **The fingerprint:** own lines on the active chain, the offset, nothing for a
  fork that has written nothing; the chain followed across a compaction, and a
  copy of the whole file or of only the conversation since the compaction both
  matched.
- **The direction, on real time** (each generation of forks written 2.1 s after
  the one it copies, driven through the real verbs, control route and hook):
  - ignoring a fork leaves its parent and sibling recorded;
  - a later fork of it, and a copy from inside its own lines, are closed;
  - a copy of only what it inherited is recorded;
  - ignoring a session closes its forks and their forks;
  - a fork made before the ignore is closed at its next prompt.
- **`unignore`:** refusal with exit 4 and the named ancestor (text and JSON);
  releasing the ancestor keeps its copies closed under fingerprints of their own.
- **The backfill** does not import a copy and still imports the session it was
  forked from.

Each property was checked by mutation: fingerprinting the head again, every
line counted as own, no refusal, no rehoming, no backfill skip, a chain that
stops at a compaction, and no `recent` match each fail a test.

Real-client behavior is an acceptance concern. Only a real Claude Code can
establish that a fork still copies uuids, timestamps and byte offsets, that its
own lines are stamped as measured, and that the hook still receives
`source: "fork"`.

## Cost {#cost}

Measured with the real functions, per Claude prompt, warm cache:

- **No fingerprint stored:** about 15 µs at any number of markers: one `stat`
  and one directory read.
- **Session already ignored:** about 5 µs, one `stat`.
- **Fingerprints stored:** a 64 KiB head read, then about 16 µs per stored
  fingerprint (one small read).
- **A session that shares a head with an ignored one** (its parent or a
  sibling): one window read more, at most 576 KiB, about 0.8 ms.

All of this is small next to the hook's own process start (about 18 ms).
Nothing is held between hook runs.

- **`hyp session ignore`:** streams the session's transcript once, at a
  person's request.
- **`unignore`:** runs the hook's match on each named session and on each
  ignored session the hook has a transcript for.
- **The backfill:** loads the fingerprints once per run and tests each session
  against them in memory.
- **Live capture:** unchanged, an O(1) `Set` lookup on markers.
