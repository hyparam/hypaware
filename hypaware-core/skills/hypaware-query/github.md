# GitHub enrichment: AI sessions joined to code review

Read this for questions that span both AI activity and code collaboration (sessions to PRs, agents to reviewers, work to repos). For a question on one side only, the base graph or plain message SQL is enough.

The base graph comes from `ai_gateway_messages` and exists on every install. A host with the optional `@hypaware/github` source also captures repo, commit, PR, issue, and review events and projects them into the same `node` / `edge` tables.

## Caveats first, so you do not query nodes that are not there

- **The source is optional.** `@hypaware/github` must be listed in `plugins[]` on the host you query. An empty GitHub result usually means the source is not configured there, capture has not run, or the graph has not been re-projected since capture.
- **Capture follows session evidence by default.** `inventory = "session_repos"` captures the repositories that appear as `git_remote` on export-eligible message rows. `inventory = "all_visible"` captures every repository the GitHub identity can see. The source's `ignore` list excludes repositories in both modes.
- **Withheld sessions add no repositories.** A session that is ignored, `local-only`, or opted out does not trigger GitHub capture, and a repository with no remaining permitted evidence stops being polled. `.hypignore` applies to a session's directory, so it is not a way to exclude a repository: the source's `ignore` list is, and `all_visible` can capture repositories no directory rule reaches. Neither removes rows already captured or already forwarded to the cloud.
- **`Actor` is a GitHub login.** It is whoever authored the commit or opened the PR, which can differ from the `user_id` that ran the agent.
- **A remote graph is projected on the server.** A read-only query token cannot project, so on a stale central graph recent PRs and reviews are missing.
- **`node` and `edge` settle independently.** A graph can briefly show fresh nodes joined by stale edges. If a cross-domain join returns implausibly few rows against fresh-looking nodes, the `edge` dataset may not have settled yet.

## What it adds

- **Nodes:** `Actor` (login), `Issue`, `PullRequest`, `Review`, plus enriched `Repo` / `Commit` / `File`.
- **Edges:** `authored` (Actor->Commit), `opened` and `commented` (Actor->Issue | PullRequest), `submitted` (Actor->Review), `on` (Review->PullRequest), `references` (PullRequest->Commit), `touched` (Commit->File and PullRequest->File), `in` (Commit | File | Issue | PullRequest->Repo).

## Why the join works

`Repo`, `Commit`, and `File` use shared, content-addressed natural keys, so a node minted from a session's git context and the same node minted by the GitHub source have one id. The commit a session sat on (`Session -at-> Commit`) is the same node GitHub reaches through `PullRequest -references-> Commit` and `Actor -authored-> Commit`. Useful walks:

- **AI work to the PR that shipped it:** `Session -at-> Commit <-references- PullRequest`
- **AI work to who reviewed it:** continue `PullRequest <-on- Review <-submitted- Actor`
- **Coverage:** the repos and PRs an agent's work reached
- **Reverse:** start from a `PullRequest` or `Repo` and walk inbound to every AI session that touched it

```bash
# Sessions whose HEAD commit is referenced by a PR (AI work that reached code review).
# No --refresh with --remote: the server owns its freshness.
hyp sql "select distinct s.natural_key session
  from edge a join node s on a.src_id = s.node_id
  join edge r on r.dst_id = a.dst_id and r.edge_type = 'references'
  where a.edge_type = 'at'" --remote HYP_CENTRAL

# From a PR, walk out to its reviews, actors, and referenced commits.
hyp query graph owner/repo#123 --type PullRequest --depth 2 --direction both --remote HYP_CENTRAL
```

As in [graph.md](graph.md), resolve seed node IDs first and inline them as literals.

## Bitbucket Cloud

The optional `@hypaware/bitbucket` source projects Bitbucket Cloud activity into the same `node` / `edge` tables with the same node and edge types, so every walk above works for a Bitbucket repository. Its raw rows are in `bitbucket_events`. What differs:

- **Keys carry the host.** `Repo` is `bitbucket.org/workspace/repo`, `File` is `bitbucket.org/workspace/repo:path`, and `PullRequest` is `bitbucket.org/workspace/repo#id`. A bare `owner/repo` key is always GitHub. `Commit` is the bare sha on both, so a commit mirrored to both forges is one node.
- **`Actor` is `bitbucket:<account uuid>`** with the nickname as its label. A GitHub login for the same person is a separate node.
- **A `Review` is a participant's standing verdict** (`APPROVED` or `CHANGES_REQUESTED`), one per reviewer and verdict, not one per review event.
- **There are no `Issue` nodes.** The Bitbucket issue tracker is not collected. Only the default branch's commits and each pull request's commits are captured.
- **Capture follows session evidence only.** There is no `all_visible` mode; the `ignore` list and withholding work as above.

```bash
hyp graph neighbors bitbucket.org/workspace/repo#123 --type PullRequest --depth 2 --direction both
```
