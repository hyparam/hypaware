# Slack

**Status:** Supported. **Where:** HypAware Cloud. An organization admin sets
it up in the dashboard. Nothing to install on your hosts.

HypAware Cloud can post your organization's news to one Slack channel: new
reports, new recommendations, and recommendations marked applied. The team
sees them where it already talks, without everyone needing the email.

## What gets posted

- **New reports.** One post for each report published to the organization,
  including its first. A report kept private, to the member who made it or to
  that member and the organization's admins, is never posted. After the first
  report, the post also lists the titles of the report's high-priority
  recommendations, or of one recommendation if none is marked high priority.
- **New recommendations.** One post for each recommendation published to the
  organization on its own, outside a report. A recommendation inside a report
  gets no post of its own.
- **Recommendation applied.** One post when someone marks a recommendation
  applied. The post's title carries the recommendation's ID, such as
  `Recommendation hyprec-w9bc1wsqg5 marked applied in acme`. When a report
  published to the organization marks recommendations applied, one post for that
  report says how many and gives the report's title, without their IDs. No post
  says who marked them. These are Slack only: there's no email for them.

Each post carries your organization's name, the report or recommendation
title, a line or a short list, and a link to the dashboard. Posts never include
session content, prompts, responses, or report or recommendation text. Once posted,
a message is held by Slack under your organization's agreement with Slack.

## Connect a channel

You need to be an organization admin, and able to add an app to your Slack
workspace. HypAware posts through a Slack incoming webhook, so you create a
small Slack app that can post to one channel and nothing else.

1. In the [HypAware Cloud dashboard](https://app.hypaware.ai/), open
   **Configuration**, then **Integrations**. Under **Slack**, choose
   **Connect Slack**.
2. Open [api.slack.com/apps](https://api.slack.com/apps), choose **Create New
   App**, then **Pick features**. Name the app (Slack shows the name on each
   post) and pick the workspace.
3. Search the scopes for `incoming-webhook` and add only that one. Choose
   **Continue** on the next page without adding anything.
4. Choose **Create and install**, pick the channel, and choose **Allow**. For
   a private channel, you need to be in it.
5. Slack then offers tokens and prompts. HypAware uses none of them. Choose
   **Go to app settings**, then **Incoming Webhooks**, and copy the URL that
   starts with `https://hooks.slack.com/services/`.
6. Paste it into **Webhook URL** in the dashboard. Optionally add a
   **Channel label**, such as `#eng`: Slack only shows the channel when you
   add the webhook, so the label is how the dashboard names it.
7. Choose **Connect**. HypAware posts a test message to the channel and saves
   the webhook only if Slack accepts it.

After you save, the dashboard never shows the full webhook URL again, only
the start of its workspace ID, its last four characters, and your label. HypAware only
ever sends to `hooks.slack.com`.

## Choose what posts

The **Org notifications** section of the **Notifications** page shows an
**Email** and a **Slack** column for **Reports**. The Slack column works once
Slack is connected. An admin can turn each channel on or off per row.

- **New reports** and **New recommendations** move to Slack by default: Slack
  on, member email off. The organization's first report still goes by email
  too. Turn email back on in the same row to send both.
- **Recommendation applied** is on by default and posts to Slack only.
- Members who set their own email switches keep them. See
  [Notifications](../NOTIFICATIONS.md#turn-your-own-email-on-or-off).
- Admin alerts (new collector, collector stopped reporting, usage spike) stay
  email only.

## Test, replace, or remove

On the **Slack** card under **Integrations**:

- **Send test** posts a test message to the connected channel.
- **Replace** takes a new webhook URL. To move to another channel, create a
  webhook for that channel and replace the old one.
- **Remove** stops all posts. Reports and new recommendations follow the email
  settings again.

## When Slack stops working

If Slack refuses a post because the connection is broken, for example the app
was removed from the workspace or the channel was deleted or archived, the
card shows **Not working** and how long ago it started. Admins get an email saying the Slack connection broke, with a
link to fix it.

While it's broken, notifications that would have gone to Slack go by email
instead, unless an admin turned email off for that row. **Recommendation
applied** has no email, so those posts are skipped. Replace the webhook to
fix it.

A post Slack never accepts during an outage (timeouts, rate limits, server
errors) is dropped after retries. It isn't sent by email, and no admin is
emailed.

## Questions

**I don't see Slack under Integrations.** Integrations are on for every
organization by default. If you don't see **Integrations** under
**Configuration**, [contact us](https://hypaware.ai/contact).

**A report was published and nothing posted.** Check that the report is
public: a report marked **For you and your admins** or **Only you** is never
posted. Then check that **Slack** is on for **New reports** under
**Org notifications**.

See also: [Notifications](../NOTIFICATIONS.md),
[GitHub](github.md#link-github-to-your-organization), and the
[privacy policy](https://hypaware.ai/privacy).
