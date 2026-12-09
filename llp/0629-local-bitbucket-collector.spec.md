# LLP 0629: Local Bitbucket collector and host-qualified forge keys

**Type:** Spec
**Status:** Draft
**Systems:** Plugins, Sources, Graph, Config
**Author:** Phil / Claude
**Date:** 2026-11-17
**Extends:** LLP 0032, LLP 0360
**Related:** LLP 0012, LLP 0023, LLP 0361, LLP 0367, LLP 0374, LLP 0392, LLP 0409, LLP 0512, LLP 0592
**Extended-by:** LLP 0641 (standalone connection enables the collector and invokes its login)

## Request

Add Bitbucket local graph enrichment to match the local GitHub graph
enrichment: sessions recorded in a Bitbucket repository should reach the pull
request, commit, and reviewer around them the way GitHub sessions do. The scope
the user chose is the collector plus the session bridge, for Bitbucket Cloud
only. Bitbucket Data Center, a setup-wizard offer, a `connect` command, and the
Bitbucket issue tracker are outside this change.

## Keys {#keys}

LLP 0032#github-only-v1 reserved host-qualified keys for other forges and left
GitHub keys bare. This takes up that reservation for one host without a
migration of any GitHub row:

- `Repo` is `bitbucket.org/<workspace>/<repo>`, lowercased.
- `File` is `bitbucket.org/<workspace>/<repo>:<relpath>`.
- `PullRequest` is `bitbucket.org/<workspace>/<repo>#<id>`.
- `Commit` stays the bare full sha. A sha is global across git, so a commit
  mirrored on both forges is one node.
- `Actor` is `bitbucket:<account uuid>`. A Bitbucket nickname is neither unique
  nor stable, and a bare one could collide with a GitHub login.
- `Review` is `<PullRequest key>:review:<account uuid>:<STATE>`. Bitbucket has
  no review object, only a participant's standing verdict on a pull request.

A GitHub owner cannot contain a dot and a GitHub key has exactly one slash, so
the two namespaces are disjoint by construction. GitHub keys, their digest pins,
and every committed GitHub row are unchanged.

The recipes live in the plugin that mints the node types
(`bitbucket/src/keys.js`), as LLP 0032#shared-key-vocabulary requires, and are
pinned by digest. Workspace and repository slugs are restricted to the
characters Bitbucket allows, so a malformed remote mints no key.

## Session bridge {#session-bridge}

The host connector's `ownerRepoFromRemote` now also accepts `bitbucket.org`,
`www.bitbucket.org`, and `altssh.bitbucket.org` remotes and returns the
host-qualified `bitbucket.org/<workspace>/<repo>`. The verbatim `repoKey` and
`fileKey` recipes then produce the keys above with no further change, so
`Session -in-> Repo`, `Commit -in-> Repo`, and repo-relative `File` keys now
mint for Bitbucket sessions. An agreement test and digest pins cover both
sides.

`Repo` and its edges are purely additive. `File` re-keys from the absolute path
to the repo-relative key for Bitbucket sessions with a verified repo root, with
the same consequence LLP 0032#file-migration records for GitHub: rows already
projected under the absolute key stay beside the new ones until they are
dropped and re-projected. Capture, redaction, and the Codex repo-root limit are
untouched.

## Activation and scope {#scope}

`@hypaware/bitbucket` is bundled and excluded from default activation, for the
reason LLP 0360#packaging gives: shipping it must not start credentialed
outbound calls. Listing it in `plugins[]` is the capture authorization.

Config is `ignore` (exact, case-insensitive `workspace/repo`), `poll_interval`
(default `24h`, minimum `5m`), `token_env` (default `BITBUCKET_API_TOKEN`), and
`email_env` (default `BITBUCKET_EMAIL`).

The inventory is the repositories evidenced by `git_remote` on export-eligible
`ai_gateway_messages` rows. It reuses the GitHub source's observed-repository
index, parameterized by forge, so LLP 0367's withholding revalidation applies
unchanged and the two forges keep separate sidecars. There is no
`all_visible` mode. `hyp bitbucket backfill workspace/repo` imports a named
repository for that run even without session evidence; `ignore` still wins, and
later polling follows session evidence only.

## Authentication {#authentication}

Bitbucket Cloud offers no device flow, and its OAuth code exchange requires a
client secret, so no public application can be bundled the way LLP 0409 bundles
GitHub's. Credentials are therefore supplied by the user:

- An Atlassian API token with an account email is sent as HTTP Basic.
- A workspace, project, or repository access token with no email is sent as a
  Bearer token.

