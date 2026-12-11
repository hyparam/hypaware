# LLP 0640: AWS session tokens by their prefix, and every run beside a key id

**Type:** Decision
**Status:** Draft
**Systems:** Sinks, Privacy
**Author:** HypForge
**Date:** 2026-12-07
**Extends:** LLP 0566 (#formats: two more AWS rules in the shared module; #limits: the AWS misses that remain)
**Related:** LLP 0503 (#export-seam), LLP 0568 (record-time redaction), issue #3115

## Context {#context}

Issue #3113 masked the AWS secret access key and session token under the names
AWS writes them with, and a 40-character secret on the same line as an access
key id. Issue #3115 lists what still passes both the record and export seams:

- a session token with no field name next to it: printed on its own line,
  quoted in an error message, under a generic name in Terraform or
  CloudFormation output, or unquoted in YAML;
- a secret behind another 40-character run on a key id's line, such as a
  commit SHA, because the key-id rule masked only the first run;
- a secret access key with no field name and no key id near it.

The random-token heuristic (LLP 0566 #entropy-heuristic) cannot see any of
them. It splits a run at `/` and `+`, which most secrets and every session
token hold, and it skips a run over 128 characters.

## Session tokens by their STS prefix {#sts-token}

A standard base64 run of 300 or more characters is masked when it starts with
one of the prefixes an STS session token's encoding opens with:

| Prefix | Decodes to |
|---|---|
| `IQoJb3JpZ2lu` | `!\n\torigin`, the current form |
| `FwoGZXIvYXdz` | `\x17\n\x06er/aws`, the older form |
| `FQoGZXIvYXdz` | `\x15\n\x06er/aws`, the form before that |
| `AQoDYXdz` | `\x01\n\x03aws`, the oldest |

- **The match starts only where the run starts** (no base64 character or `=`
  before it). A blob that holds the prefix further in is kept, and so is a
  shorter run.
- **The `=` padding is part of the match,** so it is masked with the token.
- **Where it applies:** a token anywhere in a string, whatever surrounds it.
  That covers every session-token form #3115 lists.

## Every 40-character run beside a key id {#key-id-window}

The key-id rule from #3113 keeps its window and changes one thing. It masks
**every** standalone 40-character base64 run that starts within 120 characters
after an `AKIA`/`ASIA` id on the same line, not only the first.

- **A run counts only where it starts and ends.** It does not count right
  after the id, followed by `=`, or as part of a longer run.
- **What it costs:** a 40-character hex SHA next to a key id is now masked
  too. That accepts losing a SHA on a line that also holds a live credential,
  to keep the secret off the record.

## Why not a bare 40-character rule {#not-bare}

A rule masking any standalone 40-character `[A-Za-z0-9/+]` run would catch the
bare secret. It was measured on code and refused.

- **The measurement:** on 459k lines of `node_modules` text it made 12 hits,
  all false. Every hit was a URL or path segment.
- **No transcript measurement exists.** Wrongly masked text is a cost to every
  user, so this rule waits until one does.

## Measured false positives {#measured}

The final rules were run over two corpora, as the whole of
`redactSecretText` before and after, and every file whose output changed was
counted:

| Corpus | Size | Files changed | Masks added |
|---|---|---|---|
| node_modules text | 4,800 files, 21 MB | 0 | 0 |
| the hypaware tree, including the recorded-shape fixtures (test/fixtures, hypaware-core/smoke/fixtures) | 2,330 files, 30 MB | 0 | 0 |

The one STS-prefixed run in that corpus is an example token in the AWS SDK's
STS types. The earlier rules already masked it under its `SessionToken` name.
No recorded session was read.

## The misses that remain {#misses}

- **A secret access key with no field name and no key id near it,** when it
  holds a `/` or `+`. For example, one on a line of its own, under a generic
  name in Terraform or CloudFormation output, or more than 120 characters
  after its key id. The random-token heuristic catches most keys with neither
  character.
- **A session token or secret broken across lines.** No piece of a token
  wrapped at 76 characters is 300 long, and neither half of a split secret is
  40.
- **A session token under 300 characters,** or one with a prefix not in the
  table.

Tests in test/core/secret-rules.test.js pin each of these as a known miss.

## Seams and stored rows {#seams}

- **One module, both seams:** the rules live in the shared module (LLP 0566
  #shared-rules), so the record seam and the export seam apply them alike.
- **Rows already stored are not rewritten.** A row recorded before the
  upgrade keeps what it held in the local cache. It is masked when it is next
  exported, since export redaction runs on every exported string.

## Cost {#cost}

Both rules are linear in the string. Measured per call on a 1 MB string
(median of five):

| Input | Before | After |
|---|---|---|
| transcript-like JSON | 4.0 ms | 3.7 ms |
| random base64 | 3.7 ms | 3.7 ms |
| an STS prefix, then base64 | 4.2 ms | 2.7 ms |
| slashes | 3.3 ms | 3.3 ms |
| STS prefixes and spaces | 4.2 ms | 4.8 ms |
| key ids, each with a 40-character run | 6.8 ms | 8.8 ms |
| key ids, then base64 | 54.0 ms | 27.5 ms |

- **A 2 KB record** costs 0.013 ms either way.
- **Scaling:** four times the input costs 3.7 to 4.4 times the time.
- **The token rule** reads a run once, from where it starts.
- **The key-id scan** reads at most its window and one run past it for each
  id, finds the line's end itself, and allocates only when it masks.
