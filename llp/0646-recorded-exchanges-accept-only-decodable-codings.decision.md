# LLP 0646: A recorded exchange accepts only codings the recorder can decode

**Type:** Decision
**Status:** Draft
**Systems:** Gateway
**Author:** HypForge (team-steward)
**Date:** 2026-12-12
**Related:** LLP 0016, LLP 0125, LLP 0231, LLP 0235, LLP 0429
**Tracker:** hyparam/hypaware#3196

> From Codex 0.171 the client sends `Accept-Encoding: gzip, zstd`. The
> gateway forwarded it unchanged. On Node 22.12 to 22.14, which LLP 0125
> supports, `node:zlib` has no zstd decoder, so a zstd reply was recorded as
> undecodable bytes and the turn lost its assistant output and usage. The
> gateway now narrows a recorded request's `accept-encoding` to the codings
> the recorder can decode on the running Node.

## Context

LLP 0016 describes the gateway as a passthrough. LLP 0231 and LLP 0235
qualify that: the claim that survives is that it "adds no credential of its
own to any request and remains byte-transparent to the upstream".

The gateway already rewrites `host`, drops hop-by-hop and `x-hypaware-*`
headers, and can rewrite a path (LLP 0313). It never changed what
representation a client asked the upstream for. That is what a recorder that
cannot decode the reply needs.

## Decision

### Recorded requests advertise only decodable codings {#accept-only-decodable}

**On an exchange the gateway records, the forwarded `accept-encoding` keeps
only the client's own tokens whose coding the recorder can decode on this
runtime. Pass-through exchanges keep the client's header byte for byte.**

- **One list.** The codings are the recorder's decoder table, next to the
  zstd feature detection (`recorder.js`). The proxy reads that same table, so
  the two cannot drift.
- **Nothing added.** Every kept token keeps the client's own text, its
  q-value included. A coding the client did not list is never added.
- **`*` is dropped.** It would let the upstream pick any coding, including
  one the recorder cannot decode.
- **A refusal (`;q=0`) is kept.** It advertises nothing.
- **When no acceptable coding is left, the gateway sends `identity`, not
  an empty header.** A request with no `accept-encoding` lets the server use
  any coding (RFC 9110 section 12.5.3). Every client can read identity unless
  it refused it.
- **If the client also refused identity, its header goes as it came.**
  Examples are `identity;q=0`, or `*;q=0` with no identity token. The client
  must get a body it can read. The recorder then keeps the raw bytes, as
  before, and the gateway logs the coding it could not decode.

## Consequences

- **The narrowed header is the only upstream-visible change**, and it is
  scoped to recorded exchanges. The client still gets a coding it listed, or
  identity.
  - On Node 22.15 or newer nothing changes for Codex, because zstd is
    decodable there.
  - On 22.12 to 22.14 its replies come back gzip (or identity), so they are
    recorded.
- **No `engines` change.** LLP 0125's floor stands.
- **Compressed streams still buffer until `finalize()`.** That cost is
  unchanged and is not decided here.
- **A reply in a coding the recorder cannot decode is logged once**, as
  `aigw.response_encoding_undecodable`. The log carries the coding, the
  upstream name, the path and the status, and no payload.
- **Not verified:** whether `api.openai.com` and
  `chatgpt.com/backend-api/codex` compress Responses at all when asked, and
  with which coding.
- **CPU and memory:**
  - one split over the request's `accept-encoding` per recorded request,
    bounded by the header's size;
  - one over the response's `content-encoding` per recorded response;
  - no state held.
