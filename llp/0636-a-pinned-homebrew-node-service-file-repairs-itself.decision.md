# LLP 0636: A service file that pins a versioned Homebrew node repairs itself

**Type:** Decision
**Status:** Draft
**Systems:** Daemon, CLI
**Author:** HypForge
**Date:** 2026-12-04
**Extends:** LLP 0017 (#install-global-package-then-service-manager: the service names paths that survive an update, now also for files already written; #reinstall-waits-for-launchd-release: the repair reloads the job the same way)
**Related:** LLP 0309 (#config-key: `auto_update` is the switch), LLP 0621 (#front-door: only the owning copy runs it), LLP 0181 (service-manager calls refuse to run under the test runner)
**Tracker:** hyparam/hypaware#3079

> Hosts installed before #3082 have a service file whose first program is
> `<prefix>/Cellar/node/<version>/bin/node`. `brew upgrade node` deletes that
> directory, and the daemon never starts again. #3082 fixed new installs only.
> Now any `hyp` process notices such a file at most once an hour and starts a
> detached repair that rewrites that one path, reloads the job once, and puts
> the old file back if the reload fails.

## Context {#context}

- **launchd and systemd respawn from the job they loaded, not from the file.** So a rewritten file does nothing until the next bootstrap: the next `hyp daemon install`, a reboot or a login.
- **The daemon cannot boot out its own job:** bootout ends the job's processes, the caller included. So the repair has to run from outside the job.
- **On a host with Claude attached, the hooks run `hyp` many times a day** with nobody typing anything. That is the "users do nothing" path.

## Decision {#decision}

### The check: any hyp process, at most once an hour {#check}

- **The gate:** every `hyp` process, after the LLP 0621 hand-off, stats one marker, `<stateRoot>/run/service-repair-next`.
  - Its mtime is when the next check may run.
  - While that is in the future, the process does nothing more.
  - When it is due, the process moves it an hour ahead, then reads its own service file's first program.
- **Exempt:** Windows, `hyp daemon run` (inside the job), the service verbs (`install`, `uninstall`, `start`, `stop`, `restart`), and any `--dry-run`, which promises to change nothing.
- **No service, no write:** when a check is due and no service file exists, the process writes nothing and answers no. A fresh HOME, or a setup preview, is left exactly as it was. The cost there is two `stat`s.
- **When it repairs:** only when that first program is a versioned Homebrew node does it spawn the detached `hyp daemon install --repair-pinned-node` and return at once. A hook never waits on launchctl.

### The file must be ours, byte for byte {#ours}

- **The match:** the repair parses the file, renders it again with `buildPlist` or `buildUnit` from what it parsed, and requires the same bytes in one of the two shapes this repo has written: the current one, and the one before v1.35.0 (#1707), which put `--foreground` after `daemon run`.
- **A miss stops the repair:** a hand edit, another label, a key we never write, or any other argument list is a miss (`not_ours`).
- **The written shape:** the rewrite is always in the current shape.

### The new node: the same formula, at its current version {#choose}

- **If the old path still exists,** the new one is `stableNodePath(old)`: the formula's `opt` link or `<prefix>/bin/node`, only while it resolves to that very binary.
- **If the old path is gone,** the new one is the formula's `opt` link when it exists, else `<prefix>/bin/node` when it resolves into the same formula's Cellar.
- **Otherwise** nothing is written (`no_stable_node`).

### Prove the reload is possible before the bootout {#session}

- **macOS:** `launchctl managername` must say `Aqua`, and `launchctl print gui/<uid>/<label>` must answer.
- **Linux:** `systemctl --user show-environment` must succeed, and the unit must be loaded and not inactive.
- **Why:** a hook run outside the user's session (Claude Code over SSH) could boot the job out and then fail to bootstrap it, or the rollback, again.

### The repair {#repair}

- **The steps:** in the detached run, behind an exclusive lock that a dead run gives up after ten minutes:
  1. re-check;
  2. keep the old file as `<stateRoot>/run/<name>.pre-repair`, next to the lock, never beside the service file (a job definition with the same Label in `~/Library/LaunchAgents` is where launchd and the background-items list look);
  3. reload through the same `installLaunchAgent` / `installSystemdUnit` that `hyp daemon install` uses, with only the node changed: bootout, wait for release, bootstrap with the EIO retries, kickstart, wait for a pid; or write, daemon-reload, enable, restart and wait for a pid.
- **The restart:** the daemon restarts once.
- **After a success:** the first program is no longer a versioned path, so the check never fires again.

### Rollback {#rollback}

- **When the reload fails,** the repair installs the old file again verbatim (the installers take an exact `content` for this, since the old shape may be one `buildPlist` no longer renders) and loads it.
- **On a host that was already broken,** the restored file does not start either. The host is left exactly as it was, and status keeps advising `hyp daemon install`.
- **A failure waits a day** before the next look.

### Consent and the switch {#consent}

- **Where it runs:** only where `auto_update` is on. It is off if either the daemon's cached flag or the `--config` file the service names says `false`, and on by default. The cache alone would not do: the daemon rewrites it only when it starts or reloads, so a config edit stays unseen, and on a host whose daemon cannot start, this repair's own case, it never catches up. This is the key that already lets HypAware change its own install unasked. `"auto_update": false` in the config turns the repair off at once.
- **No new config key.**
- **Only a global install repairs.** A source checkout or an `npx` run skips with `not_global_install`, as the self-update lane skips them.

### What a person sees {#visible}

- **Interactive:** nothing.
- **For a day after a repair,** `hyp status` prints, under the self-update line, "repaired the service file: it named a versioned Node path (from -> to); the old file is kept at <backup>", and `--json` carries `self_update.service_repair`.
- **Logged, in the daemon log:**
  - `daemon.service_repair_check` (recognized, pinned, shape) and `daemon.service_repair_decision` (from, to);
  - `daemon.service_repair_skipped` (reason);
  - `daemon.service_repair_reload`, then `daemon.service_repaired` (from, to, shape, backup);
  - `daemon.service_repair_failed` (`error_kind`, `step`, launchd's or systemd's message clipped to 300 characters);
  - `daemon.service_repair_restored` (`daemon_running`, `file_restored`, `error_kind` when the rollback did not start).

## Decisions the design text did not state {#design-differences}

These six come from building the design Phil approved on 2026-12-04, which said "checks at most once an hour".

1. **A `no_session` skip keeps the hourly cadence.**
   - The design's sentence "leave the hourly marker unset" would have started a detached process on every hook of a host used only over SSH: every prompt and tool call.
   - Instead, the next check is an hour later, from whichever session runs `hyp` then.
2. **A job that is not loaded skips as `not_loaded`.** That is a job the user stopped, or one never bootstrapped. The design folded it into `no_session`. Either way nothing is written or started; the separate reason only makes the log say which.
3. **Permanent skips wait a day,** like failures: `not_ours`, `no_stable_node` and `auto_update_off`. A file that will not change by itself is not re-read every hour by a new process.
4. **Only a global install repairs** (#consent). This keeps a developer's source checkout, and a hermetic smoke booted from one, from rewriting the machine's real service file.
5. **A dry run, and a machine with no service file, never write the hourly marker** (#check). `hyp setup --dry-run` promises to change nothing, and the suite holds it to that.
6. **The old file is kept in the run dir, not beside the service file** (#repair). Phil was shown "keeps the old file beside it". A copy in `~/Library/LaunchAgents` is a second job definition with the same Label, in the directory launchd and macOS's background-items list read, and nothing says launchd skips a file without the `.plist` extension at login. The copy is still kept, and `hyp status` names where.

## Consequences {#consequences}

- **Cost when nothing is to be done:** one `stat` per `hyp` process (two where no service is installed), about 4 µs each, plus loading the small gate module, about 1 ms. Whole-process `hyp --version` time is unchanged within noise.
- **Cost once an hour:** loading the repair module (about 15 ms) and reading one small file. A process is spawned only while the host is pinned.
- **It reaches** every pinned host that still runs, once it auto-updates to the release carrying this, before its next `brew upgrade node`.
- **It cannot reach a host that is already broken:** its daemon is down, so it never gets the release. Those need a person to run `hyp daemon install`, which `hyp status` already names.
- **Out of scope:**
  - version managers (nvm, fnm, volta, asdf, mise), whose paths are not Cellar paths;
  - a system node;
  - Windows;
  - any file that fails the byte-for-byte rebuild.
- **Proof on real launchd:** the run on a real Mac is the acceptance, through the Mac mini recipe: a running pinned host, a broken one, an old-shape file, a hand-edited file, and a run over SSH.

## Testing {#testing}

`test/core/service-repair.test.js` covers:
- the gate (once, then an hour quiet; Windows, the daemon and the service verbs exempt);
- detection;
- recognition of both shapes and of hand edits, for plists and units;
- the choice of node;
- the repair: rewrite, backup, reload order, record and marker;
- the rollback, and the day's wait;
- `no_session` and `not_loaded` writing and booting out nothing;
- the off switch, a foreign file, a non-global install and a held lock;
- a systemd repair.

Each property was checked by mutation.
