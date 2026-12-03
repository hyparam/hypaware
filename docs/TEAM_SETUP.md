# Connect to HypAware Cloud and your team

Get an organization in HypAware Cloud, then set up each host to join it. A host is any machine the collector runs on: a laptop, a build box, a remote agent's box.

## Get an organization

You can sign in to HypAware Cloud and sync your own hosts without setting
up a team.

For a team, [contact us](https://hypaware.ai/contact?utm_medium=docs) to set up
an organization for your email domain. Teammates join automatically when they
sign in with a verified email address from that domain.

## Connect a host

[Install HypAware](CLI.md#install-hypaware), then select **Sync to the cloud**
in `hyp setup`. If you already configured local capture, either run `hyp setup`
and switch to Cloud collection, or run `hyp remote login` to enroll without
repeating the client choices.

## Follow the prompts

The setup guides you through the remaining steps and reports what it is
doing at each one:

1. **Sign in.** A browser window opens for sign-in with your work email.
   This completes enrollment: your organization is identified from your
   email address, so there are no codes or keys to enter.
2. **Set up recording.** **Record and sync everything** accepts the default
   client and folder choices. Setup names the clients, explains what will be
   recorded and shared, and continues. **Customize** lets you change those
   choices on the screens below. Later prompts can still ask about importing
   history, uploading now, GitHub sign-in, or trying a skill.

### If you choose Customize

Two main screens let you choose clients and folder handling. Enter accepts the
selected answer. Depending on the client choices, setup can also ask for consent
to import existing history.

1. **Choose what to collect and sync.** A checklist of AI clients. Clients your
   team manages are selected and locked. On a first run, detected clients are
   preselected; reconfiguration starts from your saved choices. A checked client
   is recorded here *and* shared with HypAware Cloud. Completing setup clears any
   standing `hyp privacy client <name> local-only` for the clients on it;
   canceling before setup commits preserves those settings.
   `hyp privacy client` changes them afterward.
2. **Choose how new folders are handled.** Whether recording in a project
   you have not worked in before syncs without asking, or collects nothing
   until you answer for that folder. This is a standing preference;
   `hyp privacy folders` changes it later.

### After the questions

Both answers arrive here, so this applies whichever one you gave.

Setup installs the components, imports eligible history, and offers to upload
recordings. Review the first-sync behavior below before accepting that prompt.

## Review before the first upload

> **Caution:** Setup asks `Upload now? [Y/n]`. Choose **n** to review your recordings first.
> Pressing Enter chooses Yes and uploads them immediately.

On your first browser sign-in, HypAware normally pauses uploads until 11:59pm
local time. If fewer than four hours remain, it waits until 11:59pm the next day.
Check `hyp status` to confirm that uploads are paused and see the deadline.

Before that deadline, ask Claude Code or Codex to run the `hypaware-privacy`
skill. It helps you review recordings and choose which folders to keep private.
See [privacy review](./PRIVACY.md#review-before-the-first-cloud-sync).

When you are ready, run `hyp sync` to upload. Otherwise, uploads start when the
pause expires.

An AI agent working in a terminal on this host can also run `hyp sync` and end
the pause, so ask your agent not to run it until you have reviewed. After an
early upload, `hyp status` shows when the pause ended and who ended it, as far
as HypAware can tell: a recognized AI agent, your organization's setting, or
`unknown`. It cannot show whether a person approved the upload.

This review period applies to first-time browser sign-in. Signing in again or
using `hyp join` with a token does not pause uploads. An organization can turn
this review period off by setting `"first_sync_hold": false` in its config.
People then get no time to review before their first upload: a machine uploads
once it receives that config, even if it is already paused. If your
organization turns it off, or for unattended installs, set privacy controls
before connecting; see [headless setup](integrations/ci-and-headless.md).

## Verify the setup

<!-- agent: Run hyp status and tell me whether recording is active, what is shared with my team versus kept local, and whether a first-sync deadline is pending. -->
```sh
hyp status
```

This reports whether recording is active, what is shared with your team
versus kept on your host, and any pending first-sync deadline. To disconnect
from Cloud while retaining local capture, use [disconnect a host](#disconnect-a-host).

## Send recordings now

Sync runs on a schedule. To inspect the destinations and exclusions before
sending eligible recordings now:

```sh
hyp sync --dry-run
hyp sync
```

Local-only and ignored data remain excluded. While the first-sync review hold
is open, `hyp sync` asks for confirmation, and a confirmed all-destination sync
releases the hold early.
For replaying previously withheld history, or every client's retained history
after this host joins a different organization, see the
[sync reference](CLI_REFERENCE.md#hyp-sync).

<!-- @ref LLP 0471#manual-work: manual progress belongs to one awaited destination at a time -->
The command sends to selected destinations one at a time and waits for each
result. Cloud upload progress counts acknowledged rows; `Finishing` can still
mean HypAware is saving export progress locally. Read each destination's final
result before ending the process. A partial result can leave work to retry;
the exit code alone does not prove every destination finished.

<!-- @ref LLP 0471#daemon-work: scheduled destinations and daemon health work progress independently -->
Scheduled exports run independently by destination. A slow Cloud upload does
not make the local file export wait for it, or hold up recording recovery
sweeps and status updates. Repeated schedule fires for a busy destination
request one follow-up run rather than building a queue of exports.

For timeouts, unresolved warnings and retained error history, see
[export troubleshooting](TROUBLESHOOTING.md#an-export-or-team-sync-is-missing).

## Collectors and who owns them

Each enrolled HypAware install is a collector, with its own collector ID: the
`gateway_id` column on every synced row, shown as **Collector ID** in the
dashboard. One host can run several collectors: a different person who signs
in on the same machine gets a collector of their own.

Every row a collector uploads belongs to the collector's owner:

- Signed in with `hyp remote login`, or with **Sync to the cloud** in
  `hyp setup`: the person who signed in.
- Joined with a CI enrollment token from `hyp remote mint`: the person who
  minted it.
- Joined with a service-account token (`hsa_`): the service account, not a
  person.
- Joined with a bootstrap token from Hyparam: no owner, unless Hyparam has
  assigned the collector to a member.

Every member of the organization can read the `collectors` dataset, whatever
the sharing setting: each collector's owner email, host name, labels, the
managed configuration it last pulled, the ID of the token it joined with (never
the token itself), and whether it was revoked. Revoked collectors stay listed, and so do the collectors of people
who were removed from the organization, with the person's email if it was
recorded on the collector before they left. A collector with no person as its
owner has no email. To find one person's rows, see
[queries](QUERYING.md#find-one-persons-rows).

A collector signed in as a person should collect only that person's work.
Traffic that reaches its AI gateway or OpenTelemetry listener from other
people is attributed to the signed-in person, so `hyp status` warns when either
listener is bound beyond this machine (see
[troubleshooting](TROUBLESHOOTING.md#a-collector-listens-beyond-this-machine)).
For a shared collector, join with a service-account token instead (see
[CI and headless deployment](integrations/ci-and-headless.md#collect-as-an-organization-service-account)).
On a machine with several user accounts, the other accounts can also reach a
listener bound to `127.0.0.1`, and their traffic is attributed to the
collector's owner.

## Manage remote access

```sh
hyp remote list
hyp remote login <target> --no-forward
```

`--no-forward` grants query access without enrolling this host for sync.
Use `hyp remote add` to configure
another target; see the [remote reference](CLI_REFERENCE.md#manage-remote-query-targets)
for its URL and credential options. For remote searches and SQL, see
[queries](QUERYING.md#query-a-remote-target).

## Disconnect a host

```sh
hyp leave
```

This stops Cloud sync and configuration pull, reverses organization-managed
client attaches, and removes the sync credential. Local configuration,
recordings, the background service, and remote query sign-ins remain. Use
`hyp remote remove <name>` separately to remove a query target and its stored
sign-in. For deletion, see
[privacy](PRIVACY.md#deleting-what-was-already-recorded); for uninstall, see
[setup](CLI.md#uninstall).
