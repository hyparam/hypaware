# Bitbucket

**Status:** Beta. **Plugin:** `@hypaware/bitbucket`. Optional, Bitbucket Cloud only.

The Bitbucket integration records repository activity alongside your AI
sessions, so a query can connect a session to the pull request, commit, or
approval it led to. It captures structural metadata for pull requests, commits,
files, approvals, and comments and projects it into the activity graph. Titles,
descriptions, comment text, and diffs remain on Bitbucket.

Bitbucket Data Center and the Bitbucket issue tracker are not collected.

## Connect Bitbucket

Run this command to enable collection and sign in:

```sh
hyp bitbucket connect --email you@example.com
```

The command asks for a token at a masked prompt. It saves the local settings
and restarts a running service daemon after sign-in. Re-run it to finish an
interrupted connection. `hyp setup` does not offer Bitbucket.
`hyp bitbucket connect` needs the first release after HypAware 1.59.0. On
HypAware 1.59.0 and earlier, add the plugin and its graph dependency to
`plugins[]` in your config:

```json
{ "name": "@hypaware/context-graph" },
{ "name": "@hypaware/bitbucket" }
```

Then store a credential and restart the daemon so it loads the plugin:

```sh
hyp bitbucket login --email you@example.com
hyp bitbucket status
hyp daemon restart
```

Bitbucket has no browser sign-in that HypAware can use, so you create the
token yourself:

- **An Atlassian API token** with Bitbucket read scopes for repositories and
  pull requests. Pass the Atlassian account email it belongs to with `--email`.
- **A workspace, project, or repository access token** with the same read
  scopes. Run `hyp bitbucket connect` with no email.

Create the Atlassian API token with scopes, for the Bitbucket app. Bitbucket
rejects an API token created without scopes with HTTP 401.

If your organization manages Bitbucket collection, connect uses its settings.
If it turns Bitbucket or the context graph off, connect makes no change and
asks you to contact your administrator.

Change the token or check access at any time:

```sh
hyp bitbucket login --email you@example.com
hyp bitbucket status
```

The token is checked with Bitbucket before it is saved, privately, in the
plugin's state directory. A running daemon picks up login and logout on its
next request. `hyp bitbucket logout` removes the stored credential; revoke the
token in Bitbucket or your Atlassian account to end its access.

Log out before you remove the plugin from `plugins[]`: once it is removed,
`hyp bitbucket logout` is no longer available. To remove a credential left
behind, add the plugin back and log out, or delete
`hypaware/plugins/@hypaware/bitbucket/auth/credentials.json` under your
HypAware home (`~/.hyp` by default).

For headless collection, set `BITBUCKET_API_TOKEN` (and `BITBUCKET_EMAIL` for
an API token) in the daemon environment. They override the stored login. The
`token_env` and `email_env` settings change those variable names; each must
start with `BITBUCKET_` or `ATLASSIAN_`.

## What it collects

By default HypAware polls the Bitbucket Cloud repositories it has seen in your
recorded sessions, once a day. Sessions marked local-only, opted out, or
ignored do not add a repository. To exclude one, list it in the plugin's
`ignore` setting as `workspace/repo`. `poll_interval` accepts durations from
`5m` up to `596h`.

## Import existing activity

```sh
hyp bitbucket backfill workspace/repo
hyp bitbucket sync
hyp sql "select event_type, repo, number, sha from bitbucket_events limit 20"
```

`hyp bitbucket backfill` imports history for the named repositories, or for the
repositories your sessions ran in when you name none. `hyp bitbucket sync` runs
one poll now. Right after login, `hyp bitbucket sync` has nothing to poll until
a recorded session has run in a Bitbucket checkout. To start sooner, name the
repository: `hyp bitbucket backfill workspace/repo`. Each run is bounded: a
large repository continues on later runs.
See the [Bitbucket reference](../CLI_REFERENCE.md#collect-bitbucket-activity)
for details.

## In the graph

Bitbucket repositories, files, and pull requests are keyed
`bitbucket.org/workspace/repo`, `bitbucket.org/workspace/repo:path`, and
`bitbucket.org/workspace/repo#id`. A session recorded in a Bitbucket checkout
lands on the same `Repo`, `Commit`, and `File` nodes the collector mints, so
`Session -at-> Commit <-references- PullRequest` works as it does for GitHub.
An approval or a request for changes is a `Review` on the pull request. An
`Actor` is a Bitbucket account, not the person who ran the agent.
