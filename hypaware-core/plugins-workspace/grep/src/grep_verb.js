// @ts-check

import { ANSI } from '../../../../src/core/cli/style.js'
import { VerbUsageError } from '../../../../src/core/cli/verb_errors.js'
import { applyContextControls, buildQuerySqlOutput, renderResult } from '../../../../src/core/query/format.js'
import { renderLocalOnlyNotice } from '../../../../src/core/query/verb.js'
// The matcher module is pulled in for its refusal kind alone, and imports
// nothing beyond the allowlist below, so the boot-path deferral that keeps
// the Iceberg store out of `hyp --help` is untouched.
import { GrepQueryError, escapeLiteral } from '../../../../src/core/search/matcher.js'
import { SEARCHABLE_COLUMNS } from '../../../../src/core/search/searchable_columns.js'

/**
 * @import { VerbOperationContext, VerbRegistration } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../../src/core/cache/types.js'
 * @import { GrepSearchBackend, GrepSearchHit, GrepSearchResult } from '../../../../src/core/search/types.js'
 * @import { LocalOnlyVisibilityReport } from '../../../../src/core/query/types.js'
 */

/** The server's own defaults, mirrored so local and remote page the same. */
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 1000

/**
 * The `hyp grep` verb (LLP 0264 #verb): one declaration projects the
 * CLI command and the `grep_search` MCP tool, and because the tool name and
 * `inputSchema` match the server's own `grep_search`, `--remote <target>`
 * reaches the server's archive-backed search with no server-side feature
 * work. Locally the operation runs `executeGrepSearch` over this machine's
 * cache; the two answers share the hit shape, the sort order, and the
 * column allowlist through `hypaware/core/search`.
 *
 * `include-local-only` is the one local-only parameter, and it deliberately
 * carries NO schema default: `argvToParams` sends every defaulted property
 * over the wire on `--remote`, and the server's `grep_search` schema does
 * not know this name, so a default here would make every remote call fail
 * validation. Absent-unless-passed keeps the wire clean; passing it WITH
 * `--remote` is rejected by the server, which is the honest outcome (the
 * server enforces its own visibility, not the caller's).
 *
 * @type {VerbRegistration}
 * @ref LLP 0413#plugin [implements]: plugin-owned verb with the unchanged grep_search wire contract
 */
