# Notifications

HypAware Cloud emails your organization when something happens: a report is
published, a host connects or goes quiet, someone joins. It can also post
reports and recommendations to a [Slack channel](integrations/slack.md). This
page covers what gets sent, who gets it, and how to turn it off. The choices
are set on the **Notifications** page of the
[HypAware Cloud dashboard](https://app.hypaware.ai/). Slack itself is
connected under **Configuration**, then **Integrations**.

A host is any machine the collector runs on.

## What you get

**Reports.** When a report is published to your organization, every member
gets an email. That includes reports HypAware Cloud generates and reports a
member publishes from the CLI or their coding agent with
[`hyp report publish`](REPORTS.md#publish-a-report). The organization's first
report gets its own email. A report kept private, to the member who made it or
to that member and the organization's admins, is never announced, not even to
them.

**Recommendations.** When a recommendation is published on its own, outside a
report, every member gets an email. That includes one a member publishes with
[`hyp recommendation publish`](CLI_REFERENCE.md#hyp-recommendation-publish).
A recommendation inside a report gets no email of its own.

**Your own hosts and invites.** You get an email when a host you set up first
connects, when none of your hosts has connected a day after you joined, when
you haven't signed in and your hosts haven't reported for two weeks, and when
someone you invited joins.

**Admin alerts.** Admins get an email when a new host first reports to the
organization, when a host that was reporting goes quiet, and when the
organization's model usage jumps well above its usual level.

**Always sent.** These can't be turned off: invitations, sign-in links, the
welcome email, the new-member notice to admins, and the notice to admins when
something they connected stops working.

Emails name your organization, report and recommendation titles, host names
and counts, and link to the dashboard. They never include session content,
prompts, responses, or report or recommendation text.

## Turn your own email on or off

Open **Notifications**, then **Your email**. Each switch shows whether you set
it yourself or are following the organization default. **Use default** puts it
back.

- Your choices apply to your email address in every organization you belong
  to.
- Recommendation email has its own switch, **New recommendations**, apart
  from report email.
- Your choice wins over the organization's in both directions. If an admin has
  turned report email off, you can still turn it on for yourself, and the other
  way around.
- The unsubscribe link at the bottom of an email turns off that one kind of
  email, the same as flipping its switch.

## Set what the organization sends (admins)

Open **Notifications**, then **Org notifications**. Changes apply to everyone
in the organization.

- **Reports:** turn email for **New reports** and **New recommendations** on
  or off. **New reports** covers the organization's first report too.
  It's on by default. Members who set their own report email keep their
  choice.
- **Admin alerts:** turn **New collector**, **Collector stopped reporting** and
  **Usage spike** on or off for every admin. They're on by default.

### With Slack connected

**Reports** has an **Email** and a **Slack** column. The Slack column works
once an admin [connects Slack](integrations/slack.md).

- **New reports** and **New recommendations** post to Slack instead of
  emailing members, unless an admin turns email back on. The first report
  goes to both.
- **Recommendation applied** posts to Slack when someone marks a
  recommendation applied. It has no email.
- If the Slack connection breaks (the app removed, or the channel deleted or
  archived), posts go by email until it's fixed. A post Slack never accepts
  during an outage (timeouts, rate limits, server errors) is dropped after
  retries, not sent by email, with no admin email. See
  [When Slack stops working](integrations/slack.md#when-slack-stops-working).

## Questions

**I published a report and nobody got an email.** Check that it's public: a
report marked **For you and your admins** or **Only you** is never announced.
Then check **Org notifications**: an admin may have turned report email off, or
Slack may be connected and getting the report instead.

**I never get report emails.** Check **Your email** on the Notifications page.
If it says the organization doesn't email reports, ask an admin, or turn report
email on for yourself.

See also: [Slack](integrations/slack.md), [Reports](REPORTS.md), [Privacy controls](PRIVACY.md), and the
[privacy policy](https://hypaware.ai/privacy).
