# LLP 0630: A machine id names the install; the computer name is its label

**Type:** Decision
**Status:** Draft
**Systems:** CLI, Onboarding, Sinks, Gateway
**Author:** Phil / Claude
**Date:** 2026-12-01
**Extends:** LLP 0061 (#d6: the host label stops being what the server matches a machine on, for a client that sends a machine id)
**Related:** LLP 0031 (#physical-layout: `identity.json` and the re-join guards), server LLP 0725 (the server half: how the id is matched), server LLP 0020 (#d6), server LLP 0008 (#policy-tokens)

> Machines kept showing up on the server as a brand new gateway after an
> update, a network change, or a re-join. The server decided "is this the same
> machine?" from the host name the client sent, and a host name is not stable.
> The client now makes a random id once, keeps it, and sends it on every
> sign-in and every token join. The computer name becomes the label people
> read, and nothing matches on it.

## Context

Two paths enroll a machine, and both could make a gateway by accident.

- **Sign-in** (`hyp remote login`). The server reused a gateway when the user,
  the org, and the host label all matched (server LLP 0020 #d6). The label was
  `os.hostname()` (LLP 0061 #d6). On macOS that value follows the network: the
  same laptop is `Adas-MacBook-Pro.local` at home and `adas-mbp.lan` somewhere
  else. A different name on a later sign-in meant no match and a second
  gateway.
- **Token join** (`hyp join <url> <token>`). The server made a new gateway on
  every exchange (server LLP 0008 #policy-tokens). A lost `identity.json`
  meant a new gateway, and the client sent nothing that could say otherwise.

## Decisions

### The client makes one random id per install, on first use

<a id="id"></a>
The id is `col-` followed by a random UUID, for example
`col-3f2a9c1e-7b4d-4e8a-9f10-2c5d6e7a8b90`. `col` is for collector: the
prefix says what the id names when it turns up in a log, the way `gw-` does
for a gateway. The client makes it the first time a sign-in or a
join needs one, not at setup, so an install that predates this change gets an
id the next time it enrolls and no migration step exists.

The CLI and the daemon can both ask for the first time at once. Creation is
an exclusive link of a fully written temp file, so one of them wins and the
other reads the winner's id. Two processes that find no file never hold two
ids. A file that holds no id is replaced, and processes that race to replace
it may each send their own id once.

Making or reading the id is best effort. If the disk refuses the file, the
sign-in or join goes ahead without an id and the server matches the way it
did before. An enrollment must not fail over a label.

Rejected: deriving the id from hardware (a serial number or a MAC address).
That is a stable personal identifier the user never agreed to send, it needs
per-platform code, and it would make two installs under two `HYP_HOME`s on
one computer the same machine.

### The id lives at the state root, outside the central plugin's state

<a id="home"></a>
The file is `<stateRoot>/machine.json`, mode 0600. `hyp leave` removes
`identity.json` from the central plugin's state directory; the machine id
sits above that directory, so leaving and joining again is the same machine.

The id names the install, not the hardware. Deleting `HYP_HOME` makes a new
id, and the next enrollment is a new gateway. A disk image cloned to a second
computer carries the id with it; the server half says what that costs
(server LLP 0725 #join).

### The label defaults to the computer name

<a id="name"></a>
On macOS the label is the Sharing name (`scutil --get ComputerName`, for
example "Ada's MacBook Pro"). On other platforms, and when macOS will not
answer, it is `os.hostname()`. `--host <label>` still overrides it.

The label is only shown. A machine whose owner renames it keeps its gateway
and shows the new name after its next sign-in. A name an org admin gave the
host on the server still wins over it (server LLP 0616 #rename).

The computer name often holds a person's name. On the sign-in path that adds
nothing: the gateway already belongs to the signed-in person. On the token
path it does: a token-joined machine sent no label before, and now sends its
computer name to its own org's server.

### The id and the name ride beside `host`, never in place of it

<a id="wire"></a>
- **Sign-in**: the `authorization_code` exchange adds `machine_id` and
  `machine_name`. `host` still goes out with the value it always had
  (`--host`, else `os.hostname()`).
- **Token join**: the bootstrap exchange adds `machine_id` and
  `labels: { hostname: <name> }`, the advisory label the server already
  reads for a token-joined host.

`host` is unchanged for two reasons. A server that predates the id ignores
the new fields and matches exactly as before, so a new client against an old
server is no worse than today. And a server that knows the id uses `host`
once, to find the gateway this machine enrolled before it had an id, so the
update itself does not make one more gateway (server LLP 0725 #adopt).

Rejected: sending the computer name as `host`. Every upgraded machine would
then present a label its old gateway does not carry, and an old server would
mint a second gateway for each of them.

## Consequences

- A sign-in after a network change, an update, or a rename lands on the same
  gateway. So does a token join after a lost `identity.json`.
- Duplicates already on a server stay. This stops new ones.
- A client moved back to a version without the id, signing in to a server
  that has since stored its computer name as the label, no longer matches on
  the host label and gets a new gateway.
