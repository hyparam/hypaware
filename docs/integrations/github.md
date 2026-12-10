# GitHub

**Status:** Supported. **Plugin:** `@hypaware/github`. Optional. Record it from
each member's host with the CLI, or [link it to your whole organization](#link-github-to-your-organization)
in HypAware Cloud.

The GitHub integration records repository activity alongside your AI sessions,
so a query can connect a session to the pull request, commit, or review it led
to. It captures structural metadata for issues, pull requests, commits, files,
reviews, and comments and projects it into the activity graph. Their content
remains on GitHub.

## Connect GitHub

Run this command to enable collection and sign in:

```sh
hyp github connect
```

The command shows a code and opens GitHub in your browser. Enter the code
there to sign in. With `--no-browser`, the command prints the URL and code for
you to open. It saves the local settings and restarts a running service daemon
after sign-in. Interactive `hyp setup` also offers to connect GitHub during
onboarding.

If your organization manages GitHub collection, connect uses its settings. If
it turns GitHub or the context graph off, connect makes no change and asks you
to contact your administrator.

Sign in again or check access at any time:

```sh
hyp github login
hyp github status
```

HypAware only needs read access, but GitHub has no read-only option, so
sign-in asks for the `repo` scope: read and write access to all your
repositories. HypAware uses it only to read metadata. By default, it polls the
repositories it has seen in your recorded sessions.

## Import existing activity

```sh
hyp github backfill owner/repo
hyp github sync
```

`hyp github backfill` imports history for the named repositories, or for the
configured selection when you name none. `hyp github sync` runs one poll now.
See the [GitHub reference](../CLI_REFERENCE.md#collect-github-activity) for
authentication and import behavior.

## Link GitHub to your organization

**Where:** HypAware Cloud. An organization admin sets it up in the dashboard.

The steps above record GitHub from each member's own host, with that
member's sign-in. An admin can also link GitHub to the whole organization
through the HypAware GitHub App. HypAware Cloud then reads GitHub itself,
about once an hour, so the organization's activity graph covers the
repositories even when nobody's host is polling them. Both kinds of rows land
in the same place, and duplicates are dropped.

The app records the same metadata as the CLI: issues, pull requests,
commits, files, reviews, and comments, linked to sessions. Its access is
read-only on repositories, plus read access to organization membership, which
it uses to check that you own the account you link.

1. In the [HypAware Cloud dashboard](https://app.hypaware.ai/), open
   **Configuration**, then **Integrations**. Under **GitHub**, choose
   **Connect GitHub**.
2. GitHub opens. Install the HypAware app on the account or organization you
   want to link, and pick all repositories or a selection.
3. GitHub sends you back to the dashboard, which lists the linked account.

You need to be an admin of the HypAware organization and an owner of the
GitHub account you link. If you aren't the GitHub owner, ask one to join the
HypAware organization as an admin and connect it.

- **Narrow the repositories.** Each linked account shows **All granted
  repos** by default. Choose **Edit repos** to list repositories, one `owner/repo` per line.
  The list only narrows what the installation grants: a repository GitHub
  doesn't grant is never read.
- **One GitHub account, several organizations.** The same installation can be
  linked to more than one HypAware organization, each with its own repository
  list. A new link imports history for its repositories.
- **Unlink.** **Unlink** stops reading at once. Rows already captured stay.
  Uninstalling or suspending the app on GitHub also stops reading, but the
  link stays listed as **Inactive**, and unsuspending the app resumes reading
  by itself.

If GitHub stops giving the app access, the link shows as **Inactive** with
the reason, and reading stops until it's fixed. Integrations are on for every organization by default; if you
don't see **Integrations** under **Configuration**,
[contact us](https://hypaware.ai/contact).

## Use the recorded context

Install the GitHub Action to give reviewers a cited introduction on every PR. [Add decision context to every pull request](../workflows/pr-context.md)