export const queryGrepVerb = {
  name: 'grep',
  // @ref LLP 0628#decision [implements]: the short spelling is canonical and the nested one is its alias
  aliases: ['query grep'],
  plugin: '@hypaware/grep',
  category: 'explore-share',
  audience: 'everyday',
  tool: 'grep_search',
  title: 'Search session text',
  // The coverage clause is not decoration. An MCP caller sees only this
  // text, so without it zero hits are indistinguishable from "that text is
  // not stored" - the exact wrong answer an agent would then report.
  // @ref LLP 0264#shared [implements]: the allowlist stated at the one surface a machine caller reads, with the SQL escape hatch named
  summary:
    'Grep stored ai_gateway_messages for a case-insensitive substring or regex, served from ' +
    'direct scans of the local cache. It covers only these ' +
    `columns: ${[...SEARCHABLE_COLUMNS].join(', ')}. Every other column, including system ` +
    'prompts (system_text), tool definitions (tools), attributes, and raw frames, is NOT ' +
    'searched. Zero hits is not evidence the text is absent from those columns: read ' +
    'them with query_sql instead.',
  authClass: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Substring to find (case-insensitive), or a regex pattern with regex: true',
        greedy: true,
      },
      // @ref LLP 0303#regex-reachability [constrained-by]: local regex stays ungated while the client's only tool transport is stdio; an HTTP one has to gate it
      regex: {
        type: 'boolean',
        description:
          'Treat query as a regular expression (compiled case-insensitive). ' +
          'Servers restrict regex mode to the operator; local search does not.',
      },
      session_id: { type: 'string', description: 'Only messages of this session' },
      chain_id: { type: 'string', description: 'Only this chain (matches agent_id or conversation_id)' },
      from: { type: 'string', description: 'Earliest day, YYYY-MM-DD. Hits come newest first; to page back to older hits, set "to" to an earlier day.' },
      to: { type: 'string', description: 'Latest day, YYYY-MM-DD' },
      // `integer` with a `minimum`, not a bare `number`: the codec turns
      // both into a usage refusal naming the offending value, and this is
      // also the schema an MCP caller validates against. A bare `number`
      // let `--limit 0`, `--limit -5` and `--limit 2.5` fall through to a
      // silent rewrite to 50, so a caller asking for fewer rows got more
      // and exit 0. The ceiling is in the schema too, so `--limit 5000` is
      // refused before any search or remote request instead of quietly
      // answering as if it were 1000.
      // @ref LLP 0302#usage-exit [constrained-by]: a value the flag cannot use is refused, not quietly replaced with a different answer
      // @ref LLP 0528#refuse [implements]: above the ceiling is refused by the schema, not clamped
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: `Max hits (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})` },
      // @ref LLP 0105#override [implements]: the informed-consent override; the help text names the transcript-capture consequence and bundled skills never pass it
      'include-local-only': {
        type: 'boolean',
        description:
          'Include local-only rows even when this context is synced. If this session ' +
          'is itself captured, their content enters the transcript and can be forwarded. ' +
          'Local search only; a server enforces its own visibility',
      },
    },
    required: ['query'],
    positional: ['query'],
  },
  async operation(params, ctx) {
    const rawLimit = params.limit
    // The schema above already refused every value the flag cannot use on
    // both the CLI and MCP paths, so the fallback is just the absent case.
    // A host that calls `operation` directly skips that check, so a value
    // above the ceiling is refused here as well rather than handed to the
    // backend uncapped.
    // @ref LLP 0528#refuse [implements]: no clamp on any path; the ceiling is a refusal
    if (typeof rawLimit === 'number' && rawLimit > MAX_LIMIT) {
      throw new VerbUsageError(`--limit expects an integer from 1 to ${MAX_LIMIT} (got ${rawLimit})`)
    }
    const limit =
      typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1
        ? rawLimit
        : DEFAULT_LIMIT
    const from = dayBound(params.from, 'from')
    const to = dayBound(params.to, 'to')
    // An inverted window selects no day at all, so the walk would prune
    // every file and answer zero with nothing on stderr - the forged
    // "nothing is recorded" the shape check below exists to prevent, just
    // reached with two individually well-formed days. The schema cannot
    // state this rule (it relates two properties), so it is checked here
    // and refused with the same usage code the codec would have used.
    // @ref LLP 0302#usage-exit [implements]: the window is a cross-field rule, refused as a usage error rather than answered with a silent zero
    if (from !== undefined && to !== undefined && from > to) {
      throw new VerbUsageError(`--from ${from} is after --to ${to}, so the window selects no days`)
    }
    // The verb owns the argument rules above and the ceiling fact below; the
    // data plane is whatever the host handed it. Nothing past this line
    // knows which backend answered, which is what lets the process hold one
    // `grep_search` registration instead of a second verb displacing this
    // one.
    // @ref LLP 0314#decision [implements]: a host owning its own data plane injects it here rather than registering a rival grep_search
    const search = ctx.search ?? (await buildLocalBackend(ctx))
    let result
    try {
      // EXACTLY the seam shape: caller intent, nothing else. `storage`,
      // `refresh` and `callerCwd` are this host's wiring, closed over by
      // the local adapter, because a required field whose only correct
      // server implementation is to never touch it is a contract that lies.
      // @ref LLP 0353#seam [constrained-by]: the seam carries caller intent only, never host wiring
      result = await search({
        query: String(params.query ?? ''),
        regex: params.regex === true,
        sessionId: typeof params.session_id === 'string' ? params.session_id : undefined,
        chainId: typeof params.chain_id === 'string' ? params.chain_id : undefined,
        from,
        to,
        limit,
        includeLocalOnly: params['include-local-only'] === true,
      })
    } catch (err) {
      // `hyp grep '(' --regex` is a typo, not a failed search, and it
      // reached the caller as exit 1 because the refusal is raised three
      // modules down in the shared matcher. Translating at this boundary is
      // what keeps that module free of the CLI: the matcher names the kind,
      // the verb names the exit code, and the same refusal can mean 400 on
      // a serving surface that never heard of `VerbUsageError`.
      //
      // It is the seam's refusal channel too: an injected backend gating
      // `regex` to its operator, or refusing an `includeLocalOnly` it has
      // no local plane to honor, raises the same `GrepQueryError` and
      // reaches the caller as the same usage refusal. Anything else either
      // backend throws is a failed search, exit 1.
      // @ref LLP 0353#refusals [implements]: one refusal channel for both backends, translated at the surface not inside it
      // @ref LLP 0303#query-refusal-exit [implements]: the shared module's refusal becomes this surface's usage error at the surface, not inside it
      if (err instanceof GrepQueryError) throw new VerbUsageError(err.message)
      throw err
    }
    assertGrepResultShape(result)
    // The ceiling's own promise, carried through to the render: at the
    // ceiling there is no larger `--limit` left to ask for, so the
    // truncation notice must not send the caller back to a flag that
    // cannot move. It is the verb's fact about its own ceiling, so it rides
    // whichever backend answered: a backend never sees an absent or
    // out-of-range limit, so it has nothing to say about the ceiling. Like the
    // freshness and visibility fields, a server-shaped result carries none
    // of the local extras and the render falls back field by field.
    return { ...result, limitCeilingReached: limit >= MAX_LIMIT }
  },
  render(result, controls, params) {
    // `--remote` adopts the server's answer without running `operation`, so
    // the shape floor is enforced here too: a malformed remote answer is a
    // failed render (exit 1) rather than an empty or complete success.
    assertGrepResultShape(result)
    const r = /** @type {Partial<GrepSearchResult> & { localOnly?: LocalOnlyVisibilityReport, freshnessMessages?: string[], limitCeilingReached?: boolean, indexedFiles?: number, scannedFiles?: number }} */ (result)
    const hits = Array.isArray(r.hits) ? r.hits : []
    // One row per matched column, rg-style: the locator columns lead, the
    // snippet trails. Delegating to the query formatter gives grep the same
    // LLP 0225 contract as sql for free: `table`/`markdown` escape every
    // cell for a human reader, `json`/`jsonl` stay byte-exact for a
    // pipeline, and the context budgets (`--max-cell`/`--max-bytes`) and
    // `--output` spill behave identically across the two query surfaces.
    const flattened = flattenHits(hits)
    const format = controls.json && controls.format === 'table' ? 'json' : controls.format
    const out = buildQuerySqlOutput(flattened, {
      format,
      output: controls.output,
      maxCell: controls.maxCell,
      maxBytes: controls.maxBytes,
    })
    const stdout = controls.color === true && format === 'table' && typeof params?.query === 'string'
      ? highlightSnippets(out.stdout, flattened, controls.maxCell, params.query, params.regex === true)
      : out.stdout
    let stderr = (r.freshnessMessages ?? []).map((m) => `${m}\n`).join('')
    stderr += renderLocalOnlyNotice(r.localOnly)
    // The two completeness signals, on stderr so stdout stays a valid
    // render: the limit cut the answer (narrow or raise --limit), and/or
    // the walk stopped early (an abort or server deadline mid-search).
    //
    // BOTH, not one or the other. They are independent facts and the
    // shipped skill doc teaches them as meaning different things, so a
    // search that filled its limit AND aborted must say so twice: "raise
    // --limit" alone points at a lever that cannot reach the files the
    // walk never opened. The service reports `exhausted` for an abort
    // only, so an ordinary capped search still prints one line.
    // @ref LLP 0303#completeness-signals [implements]: each notice reports its own fact, so neither can hide the other
    if (r.truncated === true) {
      stderr += r.limitCeilingReached === true
        ? `grep: more matches exist beyond the ${MAX_LIMIT}-hit ceiling - narrow with --from/--to or --session-id\n`
        : 'grep: more matches exist beyond the limit - narrow with --from/--to or --session-id, or raise --limit\n'
    }
    if (r.exhausted === false) {
      stderr += 'grep: the search stopped before covering every file; results may be incomplete. Narrow with --from/--to or --session-id and retry.\n'
      // Zero rows from a walk that stopped early is the same forgery as zero
      // rows over zero files below: "no rows" reads as "not recorded" when
      // the files never read may hold the match. A server deadline on an
      // unbounded `--remote` search is the usual way here, and the server
      // owns its walk order, so nothing says the newest day was covered.
      if (hits.length === 0) {
        stderr += 'grep: no rows here is not a miss - the files that were not read may hold matches\n'
      }
    }
    // Zero hits over zero files is not the answer the summary's coverage
    // clause promises to make honest: "searched everything, found nothing"
    // and "searched nothing" render identically otherwise, and on the MCP
    // surface an agent sees only the rows. The file counts are the local
    // service's own; a server result carries none, so this stays quiet on
    // `--remote`.
    //
    // Only for a walk that finished. An abort landing before the first file
    // was served whole leaves both counters at zero over a cache full of
    // data (the indexed tier deliberately does not count an interrupted
    // file), and "nothing is recorded on this machine yet" is then the one
    // wrong thing to tell the caller. `exhausted === false` is exactly that
    // case here: with no hits the budget break cannot have fired, so the
    // only other way to leave the walk early is the abort the notice above
    // already reported.
    if (hits.length === 0 && r.exhausted !== false && r.indexedFiles === 0 && r.scannedFiles === 0) {
      stderr += 'grep: no ai_gateway_messages data files were searched - nothing is recorded on this machine yet, ' +
        'or --from/--to excluded every file\n'
    }
    return {
      stdout,
      stderr: stderr + out.stderr,
      ...(out.file ? { file: out.file } : {}),
    }
  },
}

