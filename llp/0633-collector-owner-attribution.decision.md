# LLP 0633: Collectors, their owners, and the shared-listener warning

**Type:** Decision
**Status:** Draft
**Systems:** CLI, Gateway, Config, Privacy
**Author:** Kenny / Claude
**Date:** 2026-12-02
**Related:** hypaware-server LLP 0726 (the server contract: a row belongs to its collector's owner), LLP 0547 (service-account collectors)

## Context {#context}

The server attributes each uploaded row to the owner of the collector that
sent it (hypaware-server LLP 0726#attribution). That holds only while one
collector serves one person. This doc covers the client side.

## Decision

### "Collector" in user-facing text {#terms}

CLI output, prompts and docs call an enrolled install a **collector** where
they said "gateway" or "host". Config keys, columns and wire fields keep their
names: `gateway_id` stays, documented as the collector id. The AI gateway proxy
(`@hypaware/ai-gateway`, `ai_gateway_messages`) is a real gateway and keeps its
name.

### Warn when a person's collector listens beyond loopback {#listen-warning}

When the collector is signed in as a person (not a service account) and the
AI gateway `listen` or the OTel `listen_host` is not a loopback address, the
daemon logs a warning at start and `hyp status` shows it: traffic from other
people through this listener is attributed to the signed-in person. It warns
and does not block; a shared collector should enroll with a service account
(LLP 0547).

Known limitation, not addressed: on a multi-user machine, other local accounts
can reach a loopback listener, and their traffic is attributed to the
collector's owner.

### Provider account ids are not identity {#provider-ids}

`ai_gateway_messages.user_id` keeps carrying the provider's account id as
captured. No client logic maps it to a HypAware person.