The configured environment variables are an explicit override. Otherwise the
source uses the credential `hyp bitbucket login` stored. Login reads the token
from a masked prompt or from standard input, never from an argument, verifies
it against the API, and writes it under the plugin's private `auth/` directory
with the 0700 directory, 0600 atomic file, and superseding generation that
LLP 0409 established. `logout` clears it and `status` reports the effective
source without printing a credential. Tokens never enter config, logs, rows, or
error text.

## Capture and resumption {#capture}

`bitbucket_events` is one append-only structural dataset: pull requests, their
files, commits, approvals, and comments, plus default-branch commits and their
files. Titles, descriptions, comment text, and diffs are never requested;
listings ask for named fields only.

Pull requests are read in ascending `updated_on` order from an inclusive
watermark. Each page is a fresh keyset query from the newest timestamp already
consumed rather than an offset into a moving order, so an item updated during
the traversal moves later and is never skipped. Identities sitting exactly on
the watermark are carried with it, capped, so the inclusive boundary does not
re-append them. A run of items sharing one timestamp is the one case that
follows the provider's continuation link.

Commits have no time filter. The default branch is walked newest first with the
previously captured head excluded, which is ancestry rather than a clock and
has no boundary second. The walk also stops if that head is listed anyway, so a
provider that ignores the exclusion costs one page rather than a re-import. A
refused exclusion (the head no longer resolves after a history rewrite) retries
the walk once without it.

Each request is one unit of a whole-tick budget. A page's rows and the cursor
that follows them commit together under a short cross-process lock, with the
cursor generation compared first; network work runs outside it. A page's
sub-resources drain before its watermark publishes, so lost work re-fetches
rather than skips (LLP 0360#cursoring). Snapshots carry revision ids; replayed
snapshots are harmless, and a repeat backfill re-appends by design
(LLP 0374).

Scheduling follows LLP 0360#cadence and LLP 0361#cadence: a short first delay,
completion-relative ticks, a 15 minute resume for bounded backlog, and the
ordinary cadence after a failure. Stop aborts network work and awaits an
in-flight append or projection.

## Graph identity {#graph}

The contract mints `Repo`, `Actor`, `Commit`, `File`, `PullRequest`, and
`Review` with the same node and edge vocabulary the GitHub contract uses, so a
graph query written for one forge reads the other. Projection is source-scoped
after capture and on first activation, and retries after failure
(LLP 0392#retry).

## Bounds and verification {#verification}

No new runtime dependencies. Responses are size-capped and deadline-bound, and
every continuation URL is pinned to the API origin before a credential is
attached. Cursor state is bounded per repository by one page of tasks and one
capped boundary set. The second observed-repository index reads the same
`git_remote` column incrementally and reopens no unchanged partition.

Traditional tests cover config, keys and their pins, the session bridge,
client parsing and origin pinning, the keyset watermark, budget and restart
recovery, the cross-process cursor check, credentials, commands, and the
source. A hermetic smoke proves capture through the real client, automatic
projection, and the path from a recorded session to its pull request.

The provider's behavior is not established by any of that. On 2026-11-17 the
request shapes were read back from the live API: anonymously against a public
repository, then with a signed-in browser session against a private test
repository holding one merged, approved, commented pull request. Every request
the client builds was observed: the pull request listing with repeated
`state`, ascending `updated_on`, the inclusive whole-second `updated_on >=`
floor, named `fields` including `participants`, and its `next` link; the pull
request diffstat and the redirect it answers with; pull request commits (which
include the merge commit once merged) and comments; the single-commit
diffstat; `mainbranch`; and the default-branch commit listing, whose `exclude`
takes a sha, returns nothing for the current head, and answers "Commit not
found" for an unknown one. Those recorded responses were then replayed through
the real client, capture, cache, and graph: one import, an idempotent second
tick, and the walk from a session to its pull request and review.

On 2026-12-01 the built commands were run against `api.bitbucket.org` with a
scoped Atlassian API token and account email (HTTP Basic), in a sandboxed
install: `login` verified and stored the credential, a named `backfill` of the
private test repository imported 13 rows in 9 requests, two further `sync` runs
appended nothing, and a session recorded on a commit of the pull request walked
to the pull request and its approval. An unscoped Atlassian API token was
rejected with 401, and the token used could not read a user account, which
`status` reports without failing.

Two things remain unobserved and need one manual run before release: a
workspace, project, or repository access token sent as Bearer, and behavior at
the rate limit.