/**
 * The minimum answer shape both routes require before anything renders.
 *
 * @param {unknown} value
 */
function assertGrepResultShape(value) {
  const result = /** @type {Partial<GrepSearchResult> | null | undefined} */ (value)
  // A backend that answered with the wrong shape must not read as an
  // empty archive. The render falls back field by field, so a missing or
  // misnamed `hits` renders as a clean zero-row table with neither
  // completeness notice and exit 0, and the one guard that would have
  // caught it (the zero-files line in `render`) cannot fire for a
  // server-shaped result: its counters are the local service's own and
  // are undefined, not 0. That is the forged "nothing is stored" the
  // summary's coverage clause exists to prevent, so a malformed answer
  // is a failed search rather than an honest zero.
  if (!Array.isArray(result?.hits)) {
    throw new Error('the grep_search backend returned no hits array')
  }
  // The same argument reaches the two completeness facts, which are
  // required booleans on `GrepSearchResult`, not local extras a
  // server-shaped result is entitled to omit. The render reads each with
  // a strict comparison, so a backend that stopped at its own deadline
  // and left `exhausted` off prints no "stopped before covering every
  // file" line and its partial answer reads as a complete one; an
  // omitted `truncated` hides the beyond-the-limit notice the same way.
  // @ref LLP 0303#completeness-signals [constrained-by]: a consumer told only one of the two facts is told the wrong half, so a backend reporting neither is the same forgery as one reporting no hits
  if (typeof result.truncated !== 'boolean' || typeof result.exhausted !== 'boolean') {
    throw new Error('the grep_search backend returned no truncated/exhausted booleans')
  }
}

