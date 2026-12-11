# Tool outcomes and repeated captures

Before counting tool failures, look at a bounded sample of results from each
provider. Count tool results (not tool calls or message parts) in three groups:
known failures, known successes, and unknown outcomes.

Codex results show their outcome in several shapes: a top-level JSON
`exit_code`, a `Process exited with code N` line, or a script envelope starting
`Script failed`, `Script error:`, or `Script completed`. A completed script can
contain a failed inner command without failing itself. Missing or unrecognized
evidence, including a process still running, leaves the outcome unknown. Other
tools use other result shapes.

New Codex captures set `status.tool_status` from the recognized outcome, and
`is_error = true` only for a failure. Older captures can have `is_error = NULL`
and `tool_status = success` even when the output shows a failure, and no column
tells them apart from a real success. Check the outcome in `content_text`
before counting a Codex success.

Repeated copies also inflate counts. The same `tool_call_id` can occur in
unrelated sessions, conversations, or installations, and one attempt can have
several result updates, so a global `DISTINCT tool_call_id` or a text match
merges results that differ. Identify a repeat by session and a stable result
identity such as `part_id`, keep one copy, and say which rule you used and how
many copies it removed.
