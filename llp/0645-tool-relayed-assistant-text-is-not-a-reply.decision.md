# LLP 0645: Assistant text relayed through a tool is not a reply

**Type:** Decision
**Status:** Draft
**Systems:** Gateway, Sources, Plugins
**Author:** HypForge (team-steward)
**Date:** 2026-12-12
**Related:** LLP 0252, LLP 0390, LLP 0559, LLP 0620
**Tracker:** hyparam/hypaware#3198

> From Claude Code 2.1.332, the client emits an `assistant_response` OTEL event
> for text that Claude sends through a tool (SendUserMessage, or Cowork's
> message tool). The API response holds that text only as the tool call's
> `input`. The OTEL lane projected the event as an assistant text row that
> settlement can never confirm, so one message was stored twice, and the
> phantom row could carry the turn's usage and cost. The lane now reads the
> response body to recognize such an event and projects no row for it.

## Context

LLP 0252 #bodies-for-gaps reads a spooled body only for what events lack.
LLP 0390 #claim-order-arbitrates rests on one premise: a response with no text
produces no `assistant_response`, so a text-less response's body row is its
only possible usage carrier. LLP 0559 #assistant-identity keeps an event's text
row provisional until a native text block agrees with it. For tool-relayed
text, no text block ever will.

Claude Code 2.1.332 breaks LLP 0390's premise for a turn whose only content is
the relaying tool call. The result is two rows for one message:
- the `tool_call` row, which settles onto the transcript uuid (LLP 0389,
  LLP 0620);
- a permanent `gateway_fallback` text row.

The fallback row claims the pending `api_request` record whenever it reaches it
first.

## Decision

### Text a response carries only as tool input is not a reply {#relayed-text-is-not-a-reply}

**An `assistant_response` whose text equals a top-level string input of a
`tool_use` block in the same request's response body, and equals no text block
of that body, projects no row.** It is skipped before the usage claim, so the
body's tool row stays the carrier, as LLP 0390 intends.

- The text is not lost. It is stored untruncated as the tool call's input.
- A real reply has its own text block, so it is never skipped, even when it
  repeats a tool's input.
- The tool is not named. No list of tool names has to keep up with the
  client, and only the body's own shape decides.

### The body is read to classify the event, too {#body-classifies-the-event}

This extends LLP 0252 #bodies-for-gaps by one use: a response body is also
read for which strings it carries only as tool input. The read happens on a
body the lane already parses, and the result is kept per `request_id`:
- in a bounded map the listener holds across POSTs, under the same cap as
  LLP 0390's usage index;
- read off every response body in a POST before any event of that POST is
  projected.

So an event that the exporter put after its body in a later POST is recognized,
and so is one placed ahead of its body in the same POST.

## Consequences

- **Residual: the event ahead of its body, in an earlier POST.** That is the
  same residual LLP 0390 accepts for the claim order. Claude Code emits the
  body first, and a reordering upstream degrades to the behaviour before this
  decision, not to anything worse.
- **Residual: a body that is missing or unparseable** (evicted from the spool,
  LLP 0253). The event projects as before, because nothing confirms that the
  text was relayed.
- **Rows already committed stay as they are** (append-only). Repairing them is
  a separate maintenance question, not part of this decision.
- **The event's attribute shape is still unverified against a live
  2.1.332.** This rule does not depend on it: it needs only `request_id` on
  both the event and the body event, which the lane already relies on for
  usage.
- **CPU and memory:** one hash per top-level string input of each response
  body's tool calls, at most `USAGE_INDEX_LIMIT` (512) requests remembered, and
  one `Set` lookup per assistant event.