/**
 * The kernel's own backend: `executeGrepSearch` over this machine's cache,
 * adapted to the seam. The three context fields the local service needs
 * (`storage`, `refresh`, `callerCwd`) are closed over here rather than
 * carried on the seam, so a serving host implements a signature made of
 * caller intent alone instead of accepting a local-cache handle it must
 * promise never to touch.
 *
 * Loaded on demand, not at module scope: `registerCoreCommands` projects
 * every `CORE_VERBS` entry pre-boot so `hyp --help` can render, so a
 * top-level import would pull hyparquet and the Iceberg store into
 * the front door of every `hyp` invocation (measured at ~16ms on
 * `hyp --help`, ~10%) for the one command that needs them. The remote stack
 * in `verb_command.js` is deferred for the same reason. Sitting in the
 * fallback branch pays a second time: a host that injects its own backend
 * never loads the local search stack at all, which is precisely the process
 * with no use for it.
 *
 * @ref LLP 0353#default-resolution [implements]: the local plane is an adapter closure, built only when no host supplied a backend
 * @param {VerbOperationContext} ctx
 * @returns {Promise<GrepSearchBackend>}
 */
async function buildLocalBackend(ctx) {
  const { executeGrepSearch } = await import('./grep_service.js')
  /** @type {GrepSearchBackend} */
  const local = (args) => executeGrepSearch({
    ...args,
    storage: /** @type {ExtendedQueryStorageService} */ (ctx.storage),
    refresh: ctx.refresh,
    // @ref LLP 0105 [constrained-by]: the caller's context rides every search; the service's shared predicate decides visibility, never this verb
    callerCwd: ctx.callerCwd,
  })
  return local
}

/**
 * A `from`/`to` day bound, refused unless it is shaped `YYYY-MM-DD`.
 * The window is compared lexicographically against the row's own day
 * (and prunes whole files the same way), so `2026-8-1` sorts below every
 * real day and returns an empty answer with nothing on stderr. The
 * summary works hard to make "zero hits" mean something; a mistyped flag
 * must not be able to forge one.
 *
 * Refused as a `VerbUsageError`, so the caller gets exit 2 and the usage
 * line rather than exit 1: `hyp grep x --from 2026-8-1` is a typo, and
 * a script that retries on 1 (the cache was busy) and reports on 2 (the
 * command was wrong) must be able to tell them apart. The rule cannot move
 * into the schema, whose vocabulary has no string-shape word.
 *
 * @ref LLP 0302#usage-exit [implements]: a value shape the schema cannot state is still a usage refusal
 * @param {unknown} value
 * @param {'from' | 'to'} flag
 * @returns {string | undefined}
 */
