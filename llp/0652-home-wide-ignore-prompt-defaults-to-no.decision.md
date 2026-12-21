# LLP 0652: The home-wide ignore prompt defaults to no

**Type:** Decision
**Status:** Draft
**Systems:** CLI, Usage-Policy
**Author:** HypForge
**Date:** 2026-12-21
**Extends:** LLP 0299
**Related:** LLP 0049 (#cli: the dotfile verbs), LLP 0104 (confirm-on-TTY / `--yes` posture), LLP 0300 (#home-resolution), issue #3252

> `hyp privacy ignore` whose resolved target is the home directory asks
> first on a terminal, `[y/N]`, and with no terminal writes as before and
> prints a warning. It is a second `[y/N]` exception to LLP 0299 beside
> plugin install, and nothing else about LLP 0299 changes.

## Context {#context}

`hyp privacy ignore` writes `.hypignore` at the explicit path, else the
repository root, else the current folder (LLP 0049 #cli). Run from the
home directory, or from anywhere in a home that is itself a git
repository, that target is home. A marker there governs every project
under it, so one command in the wrong folder stops recording and history
import for all of them. Nothing says so: the only sign is missing data. In
#3252 a first history import came back with 0 rows.

## Decision {#decision}

<a id="default-no"></a>**On a terminal, the home-wide write asks first and
defaults to no.** When the resolved target is home (home found as LLP 0300
#home-resolution finds it, compared as real paths and case-insensitively
on Windows), the command asks the question in #3252 with `[y/N]`. Only an
explicit yes writes. No, a bare enter, any other answer, and EOF write
nothing, print `ignore cancelled` and exit 0, as `hyp purge` does.

This is an exception to LLP 0299 #decision. The write destroys nothing and
`hyp privacy unignore` undoes it, so "yes unless a bare enter would
destroy data" would make it `[Y/n]`. It defaults to no because a bare
enter would silently stop capture and history import for every project
under home, and the only sign is missing data (the 0-row import in the
report). Phil chose `[y/N]` in #3252.

The check is on the resolved target, not the argument. An explicit
project path given from home is not asked, and an existing ancestor
marker still answers "already ignored" before any question.

<a id="no-tty"></a>**With no terminal, the write goes ahead with a warning.**
The file is written as before, a warning naming the undo goes to stderr,
and stdin is never read. The "require `--yes` elsewhere" posture of LLP
0104 and LLP 0299 binds verbs gated by a confirm; this is a warning on a
reversible write the issue asks not to block, so no `--yes` flag is added
and scripted callers keep working.

## Consequences {#consequences}

- A scripted `hyp privacy ignore` that lands on home still writes, now
  with one stderr line.
- `usage_policy.ignore_write` reports `status` `cancelled` on a decline
  and `warned` on the no-terminal home write, beside the existing `ok`.
- Only home is asked. Other wide targets (a drive root, the folder above
  home) are not, and are out of scope here.
