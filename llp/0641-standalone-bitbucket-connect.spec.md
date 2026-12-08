# LLP 0641: Connect Bitbucket outside onboarding

**Type:** Spec
**Status:** Draft
**Systems:** CLI, Config, Plugins, Sources
**Author:** Phil / Claude
**Date:** 2026-12-04
**Extends:** LLP 0629
**Related:** LLP 0031, LLP 0393, LLP 0411, LLP 0608, LLP 0615

## Connect {#connect}

`hyp bitbucket connect [--email <address>]` is the Bitbucket form of
LLP 0615#connect, and shares its implementation. It is an explicit opt-in
available before the collector is active. It enables Bitbucket and its context
graph dependency in local config, preserves existing configuration, and
respects central ownership through the guarded config write the GitHub and
Linear opt-ins use.

After saving, it invokes `hyp bitbucket login` through the in-process command
seam so the newly enabled plugins can activate. The one difference from GitHub
is the sign-in itself: LLP 0629#authentication rules out a browser flow, so the
login asks for a pasted token and there is no `--no-browser`. `--email` is
passed through to the login and nothing else is. The token is still never an
argument. The command name joins LLP 0393's finite product telemetry
vocabulary.

On successful sign-in, restart a running service daemon to load the settings.
An incomplete sign-in leaves the explicit opt-in saved and propagates the login
exit code. On retry, skip an identical config write, run sign-in, and restart
the service after success. If restart fails, report how to load the saved
settings manually.

A Bitbucket command whose plugin is not enabled names this command as the
repair, as GitHub's does.

## Setup {#setup}

This change adds no Bitbucket offer to `hyp setup` and no `--bitbucket` flag.
The onboarding offer of LLP 0411 stays GitHub only, as LLP 0629 left it.