function dayBound(value, flag) {
  if (typeof value !== 'string') return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new VerbUsageError(`--${flag} expects a day as YYYY-MM-DD (got ${value})`)
  }
  return value
}

/**
 * Paint every match in the snippet column of a rendered table, ripgrep
 * style. Only the snippet column is painted, so a query that happens to
 * look like a date or a session id does not light up the locators.
 *
 * The snippet is the last column (see {@link flattenHits}), but its start
 * is not the header's `snippet` offset on every row: `renderTable` pads a
 * column to at most 80 characters without truncating a longer cell, so a
 * long session id pushes its row's snippet to the right. Each row's start
 * comes instead from the shown rows rendered again with a one-character
 * snippet, which prints every locator cell and width exactly as the table
 * did. A row whose locators do not match that render stays plain.
 *
 * The matcher is the search's own (case-insensitive, literal or regex), run
 * over the escaped cell a reader sees. A match the table escaping split (a
 * query spanning a newline, say) stays unpainted, which costs only colour.
 *
 * @param {string} table  the rendered table
 * @param {{ columns: string[], rows: Record<string, unknown>[] }} flattened  the rows it was rendered from
 * @param {number} maxCell  the `--max-cell` budget it was rendered with
 * @param {string} query
 * @param {boolean} regex
 * @returns {string}
 */
function highlightSnippets(table, flattened, maxCell, query, regex) {
  /** @type {RegExp} */
  let re
  try {
    re = new RegExp(regex ? query : escapeLiteral(query), 'gi')
  } catch {
    return table
  }
  const lines = table.split('\n')
  // The header, the divider, one line per shown row (the byte budget keeps
  // a prefix of the rows), then the empty tail after the final newline.
  const shown = lines.length - 3
  if (shown <= 0 || shown > flattened.rows.length) return table
  const marked = applyContextControls({
    columns: flattened.columns,
    rows: flattened.rows.slice(0, shown).map((row) => ({ ...row, snippet: '.' })),
  }, { maxCell, maxBytes: 0 }).result
  const starts = renderResult(marked, 'table').split('\n')
  for (let i = 2; i < 2 + shown; i += 1) {
    const line = lines[i]
    const at = starts[i].length - 1
    if (line.length <= at || !line.startsWith(starts[i].slice(0, at))) continue
    const snippet = line.slice(at).replace(re, (m) => m ? `${ANSI.bold}${ANSI.red}${m}${ANSI.reset}` : m)
    lines[i] = line.slice(0, at) + snippet
  }
  return lines.join('\n')
}

/**
 * Flatten hits to one row per matched column for the shared formatter.
 * Locators ride every row so a reader can pivot any line straight into
 * `hyp sql` (`part_id`) or `hyp grep --session-id`.
 *
 * The snippet is last on purpose: it is the one unbounded cell (up to the
 * `--max-cell` budget), and `renderTable` pads a column to its widest
 * value only up to 80 columns without truncating the cell, so a snippet
 * anywhere but the final position shoves every locator after it out of
 * its column on exactly the rows a reader most wants to scan.
 *
 * @param {GrepSearchHit[]} hits
 * @returns {{ columns: string[], rows: Record<string, unknown>[] }}
 */
function flattenHits(hits) {
  const columns = ['date', 'session_id', 'column', 'message_id', 'part_id', 'snippet']
  /** @type {Record<string, unknown>[]} */
  const rows = []
  for (const hit of hits) {
    // Keys are inserted in `columns` order: `--format json` serializes the
    // row objects themselves, so insertion order IS the key order a
    // pipeline reads, and a table and a json render of one answer should
    // not disagree about where the snippet sits.
    /** @param {string | null} column @param {string | null} snippet */
    const row = (column, snippet) => ({
      date: hit.date,
      session_id: hit.sessionId,
      column,
      message_id: hit.messageId,
      part_id: hit.partId,
      snippet,
    })
    if (!Array.isArray(hit.matches) || hit.matches.length === 0) {
      rows.push(row(null, null))
      continue
    }
    for (const match of hit.matches) rows.push(row(match.column, match.snippet))
  }
  return { columns, rows }
}
