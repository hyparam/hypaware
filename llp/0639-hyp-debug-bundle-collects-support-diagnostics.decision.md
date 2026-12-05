# LLP 0639: `hyp debug bundle` collects support diagnostics in one file

**Type:** Decision
**Status:** Draft
**Systems:** CLI, Observability
**Author:** Kenny / Claude
**Date:** 2026-12-04
**Related:** LLP 0393 (#contract: the finite command vocabulary), LLP 0503 (#export-seam: the shared secret rules), LLP 0638 (the CLI log this bundle carries)

## Context {#context}

During a customer onboarding call a slow import could not be diagnosed
because there was no way to collect diagnostics from the customer's machine.
The useful pieces already exist (the daemon log, the CLI log of LLP 0638,
`hyp status --json`, the plugin list, the config), but gathering them by
hand means walking someone through paths under `~/.hyp`, and any of them can
hold a secret.

## Decision

### One command, one file {#command}

`hyp debug bundle [--out <path>]` writes one gzipped JSON file,
`hyp-debug-<timestamp>.json.gz` in the current directory by default, and
prints its path and size. Before collecting it prints one line naming what
is included and that no conversation content is. Node ships no tar or zip
writer and the repo takes no new dependency, so the archive is a JSON object
mapping file names to text, gzipped with `node:zlib`; `gunzip` opens it.

`debug` is a group with this one member, so later support tooling has a home
without reviving the `dev` group LLP 0613 retired.

### Contents are an allowlist {#contents}

The bundle holds exactly these, each read from a fixed path, never from a
directory walk:

- `environment.json`: hyp version, Node version, platform, arch, OS release.
- `status.json`: `hyp status --json`, produced in-process by the status
  command itself.
- `plugins.json`: `hyp plugin list --json`, produced the same way.
- `config.json`: the local config with every value under a key that looks
  like a secret (token, secret, key, password, credential, plus the shared
  `CREDENTIAL_KEYS`) replaced by `[REDACTED]`, URL userinfo masked, and the
  shared secret rules applied to the rest.
- `logs/cli.log`, `logs/cli.log.1`, `logs/daemon.log`, and the processing
  daemon's `processing/logs/daemon.log`, each when present and capped to its
  last 10 MB.

Every text entry also passes through `redactSecretText`. Because the list is
closed, remote credentials, the kernel credentials file, TLS keys,
transcripts, cache data and recorded conversation content are never
included: no rule has to exclude them.

A missing file is left out; a section that cannot be produced records its
error. A broken install is when a bundle is most needed.

### Telemetry {#telemetry}

`debug bundle` joins the finite command vocabulary of LLP 0393 #contract.
