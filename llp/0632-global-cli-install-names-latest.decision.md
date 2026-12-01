# LLP 0632: The global CLI install names the latest tag

**Type:** Decision
**Status:** Draft
**Systems:** Onboarding, Daemon
**Author:** Kenny / HypForge
**Date:** 2026-12-01
**Extends:** LLP 0405 (#command: the unversioned install command)
**Related:** LLP 0404

> Setup and daemon install run `npm install -g hypaware@latest`, and every
> hint that names the global install says the same command. The version is
> still resolved by npm and still not pinned to the running CLI.

## Why the bare name is not enough {#old-node}

npm installs the newest release whose `engines` accepts the running Node
when a command names a package without a version. HypAware 1.15 and later
need Node 22.12, so on an older Node `npm install -g hypaware` silently
installs 1.14.0. When setup runs from an npx cache on such a Node, that
1.14.0 becomes the binary the background service records, older than the
CLI that ran setup.

Naming the `latest` tag skips that fallback. npm installs the current
release and prints an engine warning. On Node 22.12 or later both commands
install the same release.

## Decision {#command}

- `ensureDurableBin` offers and runs `npm install -g <name>@latest`, and
  its progress messages and repair advice name the same command.
- The hints that name the global install say `hypaware@latest` too: the
  PATH advice, the `hyp update` refusal for an npx or project install, and
  the Claude adapter's ephemeral hook warning.
- Self-update is unchanged: it installs an exact `<name>@<version>`
  (LLP 0309).

This changes no CPU or memory bounds.
