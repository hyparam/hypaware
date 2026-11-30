# Add decision context to a pull request

In this tutorial, you’ll install the HypAware GitHub Action, run it on one test PR, and review the result. A successful run puts a short, cited **Decision context from HypAware** section above the existing PR description.

## Before you start

- Pick a private GitHub test repository where you can configure Actions secrets and merge changes into the default branch.
- Use a HypAware organization that records sessions from your development agent. For the test, make a small change on a new branch in the same repository, with one clear request that explains why you want the change.
- Use only approved test data. The Action sends selected chat messages and PR changes to OpenAI. Anyone who can read the PR can see the generated summary; opening a citation requires access to the HypAware recording.

## 1. Add the repository secrets

In GitHub, open **Settings → Secrets and variables → Actions**. Add these repository secrets:

| Secret | Value |
| --- | --- |
| `HYP_PR_CONTEXT_TOKEN` | A [query-scoped HypAware agent token](../MCP.md#mint-an-agent-token) for the organization that records the test session. |
| `OPENAI_API_KEY` | An OpenAI API key approved for this repository. |

The Action uses `gpt-5-mini` by default. To use a different compatible model, set the repository variable `HYP_PR_CONTEXT_MODEL`.

## 2. Install the workflow on the default branch

From the root of your test repository, download the workflow and both scripts from the same revision:

```sh
src=https://raw.githubusercontent.com/hyparam/hypaware/07cdafd387e82ef94e8e993a7a1b7e14497e6958/.github
curl -fsSL --fail-early --create-dirs \
  -o .github/workflows/pr-context.yml "$src/workflows/pr-context.yml" \
  -o .github/hypaware-pr-context/discovery.mjs "$src/hypaware-pr-context/discovery.mjs" \
  -o .github/hypaware-pr-context/describe.mjs "$src/hypaware-pr-context/describe.mjs"
```

Review the files, then commit them and merge them into the default branch. The workflow requests read access to repository contents and write access to pull requests so it can update the description.

## 3. Run the Action on one test PR

1. In a recorded agent session on a new branch, ask for a small change and explain why. For example: “Add an example export command to the README so new users can try it without guessing the arguments.”
2. From the same recorded session, push the named branch explicitly (for example, `git push -u origin pr-context-tutorial`). Open a PR in the same repository titled **Add an example export command to the README**. Write an ordinary description and confirm the session is visible in HypAware.
3. In GitHub, open **Actions → PR decision context**. If opening the PR already started a run, inspect it. Otherwise, select **Run workflow**, choose the default branch, enter the open PR’s number, and run it.

## 4. Verify the result

On the PR’s **Conversation** tab, look for **Decision context from HypAware** above your original description. Open a citation and check that it supports the reason for this specific PR. Compare any stated decisions with the diff. If the generated text explains a different task or reveals information that doesn’t belong in the PR, remove it and leave your own description in place.

For a public example of the finished result, see [HypAware PR #2916](https://github.com/hyparam/hypaware/pull/2916) and its [reviewed evidence excerpts](https://github.com/hyparam/hypaware/blob/a2cdf78a7c731a8e307442e407ea6ed933ad8609/.github/pr-decision-demo/evidence.json). That example used a separate demo workflow; use it to see what the result looks like.

## If no section appears

Open the run summary and the **Update cited PR context** step. A green run can still mean there was not enough evidence to write a section.

- **No session matched:** Verify that HypAware received the recording and that the session belongs to the PR’s repository and branch. Run the workflow manually once the recording is visible.
- **A session matched but no request was found:** Check that the recording includes a clear request that matches the PR title. For this tutorial, use a fresh session and an explicit branch push. If the evidence is ambiguous, keep the author’s description without generated context.
- **Missing credentials:** Check the two repository secret names and verify that the HypAware token is still valid and has query access.

## Run automatically on future PRs

The installed workflow can also run when a PR opens, reopens, or receives a new commit. That uses [GitHub’s `pull_request_target` event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target), subject to your repository and organization policies. [GitHub’s default protection for affected public repositories](https://github.blog/changelog/2026-09-17-workflow-execution-protections-in-github-actions-generally-available/) can block this event. If automatic runs aren’t allowed, keep using the manual run from the default branch.
