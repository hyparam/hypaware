// @ts-check

/**
 * @import { TestContext } from 'node:test'
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { deriveReportsEndpoint } from '../../src/core/remote/credentials.js'
import {
  runRecommendationDelete,
  runRecommendationGet,
  runRecommendationList,
  runReportDelete,
  runReportFix,
  runReportGet,
  runReportGenerate,
  runReportList,
  runRecommendationMark,
  runReportPublish,
  runRecommendationPublish,
  runReportSave,
} from '../../src/core/cli/report_commands.js'
import { parseControlFlags } from '../../src/core/cli/verb_codec.js'
import { SpanStatusCode, TracerProvider } from '../../src/core/observability/runtime.js'
import { PromptBackRequestedError, PromptCancelledError } from '../../src/core/cli/tui/index.js'
import { resolveLaunchers } from '../../src/core/cli/wizard/first_ask.js'
import { temporaryDirectory } from '../helpers/temp_dir.js'

/* ---------- endpoint derivation ---------- */

test('deriveReportsEndpoint maps a base URL to <base>/v1/reports', () => {
  assert.equal(deriveReportsEndpoint('https://hyp.internal'), 'https://hyp.internal/v1/reports')
  assert.equal(deriveReportsEndpoint('https://hyp.internal/'), 'https://hyp.internal/v1/reports')
})

test('deriveReportsEndpoint strips a trailing /v1/mcp (the originally-documented form)', () => {
  assert.equal(deriveReportsEndpoint('https://hyp.internal/v1/mcp'), 'https://hyp.internal/v1/reports')
  assert.equal(deriveReportsEndpoint('https://hyp.internal/prefix/v1/mcp/'), 'https://hyp.internal/prefix/v1/reports')
})

test('deriveReportsEndpoint returns an unparseable URL unchanged', () => {
  assert.equal(deriveReportsEndpoint('not a url'), 'not a url')
})

/* ---------- harness ---------- */

/**
 * A fake reports-plane server installed as `globalThis.fetch`, recording
 * every request. `respond` maps (method, url) to a response description.
 *
 * @param {TestContext} t
 * @param {(method: string, url: URL) => { status: number, json?: any, body?: Uint8Array }} respond
 * @returns {{ calls: Array<{ method: string, url: URL, headers: Record<string, string>, body: Buffer | null }> }}
 */
function stubServer(t, respond) {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  /** @type {Array<{ method: string, url: URL, headers: Record<string, string>, body: Buffer | null }>} */
  const calls = []
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    calls.push({
      method,
      url,
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
      body: init.body ? Buffer.from(init.body) : null,
    })
    const out = respond(method, url)
    const bytes = out.body ?? new TextEncoder().encode(JSON.stringify(out.json ?? {}))
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    }
  })
  return { calls }
}

/** Escape a literal (possibly a win32 path with backslashes) for a RegExp. @param {string} s */
function reEsc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Mirror of `shellWord` in report_commands.js: the receipt quotes a pasteable
 * argument that is not plain (a win32 path's backslashes, say).
 * @param {string} s
 */
function shellWordForTest(s) {
  return /^[A-Za-z0-9_.:@%+=/-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`
}

/** @param {Record<string, string | undefined>} [env] */
function ctxWith(env = {}) {
  /** @type {string[]} */ const out = []
  /** @type {string[]} */ const err = []
  const ctx = /** @type {any} */ ({
    env: { HYP_HOME: '/tmp/none', HYP_REMOTE_TOKEN_PROD: 'tok', ...env },
    config: { version: 2, query: { remotes: { prod: { url: 'https://hyp.internal' } }, default_remote: 'prod' } },
    stdin: { isTTY: false },
    stdout: { write: (/** @type {any} */ s) => out.push(typeof s === 'string' ? s : s.toString('utf8')) },
    stderr: { write: (/** @type {string} */ s) => err.push(s) },
  })
  return { ctx, out, err }
}

/** @param {string} [content] */
async function tmpReportFile(content = '# Weekly\n') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-test-'))
  const file = path.join(dir, 'report.md')
  await fs.writeFile(file, content)
  return { dir, file, content }
}

/**
 * Walk a plain-ustar archive and return each member's exact name field
 * (bytes 0-99 of its 512-byte header, NUL-trimmed), in on-disk order.
 *
 * @param {Buffer} tar
 * @returns {string[]}
 */
function ustarMemberNames(tar) {
  const HEADER_SIZE = 512
  /** @type {string[]} */
  const names = []
  let offset = 0
  while (offset + HEADER_SIZE <= tar.length) {
    const nameField = tar.subarray(offset, offset + 100).toString('latin1').split('\0')[0]
    if (!nameField) break
    names.push(nameField)
    const sizeField = tar.subarray(offset + 124, offset + 136).toString('latin1').split('\0')[0].trim()
    const size = sizeField ? parseInt(sizeField, 8) : 0
    offset += HEADER_SIZE + Math.ceil(size / HEADER_SIZE) * HEADER_SIZE
  }
  return names
}

/* ---------- publish ---------- */

test('publish sends a single .md file with kind/period/title params and the content hash', async (t) => {
  const { file, content } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({
    status: 201,
    json: { report: { id: 'rpt-1', kind: 'usage-review', period: '2026-W29', files: 1, bytes: content.length } },
  }))
  const { ctx, out } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'usage-review', '--period', '2026-W29', '--title', 'Weekly review'], ctx)
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url.origin + call.url.pathname, 'https://hyp.internal/v1/reports')
  assert.equal(call.url.searchParams.get('kind'), 'usage-review')
  assert.equal(call.url.searchParams.get('period'), '2026-W29')
  assert.equal(call.url.searchParams.get('title'), 'Weekly review')
  assert.equal(call.url.searchParams.get('org'), null)
  assert.equal(call.headers['content-type'], 'text/markdown')
  assert.equal(call.headers.authorization, 'Bearer tok')
  assert.equal(call.headers['x-report-content-hash'], crypto.createHash('sha256').update(content).digest('hex'))
  assert.equal(call.body?.toString('utf8'), content)
  assert.match(out.join(''), /published usage-review\/2026-W29\/rpt-1/)
  assert.match(out.join(''), /hyp report get usage-review 2026-W29 rpt-1/)
})

test('publish reports a 200 dedup hit as already published', async (t) => {
  const { file } = await tmpReportFile()
  stubServer(t, () => ({ status: 200, json: { report: { id: 'rpt-old', kind: 'k', period: 'p' } } }))
  const { ctx, out } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p'], ctx)
  assert.equal(code, 0)
  assert.match(out.join(''), /already published as k\/p\/rpt-old/)
})

test('publish packs a folder as a gzipped ustar bundle', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-bundle-'))
  await fs.writeFile(path.join(dir, 'report.md'), '# Brief\n[Usage](usage.md)')
  await fs.writeFile(path.join(dir, 'usage.md'), '# Usage')
  await fs.writeFile(path.join(dir, 'recommendation-batch.md'), '# Batch')
  await fs.writeFile(path.join(dir, 'change-legacy.md'), '# Legacy')
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-2', kind: 'k', period: 'p', files: 2, bytes: 15 } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx)
  assert.equal(code, 0)
  const call = calls[0]
  assert.equal(call.headers['content-type'], 'application/gzip')
  const tar = zlib.gunzipSync(/** @type {Buffer} */ (call.body))
  assert.equal(tar.subarray(257, 262).toString('ascii'), 'ustar')
  const names = tar.toString('latin1')
  assert.match(names, /report\.md/)
  assert.match(names, /usage\.md/)
  assert.match(names, /recommendation-batch\.md/)
  assert.match(names, /change-legacy\.md/)
  assert.doesNotMatch(names, /report\.html|style\.css/)
  assert.equal(call.headers['x-report-content-hash'], crypto.createHash('sha256').update(/** @type {Buffer} */ (call.body)).digest('hex'))
  // Pin the exact ustar name field (bytes 0-99 of each 512-byte header)
  // rather than a substring match: the server keys a page by its bare
  // filename, and the old `tar -C dir .` whole-directory pack emitted a
  // `./` prefix (plus a `./` directory entry) that the substring checks
  // above cannot tell apart from the bare form. reportSourcePages() sorts
  // entries before packing, so 'change-legacy.md' sorts ahead of
  // 'report.md' and is the first member on the wire.
  const memberNames = ustarMemberNames(tar)
  assert.equal(memberNames[0], 'change-legacy.md')
  assert.equal(memberNames.includes('report.md'), true)
  assert.ok(memberNames.every((name) => !name.startsWith('./')))
})

// @ref LLP 0585#pages [tests]: the contract's five default pages all reach the bundle
test('publish packs the default comparison, work, automation and repeated-work pages', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-default-pages-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const pages = ['report.md', 'comparison.md', 'work.md', 'automation.md', 'repeated-work.md', 'recommendation-batch.md']
  for (const page of pages) await fs.writeFile(path.join(dir, page), `# ${page}\n`)
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-3', kind: 'k', period: 'p' } } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx), 0, err.join(''))
  const tar = zlib.gunzipSync(/** @type {Buffer} */ (calls[0].body))
  assert.deepEqual(ustarMemberNames(tar), [...pages].sort())
})

test('publish rejects a folder without an entry document before any upload', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-noentry-'))
  await fs.writeFile(path.join(dir, 'notes.md'), 'not an entry doc')
  const { calls } = stubServer(t, () => ({ status: 500 }))
  const { ctx, err } = ctxWith()
  const code = await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx)
  assert.equal(code, 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /must contain report\.md/)
})

test('publish rejects an invalid kind before any network call', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 500 }))
  const { ctx, err } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'Usage_Review', '--period', '2026-W29'], ctx)
  assert.equal(code, 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /kind must match/)
})

for (const extension of ['html', 'htm', 'HTML', 'pdf', 'css']) {
  test(`publish rejects a single .${extension} file before any upload`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-ext-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const file = path.join(dir, `report.${extension}`)
    await fs.writeFile(file, '<h1>Not Markdown</h1>')
    const { calls } = stubServer(t, () => ({ status: 500 }))
    const { ctx, err } = ctxWith()
    assert.equal(await runReportPublish([file, '--kind', 'k', '--period', 'p'], ctx), 2)
    assert.equal(calls.length, 0)
    assert.match(err.join(''), /must be Markdown/)
  })
}

// Use work.MD so the case fixture cannot overwrite report.md on case-insensitive filesystems.
for (const entry of ['report.html', 'style.css', 'image.png', 'notes.md', 'assets', 'usage.md', '.DS_Store', 'work.MD']) {
  test(`publish rejects unsupported bundle entry ${entry} before any upload`, { skip: entry === 'usage.md' && process.platform === 'win32' && 'symlink creation needs Developer Mode on win32' }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-invalid-entry-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    await fs.writeFile(path.join(dir, 'report.md'), '# Brief')
    if (entry === 'assets') await fs.mkdir(path.join(dir, entry))
    else if (entry === 'usage.md') await fs.symlink('report.md', path.join(dir, entry))
    else await fs.writeFile(path.join(dir, entry), 'not a report source')
    const { calls } = stubServer(t, () => ({ status: 500 }))
    const { ctx, err } = ctxWith()
    assert.equal(await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx), 2)
    assert.equal(calls.length, 0)
    assert.match(err.join(''), /unsupported report entry/)
  })
}

test('publish rejects unsupported bundle entry with a message stating the slug grammar and case rule', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-ds-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'report.md'), '# Brief')
  await fs.writeFile(path.join(dir, '.DS_Store'), 'not a report source')
  const { calls } = stubServer(t, () => ({ status: 500 }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx), 2)
  assert.equal(calls.length, 0)
  const message = err.join('')
  assert.match(message, /unsupported report entry '\.DS_Store'/)
  assert.match(message, /names are lowercase/)
  assert.match(message, /\[a-z0-9\]\[a-z0-9-\]\*/)
  assert.match(message, /\.DS_Store/)
})

test('publish requires report.md even when the folder has report.html', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-html-only-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'report.html'), '<h1>Brief</h1>')
  const { calls } = stubServer(t, () => ({ status: 500 }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportPublish([dir, '--kind', 'k', '--period', 'p'], ctx), 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /must contain report\.md/)
})

test('publish surfaces server Markdown validation errors without retrying or rendering locally', async (t) => {
  const { file } = await tmpReportFile()
  await fs.writeFile(file, '<script>alert(1)</script>')
  const { calls } = stubServer(t, () => ({ status: 400, json: { error: 'invalid_markdown', detail: 'raw HTML is not accepted' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportPublish([file, '--kind', 'k', '--period', 'p'], ctx), 1)
  assert.equal(calls.length, 1)
  assert.match(err.join(''), /HTTP 400: invalid_markdown - raw HTML is not accepted/)
})

test('publish surfaces the quota error with its make-room guidance', async (t) => {
  const { file } = await tmpReportFile()
  stubServer(t, () => ({ status: 507, json: { error: 'report_quota_exceeded' } }))
  const { ctx, err } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p'], ctx)
  assert.equal(code, 1)
  assert.match(err.join(''), /report quota is full/)
  assert.match(err.join(''), /nothing is auto-pruned/)
})

test('publish forwards an explicit --org (the admin-token form)', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-3', kind: 'k', period: 'p' } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p', '--org', 'acme'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('org'), 'acme')
})

// `--org` was the last argv reader left in the file. `valueFlag()` drops a
// dash-leading value, so the gate blessed `--org -acme` and the request went
// out with no org at all; and `valueFlag()` reads the FIRST occurrence while
// the codec validates the LAST, so a repeated flag validated one org and sent
// another.
test('publish forwards a dash-leading --org rather than dropping it', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-6', kind: 'k', period: 'p' } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p', '--org', '-acme'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('org'), '-acme')
})

test('publish sends the --org the gate validated when the flag repeats', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-7', kind: 'k', period: 'p' } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p', '--org', 'a', '--org', 'b'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('org'), 'b')
})

// The gate accepts any string for --title, so a title whose first character
// is '-' is valid input. Reading it back with `valueFlag()` dropped it and
// published untitled, exit 0, with nothing on stderr to say so.
test('publish carries a --title that starts with a dash', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-4', kind: 'k', period: 'p' } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([file, '--kind', 'k', '--period', 'p', '--title', '-Q3 rollup'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('title'), '-Q3 rollup')
})

test('publish accepts the inline --flag=value form the gate parses', async (t) => {
  const { file } = await tmpReportFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-5', kind: 'k', period: 'p' } } }))
  const { ctx } = ctxWith()
  const code = await runReportPublish([file, '--kind=k', '--period=p', '--title=Weekly'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('kind'), 'k')
  assert.equal(calls[0].url.searchParams.get('period'), 'p')
  assert.equal(calls[0].url.searchParams.get('title'), 'Weekly')
})

/**
 * The receipt one publish prints, for a 201 answer carrying `report`. The run's
 * own argv stays in grammar, so what the receipt renders is what the server sent.
 *
 * @param {TestContext} t
 * @param {Record<string, unknown>} report
 * @returns {Promise<string>}
 */
async function publishReceipt(t, report) {
  const { file } = await tmpReportFile()
  stubServer(t, () => ({ status: 201, json: { report } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportPublish([file, '--kind', 'usage-review', '--period', '2026-W29'], ctx), 0)
  return out.join('')
}

/** The command the receipt hands back, taken from its own line. */
const viewCommand = (/** @type {string} */ text) => (text.match(/^ {2}view: (hyp report get .*)$/m) ?? [])[1] ?? ''

test('the publish receipt quotes a server-authored kind, period and id as one shell word each', async (t) => {
  const text = await publishReceipt(t, {
    id: "rpt-1'; echo pwn", kind: "usage review'; echo pwn", period: "2026-W29' rm -rf x", files: 1, bytes: 12,
  })
  assert.equal(
    viewCommand(text),
    "hyp report get 'usage review'\\''; echo pwn' '2026-W29'\\'' rm -rf x' 'rpt-1'\\''; echo pwn'"
  )
})

// @ref LLP 0225#escape-not-strip [tests]: a control character in a remote value stays escaped where a person reads it, on the prose line as well as inside the quoting
test('the publish receipt lets no raw control byte from the server reach stdout', async (t) => {
  const escChar = String.fromCharCode(0x1b)
  const cr = String.fromCharCode(0x0d)
  const text = await publishReceipt(t, { id: `rpt${escChar}[2K1`, kind: `usage${escChar}[2Kreview`, period: '2026-W29', files: `1${cr}`, bytes: `12${cr}` })
  assert.ok(!text.includes(escChar), 'no raw escape byte reaches stdout')
  assert.ok(!text.includes(cr), 'no raw carriage return reaches stdout')
  assert.equal(viewCommand(text), "hyp report get 'usage\\u001b[2Kreview' 2026-W29 'rpt\\u001b[2K1'")
  // The `where` receipt and the counts beside it are prose, so each takes the
  // escape and not the quoting. The counts are the server's own too.
  assert.match(text, /^published usage\\u001b\[2Kreview\/2026-W29\/rpt\\u001b\[2K1 \(1\\r file\(s\), 12\\r bytes\)$/m)
})

test('the publish receipt is byte-identical for a conforming record', async (t) => {
  assert.equal(
    await publishReceipt(t, { id: 'rpt-1', kind: 'usage-review', period: '2026.07.20', files: 3, bytes: 1200 }),
    'published usage-review/2026.07.20/rpt-1 (3 file(s), 1200 bytes)\n  view: hyp report get usage-review 2026.07.20 rpt-1\n'
  )
})

test('a 201 answer with no id leaves the <id> placeholder bare for the reader to fill in', async (t) => {
  const text = await publishReceipt(t, { kind: 'usage-review', period: '2026-W29', files: 1, bytes: 12 })
  assert.equal(viewCommand(text), 'hyp report get usage-review 2026-W29 <id>')
})

/* ---------- list ---------- */

test('list renders the index newest first and passes filters through', async (t) => {
  const { calls } = stubServer(t, () => ({
    status: 200,
    json: { reports: [
      { id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: 'Weekly', bytes: 1200, publishedAt: '2026-07-20T10:00:00.000Z' },
      { id: 'rpt-a', kind: 'usage-review', period: '2026-W28', title: '', bytes: 900, publishedAt: '2026-07-13T10:00:00.000Z' },
    ] },
  }))
  const { ctx, out } = ctxWith()
  const code = await runReportList(['--kind', 'usage-review', '--limit', '10'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('kind'), 'usage-review')
  assert.equal(calls[0].url.searchParams.get('limit'), '10')
  const text = out.join('')
  assert.match(text, /usage-review\/2026-W29\trpt-b\t1200 bytes\tWeekly/)
  assert.match(text, /usage-review\/2026-W28\trpt-a\t900 bytes/)
})

// Same class as the --title drop above: a dash-leading filter value the gate
// blessed reached the server as no filter at all, so the caller got the
// default listing and exit 0 instead of the server's refusal.
test('list forwards a dash-leading filter value instead of dropping it', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx } = ctxWith()
  const code = await runReportList(['--limit', '-5'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.searchParams.get('limit'), '-5')
})

// @ref LLP 0516#listing-status [tests]: missing status does not imply open
test('list prints each report\'s recommendations, by id, state and page, under its line', async (t) => {
  stubServer(t, () => ({
    status: 200,
    json: { reports: [
      {
        id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: 'Weekly', bytes: 1200, publishedAt: '2026-07-20T10:00:00.000Z',
        recommendations: [
          // A server that reads the page's opening at publish (server LLP 0416), marked applied.
          { id: 'hyprec-0123456789abcdef', page: 'recommendation-batch-the-retries', title: 'Batch the retries', summary: 'Every retry is its own call. One queue fixes it.', status: { state: 'applied', by: 'email:a@b.c', at: '2026-07-21T10:00:00.000Z', via: 'cli' } },
          // A report that predates that, or a page with no heading: id and page alone.
          { id: 'hyprec-fedcba9876543210', page: 'recommendation-tenant-check' },
        ],
      },
      { id: 'rpt-a', kind: 'usage-review', period: '2026-W28', bytes: 900, publishedAt: '2026-07-13T10:00:00.000Z' },
    ] },
  }))
  const { ctx, out } = ctxWith()
  const code = await runReportList([], ctx)
  assert.equal(code, 0)
  const lines = out.join('').split('\n').filter(Boolean)
  assert.deepEqual(lines, [
    '  2026-07-20T10:00:00.000Z\tusage-review/2026-W29\trpt-b\t1200 bytes\tWeekly',
    '      hyprec-0123456789abcdef\t[applied]\trecommendation-batch-the-retries\tBatch the retries',
    '          Every retry is its own call. One queue fixes it.',
    '      hyprec-fedcba9876543210\trecommendation-tenant-check',
    '  2026-07-13T10:00:00.000Z\tusage-review/2026-W28\trpt-a\t900 bytes',
  ])
})

// The server records coverage and truncation on the report record itself
// (`coverage.slices`, `coverage.covered`, `coverage.unenumerated`,
// `truncated`), so the grouped listing marks an incomplete report from the
// one list request, and absent or malformed metadata claims nothing.
test('list marks incomplete coverage, blind days and truncation on the report line, from the one list request', async (t) => {
  const base = { kind: 'usage-review', period: '2026-W29', bytes: 1, publishedAt: 'T' }
  const reports = [
    { ...base, id: 'r-cov', title: 'A', coverage: { slices: 5, covered: 3 } },
    { ...base, id: 'r-blind', title: 'B', coverage: { slices: 4, covered: 4, unenumerated: 2 } },
    { ...base, id: 'r-one', coverage: { slices: 4, covered: 4, unenumerated: 1 } },
    { ...base, id: 'r-trunc', title: 'C', truncated: true },
    { ...base, id: 'r-all', title: 'D', coverage: { slices: 5, covered: 0, unenumerated: 3 }, truncated: true },
    { ...base, id: 'r-full', title: 'E', coverage: { slices: 5, covered: 5 } },
    { ...base, id: 'r-legacy', title: 'F' },
    { ...base, id: 'r-bad', title: 'G', coverage: { slices: 3, covered: 5, unenumerated: -1 }, truncated: 'yes' },
    { ...base, id: 'r-nan', title: 'H', coverage: { slices: '5', covered: 2.5, unenumerated: 1.5 } },
    { ...base, id: 'r-null', title: 'I', coverage: null, truncated: false },
    {
      ...base, id: 'r-rec', title: 'J', coverage: { slices: 2, covered: 1 },
      recommendations: [{ id: 'hyprec-0123456789abcdef', page: 'recommendation-x', title: 'Do X', status: { state: 'open' } }],
    },
  ]
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList([], ctx), 0)
  assert.equal(calls.length, 1)
  const lines = out.join('').split('\n').filter(Boolean)
  assert.deepEqual(lines, [
    '  T\tusage-review/2026-W29\tr-cov\t1 bytes\tA\tincomplete: 3 of 5 slices analyzed',
    '  T\tusage-review/2026-W29\tr-blind\t1 bytes\tB\tincomplete: 2 days not inventoried',
    '  T\tusage-review/2026-W29\tr-one\t1 bytes\tincomplete: 1 day not inventoried',
    '  T\tusage-review/2026-W29\tr-trunc\t1 bytes\tC\tincomplete: generation cut short',
    '  T\tusage-review/2026-W29\tr-all\t1 bytes\tD\tincomplete: 0 of 5 slices analyzed; 3 days not inventoried; generation cut short',
    '  T\tusage-review/2026-W29\tr-full\t1 bytes\tE',
    '  T\tusage-review/2026-W29\tr-legacy\t1 bytes\tF',
    '  T\tusage-review/2026-W29\tr-bad\t1 bytes\tG',
    '  T\tusage-review/2026-W29\tr-nan\t1 bytes\tH',
    '  T\tusage-review/2026-W29\tr-null\t1 bytes\tI',
    '  T\tusage-review/2026-W29\tr-rec\t1 bytes\tJ\tincomplete: 1 of 2 slices analyzed',
    '      hyprec-0123456789abcdef\t[open]\trecommendation-x\tDo X',
  ])

  // --json is the records as the server sent them, coverage included.
  const json = ctxWith()
  assert.equal(await runReportList(['--json'], json.ctx), 0)
  assert.equal(calls.length, 2)
  assert.equal(json.out.join(''), JSON.stringify(reports, null, 2) + '\n')
})

// The words are the dashboard's badges (server LLP 0759). An older server
// sends no `readers`, and nothing is guessed for it.
test('list says who each report is for, from the server\'s readers field only', async (t) => {
  const base = { kind: 'usage-review', period: '2026-W29', bytes: 1, publishedAt: 'T' }
  const reports = [
    { ...base, id: 'r-team', title: 'A', readers: 'team', can_delete: false },
    { ...base, id: 'r-admins', title: 'B', readers: 'admins' },
    { ...base, id: 'r-own', title: 'C', readers: 'person', private: true, owner: 'https://issuer.example#user-1' },
    { ...base, id: 'r-before', title: 'D', readers: 'person_before', private: true, owner: 'https://issuer.example#user-1' },
    { ...base, id: 'r-cut', readers: 'team', truncated: true },
    { ...base, id: 'r-old', title: 'E', private: true, owner: 'https://issuer.example#user-1' },
    { ...base, id: 'r-new', title: 'F', readers: 'a_later_mark' },
    { ...base, id: 'r-bad', title: 'G', readers: { team: true } },
  ]
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList([], ctx), 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(out.join('').split('\n').filter(Boolean), [
    '  T\tusage-review/2026-W29\tr-team\t1 bytes\tA\tFor the team',
    '  T\tusage-review/2026-W29\tr-admins\t1 bytes\tB\tFor admins',
    '  T\tusage-review/2026-W29\tr-own\t1 bytes\tC\tFor you and your admins',
    '  T\tusage-review/2026-W29\tr-before\t1 bytes\tD\tOnly you',
    '  T\tusage-review/2026-W29\tr-cut\t1 bytes\t(no title)\tFor the team\tincomplete: generation cut short',
    '  T\tusage-review/2026-W29\tr-old\t1 bytes\tE',
    '  T\tusage-review/2026-W29\tr-new\t1 bytes\tF',
    '  T\tusage-review/2026-W29\tr-bad\t1 bytes\tG',
  ])

  // --json carries the server's own field, and adds none for an older server.
  const json = ctxWith()
  assert.equal(await runReportList(['--json'], json.ctx), 0)
  assert.equal(json.out.join(''), JSON.stringify(reports, null, 2) + '\n')
})

// @ref LLP 0516#listing-status [tests]: both listings display only explicit server states
for (const flat of [false, true]) {
  test(`list ${flat ? 'flat' : 'grouped'} omits unknown states and preserves explicit states`, async (t) => {
    const states = [undefined, null, {}, { state: '' }, { state: 42 }, { state: 'open' }, { state: 'dismissed' }, { state: 'future_state' }]
    const recommendations = states.map((status, i) => ({ id: `hyprec-${String(i).padStart(16, '0')}`, page: `recommendation-${i}`, status }))
    stubServer(t, () => ({ status: 200, json: flat
      ? { recommendations }
      : { reports: [{ id: 'rpt-a', recommendations }] } }))
    const { ctx, out } = ctxWith()
    assert.equal(await runReportList(flat ? ['--recommendations'] : [], ctx), 0)
    const lines = out.join('').split('\n').filter((line) => line.includes('hyprec-'))
    assert.equal(lines.length, states.length)
    for (const line of lines.slice(0, 5)) assert.doesNotMatch(line, /\[/)
    assert.match(lines[5], /\t\[open\]\t/)
    assert.match(lines[6], /\t\[dismissed\]\t/)
    assert.match(lines[7], /\t\[future_state\]\t/)
  })
}

test('list drops a members filter carried by the configured remote URL', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx } = ctxWith()
  ctx.config.query.remotes.prod.url = 'https://hyp.internal?personal=members&keep=1'
  assert.equal(await runReportList(['--kind', 'usage-review'], ctx), 0)
  assert.equal(calls[0].url.search, '?keep=1&kind=usage-review')
})

/* ---------- list --recommendations / --status ---------- */

/** The flat listing the server's `_recommendations` route answers with. */
const FLAT_ROWS = [
  {
    id: 'hyprec-0123456789abcdef', page: 'recommendation-batch-the-retries', title: 'Batch the retries', summary: 'Every retry is its own call. One queue fixes it.',
    status: { state: 'in_progress', by: 'email:a@b.c', at: '2026-07-21T10:00:00.000Z', via: 'dashboard' },
    standalone: false,
    report: { id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: 'Weekly', publishedAt: '2026-07-20T10:00:00.000Z' },
  },
  {
    id: 'hyprec-fedcba9876543210', page: 'recommendation-no-python3', title: 'No python3 on the runner',
    standalone: true,
    report: { id: 'rpt-s', kind: 'recommendation', period: '2026-10-03', title: 'No python3 on the runner', publishedAt: '2026-10-03T09:00:00.000Z' },
  },
]

test('list --recommendations lists recommendations flat from the _recommendations route, standalone rows saying so', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    assert.equal(url.pathname, '/v1/reports/_recommendations')
    return { status: 200, json: { recommendations: FLAT_ROWS } }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList(['--recommendations', '--kind', 'usage-review', '--limit', '5'], ctx), 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.searchParams.get('kind'), 'usage-review')
  assert.equal(calls[0].url.searchParams.get('limit'), '5')
  assert.equal(calls[0].url.searchParams.has('status'), false)
  assert.deepEqual(out.join('').split('\n').filter(Boolean), [
    '  hyprec-0123456789abcdef\t[in_progress]\t2026-07-20T10:00:00.000Z\tusage-review/2026-W29/rpt-b\tBatch the retries',
    '      Every retry is its own call. One queue fixes it.',
    '  hyprec-fedcba9876543210\t2026-10-03T09:00:00.000Z\tstandalone\tNo python3 on the runner',
  ])
})

test('list --status filters on the server, implies --recommendations, and refuses a state the server has not got', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendations: [] } }))
  const { ctx, out, err } = ctxWith()
  assert.equal(await runReportList(['--status', 'open,in_progress'], ctx), 0)
  assert.equal(calls[0].url.pathname, '/v1/reports/_recommendations')
  assert.equal(calls[0].url.searchParams.get('status'), 'open,in_progress')
  assert.match(out.join(''), /no recommendations match/)
  assert.equal(await runReportList(['--status', 'done'], ctx), 2)
  assert.match(err.join(''), /--status expects open\|in_progress\|applied\|dismissed \(got done\)/)
  assert.equal(calls.length, 1, 'the refused state never reaches the server')
})

test('list --recommendations --json prints the rows as the server sent them', async (t) => {
  stubServer(t, () => ({ status: 200, json: { recommendations: FLAT_ROWS } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList(['--recommendations', '--json'], ctx), 0)
  assert.deepEqual(JSON.parse(out.join('')), FLAT_ROWS)
})

test('list escapes server text for the terminal; --json stays byte-exact (LLP 0225)', async (t) => {
  // Every listed field is remote-authored, and the listing is what pairs a
  // title with the id a reader pastes into `hyp fix`: a `\r` plus SGR
  // in a title could repaint the line to show that title beside another id.
  const hostile = 'Weekly\r\u001b[31mrec-aaaaaaaaaaaaaaaa\u001b[0m'
  stubServer(t, () => ({
    status: 200,
    json: { reports: [{
      id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: hostile, bytes: 1200, publishedAt: '2026-07-20T10:00:00.000Z',
      recommendations: [
        { id: 'hyprec-0123456789abcdef', page: 'recommendation-x', title: 'Batch\u001b[2Kthe retries', summary: 'One queue.\u0007' },
      ],
    }] },
  }))
  {
    const { ctx, out } = ctxWith()
    assert.equal(await runReportList([], ctx), 0)
    const text = out.join('')
    assert.ok(!text.includes('\u001b') && !text.includes('\r') && !text.includes('\u0007'))
    assert.match(text, /Weekly\\r\\u001b\[31mrec-aaaaaaaaaaaaaaaa/)
    assert.match(text, /Batch\\u001b\[2Kthe retries/)
    assert.match(text, /One queue\.\\u0007/)
  }
  // The machine render keeps the captured bytes.
  {
    const { ctx, out } = ctxWith()
    assert.equal(await runReportList(['--json'], ctx), 0)
    assert.equal(JSON.parse(out.join(''))[0].title, hostile)
  }
})

test('list --json prints the raw records', async (t) => {
  const reports = [{ id: 'rpt-a', kind: 'k', period: 'p', bytes: 1, publishedAt: 'x' }]
  stubServer(t, () => ({ status: 200, json: { reports } }))
  const { ctx, out } = ctxWith()
  const code = await runReportList(['--json'], ctx)
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(out.join('')), reports)
})

test('list with no reports points at publish', async (t) => {
  stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx, out } = ctxWith()
  const code = await runReportList([], ctx)
  assert.equal(code, 0)
  assert.match(out.join(''), /no reports published/)
})

test('an unknown remote target is rejected before any network call', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx, err } = ctxWith()
  const code = await runReportList(['--remote', 'staging'], ctx)
  assert.equal(code, 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /unknown remote target 'staging'/)
})

// The target selects which server the credential and the request go to, so
// reading it out of raw argv rather than the gate is the same class as the
// `--org` repeat: `valueFlag()` takes the FIRST occurrence, the codec keeps
// the LAST, so the gate validated one server and the call went to another.
// On `report delete` that is a destructive call against an unblessed scope.
test('list resolves the --remote the gate validated when the flag repeats', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx } = ctxWith({ HYP_REMOTE_TOKEN_BACKUP: 'tok-backup' })
  ctx.config.query.remotes.backup = { url: 'https://backup.internal' }
  const code = await runReportList(['--remote', 'prod', '--remote', 'backup'], ctx)
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.origin, 'https://backup.internal')
  assert.equal(calls[0].headers.authorization, 'Bearer tok-backup')
})

// A dash-leading target is a token the gate blessed, so it must reach the
// registry lookup and be named in the refusal, not be dropped into a generic
// "expects a target name" that never says which token was rejected.
test('list names a dash-leading --remote in the refusal', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  const { ctx, err } = ctxWith()
  const code = await runReportList(['--remote', '-staging'], ctx)
  assert.equal(code, 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /unknown remote target '-staging'/)
})

test('a 401 on an env-override token explains that re-login cannot fix it', async (t) => {
  stubServer(t, () => ({ status: 401, json: { error: 'unauthorized' } }))
  const { ctx, err } = ctxWith()
  const code = await runReportList([], ctx)
  assert.equal(code, 1)
  assert.match(err.join(''), /re-login cannot fix an env override/)
})

/* ---------- get ---------- */

test('get fetches the entry document to stdout', async (t) => {
  const body = new TextEncoder().encode('<h1>report</h1>')
  const { calls } = stubServer(t, () => ({ status: 200, body }))
  const { ctx, out } = ctxWith()
  const code = await runReportGet(['usage-review', '2026-W29', 'rpt-1'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.pathname, '/v1/reports/usage-review/2026-W29/rpt-1/')
  assert.equal(out.join(''), '<h1>report</h1>')
})

test('get fetches a named artifact and saves it with --output', async (t) => {
  const body = new TextEncoder().encode('binary-ish')
  const { calls } = stubServer(t, () => ({ status: 200, body }))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-out-'))
  const outFile = path.join(dir, 'chart.png')
  const { ctx, out, err } = ctxWith()
  const code = await runReportGet(['k', 'p', 'rpt-1', 'assets/chart.png', '--output', outFile], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].url.pathname, '/v1/reports/k/p/rpt-1/assets/chart.png')
  assert.equal(await fs.readFile(outFile, 'utf8'), 'binary-ish')
  assert.equal(out.join(''), '')
  assert.match(err.join(''), /saved 10 bytes/)
})

// `valueFlag()` takes the FIRST occurrence of a flag; the codec keeps the LAST.
// So the gate validated one path and the bytes landed at another, exit 0 with
// `saved N bytes to <the other file>` on stderr. Same class as the `--org`
// repeat above.
test('get writes to the --output the gate validated when the flag repeats', async (t) => {
  const body = new TextEncoder().encode('binary-ish')
  stubServer(t, () => ({ status: 200, body }))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-report-out-'))
  const first = path.join(dir, 'first.png')
  const last = path.join(dir, 'last.png')
  const { ctx } = ctxWith()
  const code = await runReportGet(['k', 'p', 'rpt-1', '--output', first, '--output', last], ctx)
  assert.equal(code, 0)
  assert.equal(await fs.readFile(last, 'utf8'), 'binary-ish')
  await assert.rejects(fs.access(first))
})

test('get reports an unknown report from the server error body', async (t) => {
  stubServer(t, () => ({ status: 404, json: { error: 'unknown_report' } }))
  const { ctx, err } = ctxWith()
  const code = await runReportGet(['k', 'p', 'rpt-x'], ctx)
  assert.equal(code, 1)
  assert.match(err.join(''), /HTTP 404: unknown_report/)
})

/* ---------- fix ---------- */

// `hyp fix` launches through the seams `hyp ask` uses (status probe,
// PATH probe, spawn, prompt), so the tests inject all four and check what
// reaches them: which id was resolved, which page was fetched, and what the
// client was started with.
// @ref LLP 0414#id-is-the-handle [tests]: a bare id resolves to its report and page with nothing else in hand

const REC = 'hyprec-0123456789abcdef'
const REPORT = { id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: 'Weekly', bytes: 1200, publishedAt: '2026-07-20T10:00:00.000Z' }
const PAGE = '# Batch the retries\n\nEvery retry is its own call.\n'

/** The citations a server attaches at publish (server LLP 0419), as the record lists them. */
const CITED = {
  evidence: [
    { sessionId: 'sess-1', chainId: null, messageId: 'msg-1', toolCallId: null, day: '2026-07-14', note: 'three retries of one edit in a row' },
    { sessionId: 'sess-2', chainId: 'agent-7', messageId: 'msg-9', toolCallId: 'call-3', day: '2026-07-15', note: 'the retried call itself' },
  ],
  basis: [
    { agent: 'coordinator', query: "SELECT COUNT(*) FROM ai_gateway_messages WHERE tool_name = 'edit'" },
    { agent: 'subagent-2', query: 'SELECT session_id FROM ai_gateway_messages LIMIT 5' },
  ],
}

/**
 * A reports plane holding one report with one recommendation. `md` false
 * publishes the page as HTML only; `opening` lists the page's title and
 * thesis on the record, as a server that reads them at publish does;
 * `cited` attaches `CITED` to the entry on both the listing and the resolve
 * route, as a server that verified them does; an object attaches exactly the
 * lists it names, for a recommendation the server cited one way only.
 *
 * @param {TestContext} t
 * @param {{ md?: boolean, opening?: boolean, cited?: boolean | Partial<typeof CITED> }} [opts]
 */
function stubFixServer(t, { md = true, opening = false, cited = false } = {}) {
  const citations = cited === true ? CITED : cited || {}
  const listed = {
    ...(opening
      ? { id: REC, page: 'recommendation-batch-the-retries', title: 'Batch the retries', summary: 'Every retry is its own call. One queue fixes it.' }
      : { id: REC, page: 'recommendation-batch-the-retries' }),
    ...citations,
  }
  return stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === '/v1/reports') return { status: 200, json: { reports: [{ ...REPORT, recommendations: [listed] }] } }
    if (p === `/v1/reports/_recommendations/${REC}`) return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', ...citations }, report: REPORT } }
    if (p.startsWith('/v1/reports/_recommendations/')) return { status: 404, json: { error: 'unknown_recommendation' } }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md') {
      return md ? { status: 200, body: new TextEncoder().encode(PAGE) } : { status: 404, json: { error: 'not_found' } }
    }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.html') {
      return { status: 200, body: new TextEncoder().encode('<h1>Batch the <em>retries</em></h1>') }
    }
    return { status: 404, json: { error: 'not_found' } }
  })
}

/**
 * The injected seams: one attached client, a recording spawn, and a scripted prompt.
 * @param {{ launchers?: any[], pick?: (spec: any) => Promise<string | number> }} [opts]
 */
function fixDeps({ launchers = [{ client: 'claude', label: 'Claude Code', bin: 'claude', binPath: '/bin/claude', args: ['{prompt}'] }], pick = async () => { throw new Error('unexpected prompt') } } = {}) {
  /** @type {any[]} */ const launches = []
  /** @type {any[]} */ const prompts = []
  return {
    launches,
    prompts,
    deps: /** @type {any} */ ({
      collectStatus: async () => ({ clients: [{ name: 'claude', attached: true }, { name: 'codex', attached: true }] }),
      resolveLaunchers: async () => launchers,
      launchClient: async (/** @type {any} */ args) => { launches.push(args); return { ok: true, code: 0 } },
      select: async (/** @type {any} */ spec) => { prompts.push(spec); return pick(spec) },
    }),
  }
}

/** @param {TestContext} t */
async function generateFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-generate-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  for (const client of ['claude', 'codex']) {
    const dir = path.join(home, `.${client}`, 'skills', 'hypaware-report')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Report skill\n')
  }
  // The caller's directory is deliberately outside HOME: the whole point of
  // this command is that the client starts where it was typed, so a fixture
  // where cwd and HOME are the same path cannot tell a preserved cwd from a
  // relocation into a HypAware-owned folder.
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-generate-cwd-'))
  t.after(() => fs.rm(cwd, { recursive: true, force: true }))
  const io = ctxWith({ HOME: home, HYP_HOME: undefined })
  io.ctx.config = { version: 2 }
  io.ctx.cwd = cwd
  return { ...io, home, cwd }
}

test('generate launches locally with the skill and preserves optional instructions verbatim', async (t) => {
  const { ctx, home, cwd: where } = await generateFixture(t)
  const { calls } = stubServer(t, () => { throw new Error('generation must not contact a server') })
  const { deps, launches } = fixDeps()
  // A sentinel the command never reads: it can only reach the spawn by being
  // passed through, so its presence is the environment's inheritance, which
  // comparing ctx.env to itself could never show.
  ctx.env.HYP_TEST_INHERITED = 'sentinel'
  const instructions = 'Cover August 2026\nFocus on `debugging`, $HOME, and "retries".'
  assert.equal(await runReportGenerate([instructions], ctx, deps), 0)
  assert.equal(calls.length, 0)
  assert.equal(launches.length, 1)
  const { cwd, prompt, env } = launches[0]
  assert.equal(cwd, where)
  assert.notEqual(cwd, home)
  assert.ok((await fs.stat(cwd)).isDirectory())
  assert.ok(prompt.includes(JSON.stringify(path.join(home, '.claude', 'skills', 'hypaware-report', 'SKILL.md'))))
  // The destination the skill is told to write into is the caller's
  // directory, not HOME and not a directory the CLI chose.
  assert.ok(prompt.includes(JSON.stringify(where)))
  assert.ok(prompt.endsWith(instructions))
  assert.equal(env.HYP_TEST_INHERITED, 'sentinel')
  // The CLI creates no workspace: neither a state directory under HOME nor
  // anything at all in the directory it was typed in.
  await assert.rejects(fs.stat(path.join(home, '.hyp')), { code: 'ENOENT' })
  assert.deepEqual(await fs.readdir(where), [])
})

test('generate preserves cwd and environment even with a custom or relative HYP_HOME', async (t) => {
  const { ctx, home } = await generateFixture(t)
  ctx.env.HYP_HOME = path.join(home, 'custom')
  const { deps, launches } = fixDeps()
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches[0].cwd, ctx.cwd)
  assert.match(launches[0].prompt, /default reporting period/)
  assert.doesNotMatch(launches[0].prompt, /Additional instructions/)
  ctx.env.HYP_HOME = 'relative-home'
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches[1].cwd, ctx.cwd)
  assert.equal(launches[1].env.HYP_HOME, 'relative-home')
})

test('generate telemetry distinguishes a launch failure from success without recording instructions', async (t) => {
  const { ctx } = await generateFixture(t)
  const captured = []
  const provider = new TracerProvider({
    resource: { attributes: {} },
    exporters: [{ exportBatch(spans) { captured.push(...spans) } }],
  })
  provider.register()
  t.after(() => provider.shutdown())
  const { deps } = fixDeps()
  assert.equal(await runReportGenerate(['private-instruction-marker'], ctx, deps), 0)
  deps.launchClient = async () => ({ ok: false, error: 'ENOENT' })
  assert.equal(await runReportGenerate([], ctx, deps), 1)
  const spans = captured.filter((span) => span.name === 'report.generate')
  assert.equal(spans.length, 2)
  assert.equal(spans[0].attributes.status, 'ok')
  assert.equal(spans[0].status.code, SpanStatusCode.OK)
  assert.equal(spans[1].attributes.error_kind, 'client-launch')
  assert.equal(spans[1].status.code, SpanStatusCode.ERROR)
  assert.ok(!JSON.stringify(spans).includes('private-instruction-marker'))
})

test('generate rejects invalid arguments before probing or launching', async () => {
  for (const args of [['--unknown'], ['one', 'two']]) {
    const { ctx } = ctxWith()
    const { deps, launches } = fixDeps()
    deps.collectStatus = async () => { throw new Error('must not probe') }
    deps.resolveLaunchers = async () => { throw new Error('must not resolve') }
    assert.equal(await runReportGenerate(args, ctx, deps), 2)
    assert.equal(launches.length, 0)
  }
})

test('generate requires an available client with an installed report skill', async (t) => {
  const { ctx, home, err } = await generateFixture(t)
  await fs.rm(path.join(home, '.claude'), { recursive: true })
  const { deps, launches } = fixDeps()
  assert.equal(await runReportGenerate([], ctx, deps), 1)
  assert.equal(launches.length, 0)
  assert.match(err.join(''), /no recorded client with the hypaware-report skill/)
  await assert.rejects(fs.stat(path.join(home, '.hyp')), { code: 'ENOENT' })
})

test('generate chooses a client on a terminal and uses the first without a TUI', async (t) => {
  const { ctx } = await generateFixture(t)
  const launchers = [
    { client: 'claude', label: 'Claude', bin: 'claude', binPath: '/bin/claude', args: ['{prompt}'] },
    { client: 'codex', label: 'Codex', bin: 'codex', binPath: '/bin/codex', args: ['{prompt}'] },
  ]
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches, prompts } = fixDeps({ launchers, pick: async () => 'codex' })
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches[0].launcher.client, 'codex')
  assert.match(launches[0].prompt, /\.codex/)
  assert.equal(prompts.length, 1)
  ctx.env.HYP_NO_TUI = '1'
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches[1].launcher.client, 'claude')
  assert.equal(prompts.length, 1)
})

test('generate cancellation does not create a directory or start a client', async (t) => {
  const { ctx, home, out } = await generateFixture(t)
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches } = fixDeps({
    launchers: [
      { client: 'claude', label: 'Claude' },
      { client: 'codex', label: 'Codex' },
    ],
    pick: async () => { throw new PromptCancelledError() },
  })
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches.length, 0)
  await assert.rejects(fs.stat(path.join(home, '.hyp')), { code: 'ENOENT' })
  // A picker answer that is not one of the clients it offered exits the same
  // way rather than throwing past the command: the user sees 'Nothing
  // started.', not a stack trace, and no client is spawned. Only the output
  // of this second run is inspected; the cancel above already wrote the same
  // line, so asserting over the whole buffer would pass without it.
  const before = out.length
  deps.select = async () => 'a-client-that-was-never-offered'
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.equal(launches.length, 0)
  assert.match(out.slice(before).join(''), /Nothing started\./)
})

test('generate reports spawn failures', async (t) => {
  const { ctx, err } = await generateFixture(t)
  const { deps } = fixDeps()
  deps.launchClient = async () => ({ ok: false, error: 'ENOENT' })
  assert.equal(await runReportGenerate([], ctx, deps), 1)
  assert.match(err.join(''), /could not start claude: ENOENT/)
})

test('fix <id> resolves the id, checks the page exists, and starts the client here with the read command', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, out } = ctxWith()
  ctx.cwd = '/work/repo'
  const { deps, launches } = fixDeps()
  const code = await runReportFix([REC], ctx, deps)
  assert.equal(code, 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    `/v1/reports/_recommendations/${REC}`,
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md',
  ])
  assert.equal(launches.length, 1)
  assert.equal(launches[0].cwd, '/work/repo')
  assert.equal(launches[0].launcher.client, 'claude')
  assert.match(launches[0].prompt, new RegExp('^Run `hyp recommendation get ' + REC + '` and read its output\\.'))
  assert.match(launches[0].prompt, /"Batch the retries"/)
  assert.match(launches[0].prompt, /usage-review\/2026-W29, "Weekly"/)
  assert.doesNotMatch(launches[0].prompt, /hyp sql/, 'no basis, so no re-run hint')
  assert.match(out.join(''), /Starting Claude Code on "Batch the retries"/)
})

// @ref LLP 0414#page-is-the-brief [tests]: nothing is written under HYP_HOME; the client is pointed at the same read a session makes on its own
test('fix writes nothing to disk and carries the target flags into the read command', async (t) => {
  stubFixServer(t, { cited: true })
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-fix-'))
  t.after(() => fs.rm(hypHome, { recursive: true, force: true }))
  const { ctx } = ctxWith({ HYP_HOME: hypHome })
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC, '--org', 'acme', '--remote', 'prod'], ctx, deps), 0)
  assert.deepEqual(await fs.readdir(hypHome), [])
  assert.match(launches[0].prompt, new RegExp('^Run `hyp recommendation get ' + REC + ' --org acme --remote prod` and read its output\\.'))
  assert.match(launches[0].prompt, /Re-run the queries with `hyp sql --remote prod --org acme`/)
})

// A bare run carries no `--remote` into readCommand (targetFlags only echoes
// what was typed), so the re-run hint must still name a concrete target -
// otherwise the client has nothing to substitute and queries the local cache.
test('fix with no --remote names the resolved default target in the re-run hint, not a placeholder', async (t) => {
  stubFixServer(t, { cited: true })
  const { ctx } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.match(launches[0].prompt, /Re-run the queries with `hyp sql --remote prod`/)
  assert.doesNotMatch(launches[0].prompt, /<target>/)
})

// The client reads the prompt and the output of the `hyp report get` the prompt
// tells it to run, and with evidence and no basis the prompt carries no re-run
// hint, so that output is its only remote guidance.
// @ref LLP 0414#page-is-the-brief [tests]: the citations tail names this run's resolved target, so the read the prompt sends the client to make is runnable
test('fix on a recommendation with evidence and no basis shows the client no <target>, by either route', async (t) => {
  stubFixServer(t, { cited: { evidence: CITED.evidence } })
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC], ctxWith().ctx, deps), 0)
  assert.doesNotMatch(launches[0].prompt, /hyp sql/, 'no basis, so no re-run hint in the prompt')
  assert.doesNotMatch(launches[0].prompt, /<target>/)
  // The read the prompt names, made the way the client makes it.
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  const printed = out.join('')
  assert.doesNotMatch(printed, /<target>/)
  assert.match(printed, /look it up with `hyp sql --remote prod` against `ai_gateway_messages`/)
})

// The appendix carries the org scope the same way the prompt does, so the
// command it hands over reaches the population the report was measured over.
test('the citations tail names the resolved remote and the org scope, shell-quoted', async (t) => {
  stubFixServer(t, { cited: true })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC, '--org', 'acme corp', '--remote', 'prod'], ctx), 0)
  const printed = out.join('')
  assert.doesNotMatch(printed, /<target>/)
  assert.match(printed, /look it up with `hyp sql --remote prod --org 'acme corp'` against/)
  assert.match(printed, /Re-run them with `hyp sql --remote prod --org 'acme corp'`, keeping the report's date filters\./)
})

/**
 * Split a `shellWord`-quoted flag string the way a shell splits it, so a hint
 * is checked as the argv the launched client's `hyp` process receives rather
 * than as the text of the sentence carrying it.
 *
 * @param {string} s
 * @returns {string[]}
 */
function shellSplit(s) {
  /** @type {string[]} */ const words = []
  let word = ''
  let quoted = false
  let started = false
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]
    if (c === "'") { quoted = !quoted; started = true; continue }
    if (!quoted && c === '\\') { i += 1; word += s[i] ?? ''; started = true; continue }
    if (!quoted && /\s/.test(c)) {
      if (started) words.push(word)
      word = ''
      started = false
      continue
    }
    word += c
    started = true
  }
  if (started) words.push(word)
  return words
}

/**
 * Every `hyp sql` hint in a piece of emitted text, as its flag words.
 *
 * @param {string} text
 * @returns {string[][]}
 */
function queryHints(text) {
  return [...text.matchAll(/`hyp sql ([^`]*)`/g)].map((m) => shellSplit(m[1]))
}

// `--org=` is the admin single-org form the reports plane takes and the query
// plane has no form for, so a hint naming it is a command `hyp sql`
// rejects. Both routes to the hint are checked, and as argv rather than text:
// a naive split reads the emitted `''` as a two-character org and passes.
test('the admin single-org form yields a query hint hyp sql accepts, by either route', async (t) => {
  const { calls } = stubFixServer(t, { cited: true })
  const { ctx } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC, '--org', '', '--remote', 'prod'], ctx, deps), 0)
  // The run's own scope is untouched: the reports plane still gets `org=`.
  assert.equal(calls.at(-1)?.url.searchParams.get('org'), '')
  // The citations tail is the other route to the same builder, and the client
  // reads it too: the prompt's first instruction is to run `hyp report get`.
  const { ctx: getCtx, out } = ctxWith()
  assert.equal(await runReportGet([REC, '--org', '', '--remote', 'prod'], getCtx), 0)
  const hints = [...queryHints(launches[0].prompt), ...queryHints(out.join(''))]
  assert.equal(hints.length, 3)
  for (const argv of hints) {
    assert.equal(parseControlFlags(argv).ok, true, `hyp sql refuses '${argv.join(' ')}'`)
    assert.deepEqual(argv, ['--remote', 'prod'])
  }
})

// The gate is on emptiness, not on truthiness of some other kind: `*` (read
// every org the account may read) is a scope the hint must keep naming.
test('fix keeps an --org * scope in the re-run hint', async (t) => {
  stubFixServer(t, { cited: true })
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC, '--org', '*', '--remote', 'prod'], ctxWith().ctx, deps), 0)
  assert.match(launches[0].prompt, /Re-run the queries with `hyp sql --remote prod --org '\*'`/)
})

test('fix falls back to the HTML page when the report has no Markdown one', async (t) => {
  const { calls } = stubFixServer(t, { md: false })
  const { ctx } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.equal(calls.at(-1)?.url.pathname, '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.html')
  assert.match(launches[0].prompt, /"Batch the retries"/)
})

// @ref LLP 0414#page-is-the-brief [tests]: `hyp report get <rec-id>` is the one read of a recommendation, citations under the page
test('get <rec-id> prints the page with the record\'s evidence and basis under it', async (t) => {
  const { calls } = stubFixServer(t, { cited: true })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    `/v1/reports/_recommendations/${REC}`,
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md',
  ])
  const printed = out.join('')
  assert.ok(printed.startsWith(PAGE), 'the page comes first, unchanged')
  const tail = printed.slice(PAGE.length)
  assert.match(tail, /^\n---\n\n## Citations from the report record\n/)
  assert.match(tail, /### Evidence\n[\s\S]*\n1\. three retries of one edit in a row \(session sess-1, message msg-1, 2026-07-14\)\n2\. the retried call itself \(session sess-2, chain agent-7, message msg-9, tool call call-3, 2026-07-15\)\n/)
  assert.match(tail, /### Basis\n[\s\S]*Run by coordinator:\n\n```sql\nSELECT COUNT\(\*\) FROM ai_gateway_messages WHERE tool_name = 'edit'\n```\n/)
  assert.match(tail, /Run by subagent-2:\n\n```sql\nSELECT session_id FROM ai_gateway_messages LIMIT 5\n```\n/)
})

// @ref LLP 0461#status-is-visible [tests]: a record with no citations and no status still ends in a Status section reading open
test('get <rec-id> prints the page with only the Status tail when the record carries no citations, and saves with --output', async (t) => {
  stubFixServer(t)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-get-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const expected = `${PAGE}\n---\n\n## Status\n\nState: open (never marked)\n`
  {
    const { ctx, out } = ctxWith()
    assert.equal(await runReportGet([REC], ctx), 0)
    assert.equal(out.join(''), expected)
    assert.doesNotMatch(out.join(''), /Citations from the report record/)
  }
  {
    const { ctx, err } = ctxWith()
    const output = path.join(dir, 'rec.md')
    assert.equal(await runReportGet([REC, '--output', output], ctx), 0)
    assert.equal(await fs.readFile(output, 'utf8'), expected)
    assert.match(err.join(''), /saved \d+ bytes to /)
  }
})

test('get <rec-id> on an HTML-only page keeps the output HTML: the citations sit in one escaped <pre>', async (t) => {
  stubFixServer(t, { md: false, cited: true })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  const printed = out.join('')
  assert.ok(printed.startsWith('<h1>Batch the <em>retries</em></h1>\n<pre>'))
  assert.match(printed, /## Citations from the report record/)
  assert.match(printed, /<\/pre>\n$/)
  assert.doesNotMatch(printed.slice(printed.indexOf('<pre>') + 5), /<(?!\/pre>)/, 'nothing inside the pre opens a tag')
})

test('get <rec-id> refuses extra positionals and reports an unknown id like fix does', async (t) => {
  stubFixServer(t)
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runReportGet([REC, 'extra'], ctx), 2)
    assert.match(err.join(''), /is a recommendation id and takes no other positional/)
  }
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runReportGet(['hyprec-ffffffffffffffff'], ctx), 1)
    assert.match(err.join(''), /hyp report get: no recommendation 'hyprec-ffffffffffffffff' in this org/)
  }
})

test('get <kind> <period> <id> stays a report read when the kind is spelled like a recommendation id', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, body: new TextEncoder().encode('<h1>r</h1>') }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC, '2026-W29', 'rpt-b'], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [`/v1/reports/${REC}/2026-W29/rpt-b/`])
  assert.equal(out.join(''), '<h1>r</h1>')
})

test('get <rec-id> fences a basis query longer than any backtick run inside it', async (t) => {
  const query = 'SELECT 1 /*\n```\n*/'
  stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === `/v1/reports/_recommendations/${REC}`) return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', basis: [{ agent: '', query }] }, report: REPORT } }
    return { status: 200, body: new TextEncoder().encode(PAGE) }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  assert.ok(out.join('').includes(`\n\`\`\`\`sql\n${query}\n\`\`\`\`\n`), 'a four-backtick fence holds the three-backtick line')
})

test('fix with an unknown id exits 1 and points at the listing, before any launch', async (t) => {
  stubFixServer(t)
  const { ctx, err } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix(['hyprec-ffffffffffffffff'], ctx, deps), 1)
  // The skew reading is conditional on the id being on that listing, so a
  // genuinely bad id still reads as a bad id and not as an old server.
  assert.match(err.join(''), /no recommendation 'hyprec-ffffffffffffffff' in this org - list them with 'hyp recommendation list'; if it is on that listing,/)
  assert.equal(launches.length, 0)
})

test('fix against a server predating the resolve route names the version skew, not just a bad id', async (t) => {
  // A server without GET /v1/reports/_recommendations/<id> answers a listed
  // id with the same 404 an unknown one gets.
  stubServer(t, () => ({ status: 404, json: { error: 'not_found', detail: 'no route for GET /v1/reports/_recommendations/:id' } }))
  const { ctx, err } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC], ctx, deps), 1)
  const message = err.join('')
  assert.match(message, /cannot resolve recommendation ids/)
  assert.match(message, /is the server up to date\?/)
  assert.equal(launches.length, 0)
})

test('fix refuses a token that is not a recommendation id without a round trip', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, err } = ctxWith()
  assert.equal(await runReportFix(['rpt-b'], ctx, fixDeps().deps), 2)
  assert.match(err.join(''), /'rpt-b' is not a recommendation id/)
  assert.equal(calls.length, 0)
})

test('get and fix still admit the pre-rename rec- form and pass it to the server as typed; the picker admits a listed one', async (t) => {
  // Server LLP 0432 renamed the prefix to hyprec-; an older server lists
  // rec- ids and a token copied before the rename is still rec-. The CLI
  // never rewrites an id, so the server (which reads both) sees what the
  // user held.
  const OLD = 'rec-0123456789abcdef'
  const { calls } = stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === '/v1/reports') return { status: 200, json: { reports: [{ ...REPORT, recommendations: [{ id: OLD, page: 'recommendation-batch-the-retries' }] }] } }
    if (p === `/v1/reports/_recommendations/${OLD}`) return { status: 200, json: { recommendation: { id: OLD, page: 'recommendation-batch-the-retries' }, report: REPORT } }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md') return { status: 200, body: new TextEncoder().encode(PAGE) }
    return { status: 404, json: { error: 'not_found' } }
  })
  {
    const { ctx, out } = ctxWith()
    assert.equal(await runReportGet([OLD], ctx), 0)
    assert.equal(out.join(''), `${PAGE}\n---\n\n## Status\n\nState: open (never marked)\n`)
    assert.equal(calls[0].url.pathname, `/v1/reports/_recommendations/${OLD}`)
  }
  {
    const { ctx } = ctxWith()
    const { deps, launches } = fixDeps()
    assert.equal(await runReportFix([OLD], ctx, deps), 0)
    assert.match(launches[0].prompt, new RegExp('`hyp recommendation get ' + OLD + '`'))
  }
  {
    const { ctx } = ctxWith()
    ctx.stdin.isTTY = true
    ctx.stdout.isTTY = true
    const { deps, launches, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => spec.options[0].value })
    assert.equal(await runReportFix([], ctx, deps), 0)
    assert.deepEqual(prompts[1].options, [{ value: OLD, label: 'batch the retries', summary: OLD }])
    assert.equal(launches.length, 1)
  }
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runReportFix(['xrec-0123456789abcdef'], ctx, fixDeps().deps), 2)
    assert.match(err.join(''), /is not a recommendation id .*hyprec-qcyx22sjav/)
  }
})

test('get and fix admit the ten-character base32 id a server minting under its LLP 0690 lists, and still refuse near misses', async (t) => {
  // Server LLP 0690 shortened the digest spelling to ten Crockford base32
  // characters; the hex forms above stay valid on reports published before
  // it. The CLI's grammar is whatever a live server mints, so both pass.
  const SHORT = 'hyprec-qcyx22sjav'
  const { calls } = stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === '/v1/reports') return { status: 200, json: { reports: [{ ...REPORT, recommendations: [{ id: SHORT, page: 'recommendation-batch-the-retries' }] }] } }
    if (p === `/v1/reports/_recommendations/${SHORT}`) return { status: 200, json: { recommendation: { id: SHORT, page: 'recommendation-batch-the-retries' }, report: REPORT } }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md') return { status: 200, body: new TextEncoder().encode(PAGE) }
    return { status: 404, json: { error: 'not_found' } }
  })
  {
    const { ctx, out } = ctxWith()
    assert.equal(await runReportGet([SHORT], ctx), 0)
    assert.equal(out.join(''), `${PAGE}\n---\n\n## Status\n\nState: open (never marked)\n`)
    assert.equal(calls[0].url.pathname, `/v1/reports/_recommendations/${SHORT}`)
  }
  {
    const { ctx } = ctxWith()
    const { deps, launches } = fixDeps()
    assert.equal(await runReportFix([SHORT], ctx, deps), 0)
    assert.match(launches[0].prompt, new RegExp('`hyp recommendation get ' + SHORT + '`'))
  }
  for (const near of ['hyprec-qcyx22sja', 'hyprec-qcyx22sjavv', 'hyprec-qcyx22sjai', 'hyprec-QCYX22SJAV', 'rec-qcyx22sjav']) {
    const { ctx, err } = ctxWith()
    assert.equal(await runReportFix([near], ctx, fixDeps().deps), 2, near)
    assert.match(err.join(''), /is not a recommendation id/)
  }
})

test('fix with no id and no terminal is a usage error', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, err } = ctxWith()
  assert.equal(await runReportFix([], ctx, fixDeps().deps), 2)
  assert.match(err.join(''), /usage: hyp fix <id>/)
  assert.equal(calls.length, 0)
})

// @ref LLP 0414#listing-is-the-picker [tests]: the reports first, newest as listed, then the picked report's recommendations
test('fix with no id on a terminal asks which report, then which of its recommendations, and starts the picked one', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => spec.options[0].value })
  assert.equal(await runReportFix(['--kind', 'usage-review'], ctx, deps), 0)
  assert.equal(calls[0].url.pathname, '/v1/reports')
  assert.equal(calls[0].url.searchParams.get('kind'), 'usage-review')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].title, 'Which report?')
  assert.deepEqual(prompts[0].options, [{ value: '0', label: 'Weekly', summary: '2026-07-20  usage-review/2026-W29  1 recommendation' }])
  assert.equal(prompts[1].title, 'Which recommendation should be fixed?')
  assert.equal(prompts[1].allowBack, true)
  assert.deepEqual(prompts[1].options, [{ value: REC, label: 'batch the retries', summary: REC }])
  assert.equal(launches.length, 1)
  assert.match(launches[0].prompt, /"Batch the retries"/)
})

test('fix labels the recommendation rows by the page title and the thesis\'s first sentence when the server sends them', async (t) => {
  stubFixServer(t, { opening: true })
  const { ctx } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => spec.options[0].value })
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.deepEqual(prompts[1].options, [{ value: REC, label: 'Batch the retries', summary: 'Every retry is its own call.' }])
  assert.equal(launches.length, 1)
})

test('fix lists reports in the order the server returns them, skips one with nothing to fix, and back returns to the report list', async (t) => {
  const older = { id: 'rpt-a', kind: 'usage-review', period: '2026-W28', bytes: 900, publishedAt: '2026-07-13T10:00:00.000Z' }
  const empty = { id: 'rpt-c', kind: 'usage-review', period: '2026-W30', title: 'Nothing here', bytes: 100, publishedAt: '2026-07-27T10:00:00.000Z', recommendations: [] }
  const OLD_REC = 'hyprec-fedcba9876543210'
  stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === '/v1/reports') {
      return { status: 200, json: { reports: [
        empty,
        { ...REPORT, recommendations: [{ id: REC, page: 'recommendation-batch-the-retries' }] },
        { ...older, recommendations: [{ id: OLD_REC, page: 'recommendation-tenant-check', title: 'Tenant check' }] },
      ] } }
    }
    if (p === '/v1/reports/usage-review/2026-W28/rpt-a/recommendation-tenant-check.md') return { status: 200, body: new TextEncoder().encode('# Tenant check\n') }
    return { status: 404, json: { error: 'not_found' } }
  })
  const { ctx } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  // Pick the newest report, back out of its recommendations, pick the
  // older report, then its one recommendation.
  const script = [
    (/** @type {any} */ spec) => spec.options[0].value,
    () => { throw new PromptBackRequestedError() },
    (/** @type {any} */ spec) => spec.options[1].value,
    (/** @type {any} */ spec) => spec.options[0].value,
  ]
  const { deps, launches, prompts } = fixDeps({ pick: async (spec) => script.shift()?.(spec) })
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.deepEqual(prompts.map((p) => p.title), ['Which report?', 'Which recommendation should be fixed?', 'Which report?', 'Which recommendation should be fixed?'])
  assert.deepEqual(prompts[0].options.map((/** @type {any} */ o) => o.label), ['Weekly', 'usage-review/2026-W28'], 'the empty report is not offered; an untitled one is named by kind and period')
  assert.equal(prompts[2].default, '0', 'the cursor returns to the report that was backed out of')
  assert.deepEqual(prompts[3].options, [{ value: OLD_REC, label: 'Tenant check', summary: OLD_REC }])
  assert.equal(launches.length, 1)
  assert.match(launches[0].prompt, new RegExp('`hyp recommendation get ' + OLD_REC + '`'))
  assert.match(launches[0].prompt, /usage-review\/2026-W28/)
})

test('fix does not offer a listed recommendation whose id is not one, so nothing of the server\'s choosing reaches the launch command', async (t) => {
  // The picked id is pasted into the command the client is told to run, so
  // a listing that names a row with shell text rather than an id would put
  // that text on a command line. Such a row is not a recommendation this
  // verb can act on.
  const hostileId = 'hyprec-x; rm -rf ~'
  stubServer(t, (method, url) => {
    if (url.pathname === '/v1/reports') {
      return { status: 200, json: { reports: [{
        ...REPORT,
        recommendations: [{ id: hostileId, page: 'recommendation-x' }],
      }] } }
    }
    return { status: 200, body: new TextEncoder().encode(PAGE) }
  })
  const { ctx, out } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => spec.options[0].value })
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.match(out.join(''), /no recommendations to fix/)
  assert.equal(prompts.length, 0)
  assert.equal(launches.length, 0)
})

test('fix: a cancelled pick starts nothing and succeeds', async (t) => {
  stubFixServer(t)
  const { ctx, out } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, launches } = fixDeps({ pick: async () => { throw new PromptCancelledError() } })
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.match(out.join(''), /Nothing started/)
  assert.equal(launches.length, 0)
})

test('fix asks which client only when more than one could start, and only on a terminal', async (t) => {
  stubFixServer(t)
  const two = [
    { client: 'claude', label: 'Claude Code', bin: 'claude', binPath: '/bin/claude', args: ['{prompt}'] },
    { client: 'codex', label: 'Codex', bin: 'codex', binPath: '/bin/codex', args: ['{prompt}'] },
  ]
  // Piped with an id: no prompt is possible, the first launcher is taken.
  {
    const { ctx } = ctxWith()
    const { deps, launches, prompts } = fixDeps({ launchers: two })
    assert.equal(await runReportFix([REC], ctx, deps), 0)
    assert.equal(prompts.length, 0)
    assert.equal(launches[0].launcher.client, 'claude')
  }
  // On a terminal the client is asked for, and the answer is honoured.
  {
    const { ctx } = ctxWith()
    ctx.stdin.isTTY = true
    ctx.stdout.isTTY = true
    const { deps, launches, prompts } = fixDeps({ launchers: two, pick: async () => 'codex' })
    assert.equal(await runReportFix([REC], ctx, deps), 0)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0].title, /Which client/)
    assert.equal(launches[0].launcher.client, 'codex')
  }
})

/* ---------- the client picker's deadline ---------- */

// The picker's gate reads two `isTTY` flags, and a TTY says a terminal is
// attached, never that a person is reading it: under `docker run -t`, a
// tty-allocating CI runner, tmux or expect the prompt drew and waited for a
// keypress that never came, so the run only ended when something killed it
// (#2393, the same defect `hyp ask` carried as #2373). These drive the real
// prompt runtime rather than a stubbed `select`: what is stubbed is the
// deadline's length, not the branch under test.

/** A stdout that claims a terminal, as a pty's does. */
function ttyOut() {
  /** @type {string[]} */ const chunks = []
  return {
    isTTY: true,
    columns: 80,
    rows: 24,
    /** @param {any} chunk */
    write(chunk) { chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8')); return true },
    text: () => chunks.join(''),
  }
}

/** A stdin that claims a terminal and delivers nothing, as an unattended pty's does. */
function silentTtyIn() {
  return Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    /** @param {boolean} v */
    setRawMode(v) { this.isRaw = v; return this },
    resume() { return this },
    pause() { return this },
    isPaused() { return false },
  })
}

/** Two launchable clients, so both commands reach their client picker. */
const TWO_CLIENTS = [
  { client: 'claude', label: 'Claude Code', bin: 'claude', binPath: '/bin/claude', args: ['{prompt}'] },
  { client: 'codex', label: 'Codex', bin: 'codex', binPath: '/bin/codex', args: ['{prompt}'] },
]

test('generate: an allocated tty nobody answers starts the first client instead of waiting for a keypress', { timeout: 5000 }, async (t) => {
  const { ctx } = await generateFixture(t)
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = silentTtyIn()
  const { deps, launches } = fixDeps({ launchers: TWO_CLIENTS })
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].launcher.client, 'claude')
})

test('fix: an allocated tty nobody answers starts the first client instead of waiting for a keypress', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  const { ctx } = ctxWith()
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = silentTtyIn()
  const { deps, launches } = fixDeps({ launchers: TWO_CLIENTS })
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].launcher.client, 'claude')
})

/* ---------- the byte that is not a keypress (#2392) ---------- */

// The deadline is lifted by the first keypress, and a pty whose input has
// reached EOF (`script ... < /dev/null`) is sent a NUL byte that readline
// decodes into one: lifting on it kept the picker on screen with nothing left
// to end the run. These emit the keypress that pty actually delivered rather
// than opening one - the delivery is simulated, the shape is measured. Under
// `script -qec 'node ...' /dev/null < /dev/null` on node 22 exactly one event
// arrives, `str` = `\0` with
// `key = { sequence: '\0', name: '`', ctrl: true, meta: false, shift: false }`.
// It has a `name`, which is why the guard reads the sequence. Both pickers arm
// through one `armPickDeadline`, so these pin the same guard `hyp ask` pins
// from the other side of the import.

/** The keypress a pty at EOF delivers, as measured. `\0`, never the raw byte. */
const NON_KEY_BYTE_PRESS = {
  str: '\0',
  key: { sequence: '\0', name: '`', ctrl: true, meta: false, shift: false },
}

/**
 * A stdin that claims a terminal and delivers `events` once the prompt is
 * listening. `resume()` is the hook: the TUI runtime calls it directly after
 * it attaches its `keypress` listener, so a delivery scheduled there cannot
 * race the listener it is meant for.
 *
 * @param {Array<{ after?: number, str?: string, key?: object }>} events
 */
function keyedTtyIn(events) {
  const stdin = new EventEmitter()
  let delivered = false
  return Object.assign(stdin, {
    isTTY: true,
    isRaw: false,
    /** @param {boolean} v */
    setRawMode(v) { this.isRaw = v; return this },
    resume() {
      if (delivered) return this
      delivered = true
      for (const { after = 0, str, key } of events) {
        setTimeout(() => stdin.emit('keypress', str, key), after)
      }
      return this
    },
    pause() { return this },
    isPaused() { return false },
  })
}

test('generate: a NUL byte off a pty at EOF does not lift the deadline', { timeout: 5000 }, async (t) => {
  const { ctx } = await generateFixture(t)
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = keyedTtyIn([NON_KEY_BYTE_PRESS])
  const { deps, launches } = fixDeps({ launchers: TWO_CLIENTS })
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].launcher.client, 'claude')
})

test('fix: a NUL byte off a pty at EOF does not lift the deadline', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  const { ctx } = ctxWith()
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = keyedTtyIn([NON_KEY_BYTE_PRESS])
  const { deps, launches } = fixDeps({ launchers: TWO_CLIENTS })
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].launcher.client, 'claude')
})

test('fix: a real keypress still lifts the deadline for good', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  const { ctx } = ctxWith()
  const stdout = ttyOut()
  // The NUL first, then down and - well past a 50ms deadline - enter: a reader
  // who takes their time must not be cut off mid-decision (#2391), and the
  // pick that lands has to be theirs rather than the fallback's first client.
  // The lift listens with `on`, not `once`, so the byte it declines to act on
  // does not spend the listener the keystroke behind it needs.
  ctx.stdin = keyedTtyIn([
    NON_KEY_BYTE_PRESS,
    { key: { sequence: '\x1b[B', name: 'down' } },
    { after: 400, str: '\r', key: { sequence: '\r', name: 'return' } },
  ])
  ctx.stdout = stdout
  const { deps, launches } = fixDeps({ launchers: TWO_CLIENTS })
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.doesNotMatch(stdout.text(), /No answer at the client prompt/)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].launcher.client, 'codex', 'the deadline must not outlive a real keypress')
})

/* ---------- the listing pickers' deadline (#2400) ---------- */

// With no id, `hyp fix` asks which report and then which of its
// recommendations, behind the same tty gate the client picker sits behind
// and with the same blindness to a terminal nobody is at. These two have no
// pick to fall through to (the command starts an agent that edits the
// repository), so an unanswered one ends the run as one that cannot prompt
// does: a usage error naming the id form and the listing, exit 2, nothing
// started. Each displayed picker carries its own deadline.
// @ref LLP 0459#decision [tests]: an unanswered listing picker is exit 2 with the usage line, per picker, never a pick

/** @param {string} text */
function assertUnanswered(text) {
  assert.match(text, /no answer at the picker - nothing started\./)
  assert.match(text, /usage: hyp fix <id>/)
  assert.match(text, /'hyp recommendation list'/)
}

test('fix: an allocated tty nobody answers at the report picker exits 2 with the usage line and starts nothing', { timeout: 5000 }, async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, err } = ctxWith()
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = silentTtyIn()
  const { deps, launches } = fixDeps()
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([], ctx, deps), 2)
  assertUnanswered(err.join(''))
  assert.match(stdout.text(), /Which report\?/)
  assert.doesNotMatch(stdout.text(), /Which recommendation|Nothing started|Starting/)
  assert.equal(launches.length, 0)
  // The two listings the picker is built from (LLP 0604#picker), and nothing after them.
  assert.deepEqual(calls.map((c) => c.url.pathname), ['/v1/reports', '/v1/reports/_recommendations'], 'no page is fetched')
})

test('fix: a report picked by key, then silence at the recommendation picker, exits 2: the first keypress lifts only its own picker', { timeout: 5000 }, async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, err } = ctxWith()
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = keyedTtyIn([{ str: '\r', key: { sequence: '\r', name: 'return' } }])
  const { deps, launches } = fixDeps()
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([], ctx, deps), 2)
  assertUnanswered(err.join(''))
  assert.match(stdout.text(), /Which recommendation should be fixed\?/)
  assert.equal(launches.length, 0)
  // The reports listing, then the ask for report-less recommendations (LLP 0604#picker).
  assert.deepEqual(calls.map((c) => c.url.pathname), ['/v1/reports', '/v1/reports/_recommendations'])
})

test('fix: a first keypress on each listing picker lifts its deadline, so a slow reader still picks', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  const { ctx, err } = ctxWith()
  const stdout = ttyOut()
  ctx.stdout = stdout
  // Each enter lands well past the 300ms deadline; the down before it is
  // what keeps the picker up. The second down is a fresh keypress for the
  // recommendation picker's fresh deadline.
  ctx.stdin = keyedTtyIn([
    { key: { sequence: '\x1b[B', name: 'down' } },
    { after: 700, str: '\r', key: { sequence: '\r', name: 'return' } },
    { after: 800, key: { sequence: '\x1b[B', name: 'down' } },
    { after: 1400, str: '\r', key: { sequence: '\r', name: 'return' } },
  ])
  const { deps, launches } = fixDeps()
  delete deps.select
  deps.pickDeadlineMs = 300
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.equal(err.join(''), '')
  assert.equal(launches.length, 1)
  assert.match(launches[0].prompt, new RegExp('`hyp recommendation get ' + REC + '`'))
})

test('fix: each listing picker gets its own deadline, back starts a fresh one, and cancel still exits 0', async (t) => {
  stubFixServer(t)
  /** @type {AbortSignal[]} */
  const signals = []
  /** @param {any} spec */
  const silent = (spec) => new Promise((resolve, reject) => {
    spec.signal.addEventListener('abort', () => reject(new PromptCancelledError()), { once: true })
  })
  // Report picked, back out of its recommendations, then nobody answers the
  // report picker shown again.
  {
    const { ctx, err } = ctxWith()
    ctx.stdin.isTTY = true
    ctx.stdout.isTTY = true
    const script = [
      (/** @type {any} */ spec) => spec.options[0].value,
      () => { throw new PromptBackRequestedError() },
      silent,
    ]
    const { deps, launches, prompts } = fixDeps({ pick: async (spec) => { signals.push(spec.signal); return script.shift()?.(spec) } })
    deps.pickDeadlineMs = 50
    assert.equal(await runReportFix([], ctx, deps), 2)
    assertUnanswered(err.join(''))
    assert.deepEqual(prompts.map((p) => p.title), ['Which report?', 'Which recommendation should be fixed?', 'Which report?'])
    assert.equal(new Set(signals).size, 3, 'a controller per display')
    assert.deepEqual(signals.map((s) => s.aborted), [false, false, true], 'only the unanswered display expired')
    assert.equal(launches.length, 0)
  }
  // An explicit cancel at the recommendation picker is still a decline.
  {
    const { ctx, out, err } = ctxWith()
    ctx.stdin.isTTY = true
    ctx.stdout.isTTY = true
    const script = [
      (/** @type {any} */ spec) => spec.options[0].value,
      () => { throw new PromptCancelledError() },
    ]
    const { deps, launches } = fixDeps({ pick: async (spec) => script.shift()?.(spec) })
    deps.pickDeadlineMs = 50
    assert.equal(await runReportFix([], ctx, deps), 0)
    assert.match(out.join(''), /Nothing started/)
    assert.equal(err.join(''), '')
    assert.equal(launches.length, 0)
  }
})

test('fix: a run whose stdin is not a terminal is the usage error it was, with no picker and no listing fetch', async (t) => {
  const { calls } = stubFixServer(t)
  for (const env of [{}, { HYP_NO_TUI: '1' }]) {
    const { ctx, err } = ctxWith(env)
    // stdout is a terminal; stdin is piped (or the TUI is vetoed).
    ctx.stdout.isTTY = true
    if (env.HYP_NO_TUI) ctx.stdin.isTTY = true
    const { deps, prompts } = fixDeps()
    deps.pickDeadlineMs = 50
    assert.equal(await runReportFix([], ctx, deps), 2)
    assert.match(err.join(''), /usage: hyp fix <id>/)
    assert.match(err.join(''), /run on a terminal to pick one from a list instead/)
    assert.doesNotMatch(err.join(''), /no answer at the picker/)
    assert.equal(prompts.length, 0)
  }
  assert.equal(calls.length, 0)
})

test('fix: an explicit id on an unattended tty never meets a listing picker and starts the fix', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  const { ctx, err } = ctxWith()
  ctx.stdout = ttyOut()
  ctx.stdin = silentTtyIn()
  const { deps, launches } = fixDeps()
  delete deps.select
  deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.equal(err.join(''), '')
  assert.equal(launches.length, 1)
})

test('fix with nothing launchable exits 1 with a runnable attach hint, before fetching the page', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx, err } = ctxWith()
  const { deps, launches } = fixDeps({ launchers: [] })
  assert.equal(await runReportFix([REC], ctx, deps), 1)
  assert.match(err.join(''), /no recorded client can be started here/)
  assert.match(err.join(''), /hyp client attach claude/)
  assert.equal(launches.length, 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [`/v1/reports/_recommendations/${REC}`])
})

test('fix reports a spawn failure as exit 1', async (t) => {
  stubFixServer(t)
  const { ctx, err } = ctxWith()
  const { deps } = fixDeps()
  deps.launchClient = async () => ({ ok: false, error: 'ENOENT' })
  assert.equal(await runReportFix([REC], ctx, deps), 1)
  assert.match(err.join(''), /could not start claude: ENOENT/)
})

/* ---------- delete ---------- */

test('delete refuses without --yes when stdin is not a TTY', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { status: 'deleted' } }))
  const { ctx, err } = ctxWith()
  const code = await runReportDelete(['k', 'p', 'rpt-1'], ctx)
  assert.equal(code, 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /pass --yes/)
})

test('delete with --yes issues the DELETE and confirms', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { status: 'deleted' } }))
  const { ctx, out } = ctxWith()
  const code = await runReportDelete(['k', 'p', 'rpt-1', '--yes'], ctx)
  assert.equal(code, 0)
  assert.equal(calls[0].method, 'DELETE')
  assert.equal(calls[0].url.pathname, '/v1/reports/k/p/rpt-1')
  assert.match(out.join(''), /deleted k\/p\/rpt-1/)
})

/* ---------- the listing's stem, the hints, and the title (issue #1817) ---------- */

// @ref LLP 0414#list-shows-ids [tests]: the stem the listing prints is a path `hyp report get` takes
test('get takes the page stem the listing prints, resolving it to the published page', async (t) => {
  const { calls } = stubServer(t, (method, url) => (
    url.pathname === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md'
      ? { status: 200, body: new TextEncoder().encode(PAGE) }
      : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-batch-the-retries'], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md',
  ])
  assert.equal(out.join(''), PAGE)
})

test('get takes the stem of an HTML-only page too, and an exact path still wins without a probe', async (t) => {
  const { calls } = stubServer(t, (method, url) => (
    url.pathname.endsWith('.html') ? { status: 200, body: new TextEncoder().encode('<h1>r</h1>') } : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-tenant-check'], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-tenant-check',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-tenant-check.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-tenant-check.html',
  ])
  assert.equal(out.join(''), '<h1>r</h1>')
})

test('get does not probe page extensions for a path that names its own', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 404, json: { error: 'not_found' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/chart.png'], ctx), 1)
  // An extension is one in whatever case it was typed, so the case an artifact
  // is published under does not decide how many requests a miss costs.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/chart.PNG'], ctx), 1)
  // An extension is alphanumerics with at least one letter among them, so
  // digits cost a miss no extra requests, before the letter ('.7z'), after
  // it ('.mp3'), or among them ('.m4a'). One letter is the whole of the
  // shortest extension: a digit run in front of it is what '.7z' adds, and a
  // rule that asked for one would read '.c' as part of a name.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/archive.7z'], ctx), 1)
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/audio.mp3'], ctx), 1)
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/clip.m4a'], ctx), 1)
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/tool.c'], ctx), 1)
  // An extension runs as long as the alphanumerics do. 'report publish' takes
  // a directory, so what an artifact is named is whatever was in it, and a
  // rule that stopped counting would probe past a longer one.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'assets/export.parquet'], ctx), 1)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/chart.png',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/chart.PNG',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/archive.7z',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/audio.mp3',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/clip.m4a',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/tool.c',
    '/v1/reports/usage-review/2026-W29/rpt-b/assets/export.parquet',
  ])
  assert.match(err.join(''), /HTTP 404: not_found/)
})

// A slug can carry a dot (a version number, a period label) without naming an
// extension, so the probe cannot be gated on `path.extname`, which calls
// everything after the last dot one (#1903).
// @ref LLP 0414#list-shows-ids [tests]: a stem carrying a dot is still a path `hyp report get` takes
test('get takes a page stem carrying a dot, which is not an extension', async (t) => {
  const { calls } = stubServer(t, (method, url) => (
    url.pathname === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1-keepalive.md'
      ? { status: 200, body: new TextEncoder().encode(PAGE) }
      : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-http-1.1-keepalive'], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1-keepalive',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1-keepalive.md',
  ])
  assert.equal(out.join(''), PAGE)
})

test('a stem published nowhere fails the same way with a dot in it as without', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 404, json: { error: 'not_found' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-gone'], ctx), 1)
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'report.2026-W29'], ctx), 1)
  // A dot-run of digits alone names no extension either, which is the half of
  // the rule a dot-run broken by a '-' never reaches.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'report.2026'], ctx), 1)
  // A digit run of one is a part of a name for the same reason a run of four
  // is, and a stem that ends at its version number is where that lands. It is
  // the half with teeth: read '.1' as an extension and the stem loses the
  // probe that resolves it, so a page the listing prints 404s (#1903), where
  // every other miss here only costs requests.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-http-1.1'], ctx), 1)
  // An extension runs to the end of the segment: a dot-run that is
  // extension-shaped but carries on past it ('.1a' inside '1.1a-keepalive')
  // names one no more than '.1-keepalive' does.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-http-1.1a-keepalive'], ctx), 1)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-gone',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-gone.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-gone.html',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026-W29',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026-W29.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026-W29.html',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/report.2026.html',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1.html',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1a-keepalive',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1a-keepalive.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-http-1.1a-keepalive.html',
  ])
  assert.equal(err.join('').match(/HTTP 404: not_found/g)?.length, 5)
})

test('get does not probe for a path that names a page extension either', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 404, json: { error: 'not_found' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-gone.md'], ctx), 1)
  // Both of them, so the extension the probe appends second is read as one
  // too and never appended to itself.
  assert.equal(await runReportGet(['usage-review', '2026-W29', 'rpt-b', 'recommendation-gone.html'], ctx), 1)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-gone.md',
    '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-gone.html',
  ])
  assert.match(err.join(''), /HTTP 404: not_found/)
})

// @ref LLP 0139#repair-must-be-runnable [tests]: the repair a diagnostic names has to be a command that does what the sentence says
test('the missing-page hint names a command that lists what the report carries', async (t) => {
  stubServer(t, (method, url) => (
    url.pathname === `/v1/reports/_recommendations/${REC}`
      ? { status: 200, json: { recommendation: { id: REC, page: 'recommendation-gone' }, report: REPORT } }
      : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 1)
  const text = err.join('')
  assert.match(text, /the report no longer carries 'recommendation-gone'/)
  assert.match(text, /'hyp report list --kind usage-review --period 2026-W29'/)
  assert.doesNotMatch(text, /hyp report get usage-review/, 'a report read lists nothing')
  assert.doesNotMatch(text, /--org|--remote/, 'a default-target run names no target flags')
})

// @ref LLP 0139#repair-must-be-runnable [tests]: the hinted listing has to reach the target the failing run did, not the default one
test('the missing-page hint carries the run\'s target flags, shellWord-quoted', async (t) => {
  stubServer(t, (method, url) => (
    url.pathname === `/v1/reports/_recommendations/${REC}`
      ? { status: 200, json: { recommendation: { id: REC, page: 'recommendation-gone' }, report: REPORT } }
      : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([REC, '--org', 'acme corp', '--remote', 'prod'], ctx), 1)
  assert.match(err.join(''), /hyp report list --kind usage-review --period 2026-W29 --org 'acme corp' --remote prod/)
})

/**
 * The missing-page hint for one resolve answer, with the run's own argv.
 *
 * @param {TestContext} t
 * @param {{ kind: string, period: string }} report
 * @param {string[]} [argv]
 * @returns {Promise<string>}
 */
async function missingPageHint(t, report, argv = []) {
  stubServer(t, (method, url) => (
    url.pathname === `/v1/reports/_recommendations/${REC}`
      ? { status: 200, json: { recommendation: { id: REC, page: 'recommendation-gone' }, report: { ...REPORT, ...report } } }
      : { status: 404, json: { error: 'not_found' } }
  ))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([REC, ...argv], ctx), 1)
  return err.join('')
}

/** The hinted command, taken from between the prose quotes that close the line. */
const hintedCommand = (/** @type {string} */ text) => (text.match(/does carry with '(hyp report list .*)'\n$/) ?? [])[1] ?? ''

// @ref LLP 0139#repair-must-be-runnable [tests]: a kind the server sent outside its own grammar still pastes as one command, and only that command
test('the missing-page hint quotes a kind carrying a space and a quote as one shell word', async (t) => {
  const text = await missingPageHint(t, { kind: "usage review'; echo pwn", period: '2026-W29' })
  assert.equal(hintedCommand(text), "hyp report list --kind 'usage review'\\''; echo pwn' --period 2026-W29")
})

// @ref LLP 0139#repair-must-be-runnable [tests]: the period sits in the same position as the kind and takes the same treatment
test('the missing-page hint quotes a period carrying a space and a quote as one shell word', async (t) => {
  const text = await missingPageHint(t, { kind: 'usage-review', period: "2026-W29' rm -rf x" })
  assert.equal(hintedCommand(text), "hyp report list --kind usage-review --period '2026-W29'\\'' rm -rf x'")
})

// @ref LLP 0225#escape-not-strip [tests]: a control character in a remote value stays escaped where a person reads it, and the escape is what the quoting wraps
test('the missing-page hint keeps a control character in the kind escaped, as one shell word', async (t) => {
  const escChar = String.fromCharCode(0x1b)
  const text = await missingPageHint(t, { kind: `usage${escChar}[2Kreview`, period: '2026-W29' })
  assert.equal(hintedCommand(text), "hyp report list --kind 'usage\\u001b[2Kreview' --period 2026-W29")
  assert.ok(!text.includes(escChar), 'no raw escape byte reaches stderr')
})

// @ref LLP 0139#repair-must-be-runnable [tests]: quoting is a no-op on every value a conforming server can send, so the hint a real deployment reads is unchanged
test('the missing-page hint is byte-identical for an in-grammar kind and period, target flags included', async (t) => {
  assert.equal(
    hintedCommand(await missingPageHint(t, { kind: 'usage-review', period: '2026-W29' })),
    'hyp report list --kind usage-review --period 2026-W29'
  )
  assert.equal(
    hintedCommand(await missingPageHint(t, { kind: 'usage-review', period: '2026.07.20' }, ['--org', 'acme corp', '--remote', 'prod'])),
    "hyp report list --kind usage-review --period 2026.07.20 --org 'acme corp' --remote prod"
  )
})

// @ref LLP 0139#repair-must-be-runnable [tests]: an out-of-grammar kind and the run's target flags are quoted by the same rule, on the same line
test('a quoted kind and the run\'s target flags render side by side', async (t) => {
  const text = await missingPageHint(t, { kind: "usage review'; echo pwn", period: '2026-W29' }, ['--org', 'acme corp', '--remote', 'prod'])
  assert.equal(hintedCommand(text), "hyp report list --kind 'usage review'\\''; echo pwn' --period 2026-W29 --org 'acme corp' --remote prod")
})

test('a resolve answer carrying a report id but no kind or period is a malformed answer, not a missing page', async (t) => {
  const { calls } = stubServer(t, () => ({
    status: 200,
    json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries' }, report: { id: 'rpt-b' } },
  }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 1)
  assert.equal(calls.length, 1, 'nothing is fetched from an undefined/undefined path')
  assert.match(err.join(''), /answered without the recommendation's report/)
  assert.doesNotMatch(err.join(''), /no longer carries/)
})

test('an HTML page takes its title from the <h1>, not from a \'# \' line inside a <pre>', async (t) => {
  stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === `/v1/reports/_recommendations/${REC}`) return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries' }, report: REPORT } }
    if (p.endsWith('.md')) return { status: 404, json: { error: 'not_found' } }
    return { status: 200, body: new TextEncoder().encode('<pre>\n# rm -rf /\n</pre>\n<h1>Batch the retries</h1>\n') }
  })
  const { ctx, out } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([REC], ctx, deps), 0)
  assert.match(launches[0].prompt, /"Batch the retries"/)
  assert.doesNotMatch(launches[0].prompt, /rm -rf/)
  assert.match(out.join(''), /Starting Claude Code on "Batch the retries"/)
})

test('fix: an answer the picker never offered is reported once, not re-asked forever', async (t) => {
  stubFixServer(t)
  const { ctx, err } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  // A prompt that keeps answering off-list is the only way `hit` misses,
  // and the loop that re-asks on a miss has nothing to end it. The stub
  // stops at a third ask so that a regression fails here: the spin is an
  // async loop that never settles, and `node --test` cannot interrupt one,
  // so an unbounded loop would wedge the run rather than time the test out.
  let asks = 0
  const { deps, launches, prompts } = fixDeps({
    pick: async (/** @type {any} */ spec) => {
      asks += 1
      if (asks > 2) throw new Error('the off-list answer was re-asked')
      return spec.title === 'Which report?' ? spec.options[0].value : 'hyprec-ffffffffffffffff'
    },
  })
  assert.equal(await runReportFix([], ctx, deps), 1)
  assert.equal(prompts.length, 2, 'the off-list answer is not re-asked')
  assert.equal(launches.length, 0)
  assert.match(err.join(''), /is not one of the recommendations offered/)
})

/* ---------- status: the tail of `get`, and `fix`'s closing instruction ---------- */

/** A status event as the server records it. */
const APPLIED = { state: 'applied', reason: 'Landed in hyparam/hypaware#912', links: ['https://github.com/hyparam/hypaware/pull/912'], by: 'email:a@b.c', at: '2026-10-03T18:21:07.000Z', via: 'cli' }
const STARTED = { state: 'in_progress', by: 'email:a@b.c', at: '2026-10-01T09:00:00.000Z', via: 'dashboard' }

/**
 * A reports plane whose resolve route joins a status and history onto the
 * recommendation, as a server with the status ledger does.
 *
 * @param {TestContext} t
 * @param {{ md?: boolean }} [opts]
 */
function stubStatusServer(t, { md = true } = {}) {
  return stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === `/v1/reports/_recommendations/${REC}`) {
      return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', ...CITED, status: APPLIED, history: [STARTED, APPLIED], standalone: false }, report: REPORT } }
    }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.md') {
      return md ? { status: 200, body: new TextEncoder().encode(PAGE) } : { status: 404, json: { error: 'not_found' } }
    }
    if (p === '/v1/reports/usage-review/2026-W29/rpt-b/recommendation-batch-the-retries.html') {
      return { status: 200, body: new TextEncoder().encode('<h1>Batch the retries</h1>') }
    }
    return { status: 404, json: { error: 'not_found' } }
  })
}

// @ref LLP 0461#status-is-visible [tests]: the Status section follows the citations, current event first, then the history oldest first
test('get <rec-id> ends with a Status section: the current event, then the history oldest first', async (t) => {
  stubStatusServer(t)
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  const printed = out.join('')
  assert.ok(printed.startsWith(PAGE))
  const citations = printed.indexOf('## Citations from the report record')
  const status = printed.indexOf('## Status')
  assert.ok(citations > 0 && status > citations, 'citations first, status after them')
  assert.equal(printed.slice(status), [
    '## Status',
    '',
    'State: applied',
    'Reason: Landed in hyparam/hypaware#912',
    'Link: https://github.com/hyparam/hypaware/pull/912',
    'By: email:a@b.c (via cli)',
    'At: 2026-10-03T18:21:07.000Z',
    '',
    'History, oldest first:',
    '',
    '- 2026-10-01T09:00:00.000Z  in_progress  by email:a@b.c  via dashboard',
    '- 2026-10-03T18:21:07.000Z  applied  by email:a@b.c  via cli: Landed in hyparam/hypaware#912 https://github.com/hyparam/hypaware/pull/912',
    '',
  ].join('\n'))
})

test('get <rec-id> on an HTML-only page keeps the Status inside the one escaped <pre>', async (t) => {
  stubStatusServer(t, { md: false })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  const printed = out.join('')
  assert.ok(printed.startsWith('<h1>Batch the retries</h1>\n<pre>'))
  assert.match(printed, /## Status\n\nState: applied\n/)
  assert.match(printed, /<\/pre>\n$/)
  assert.doesNotMatch(printed.slice(printed.indexOf('<pre>') + 5), /<(?!\/pre>)/, 'nothing inside the pre opens a tag')
})

test('a reason with line breaks stays on its one Status line', async (t) => {
  stubServer(t, (method, url) => {
    if (url.pathname === `/v1/reports/_recommendations/${REC}`) {
      return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', status: { ...APPLIED, reason: 'two\nlines\r\n- 2026 forged  event' }, history: [] }, report: REPORT } }
    }
    return { status: 200, body: new TextEncoder().encode(PAGE) }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  assert.match(out.join(''), /\nReason: two lines - 2026 forged event\n/)
})

// Task C1 of hypaware-server LLP 0747 (cross-repo, prose only): a report-set
// event names the report, a recurrence reads "a report (recurrence)", and the
// publisher never prints, whatever the server's age.
test('a status a report set names the report, never the publisher', async (t) => {
  const REPORT_SET = { state: 'applied', reason: 'skill added on 28 Nov', links: [], by: 'report:rpt-c', at: '2026-12-08T09:00:00.000Z', via: 'report', report: { id: 'rpt-c', kind: 'usage-review', period: '2026-W49' } }
  // A server older than the actor mask sends the promoter's subject in `by`.
  const REOPEN_OLD = { state: 'open', reason: 'Recurred in hyprec-0123456789', links: [], by: 'email:promoter@b.c', at: '2026-10-02T09:00:00.000Z', via: 'report' }
  stubServer(t, (method, url) => {
    if (url.pathname === `/v1/reports/_recommendations/${REC}`) {
      return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', status: REPORT_SET, history: [STARTED, REOPEN_OLD, REPORT_SET], standalone: false }, report: REPORT } }
    }
    return { status: 200, body: new TextEncoder().encode(PAGE) }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([REC], ctx), 0)
  const printed = out.join('')
  assert.equal(printed.slice(printed.indexOf('## Status')), [
    '## Status',
    '',
    'State: applied',
    'Reason: skill added on 28 Nov',
    'By: report usage-review 2026-W49 (rpt-c)',
    'At: 2026-12-08T09:00:00.000Z',
    '',
    'History, oldest first:',
    '',
    '- 2026-10-01T09:00:00.000Z  in_progress  by email:a@b.c  via dashboard',
    '- 2026-10-02T09:00:00.000Z  open  by a report (recurrence): Recurred in hyprec-0123456789',
    '- 2026-12-08T09:00:00.000Z  applied  by report usage-review 2026-W49 (rpt-c): skill added on 28 Nov',
    '',
  ].join('\n'))
  assert.doesNotMatch(printed, /promoter|report:rpt-c/, 'neither the publisher nor the raw masked subject prints')
})

// @ref LLP 0461#fix-asks-for-the-mark [tests]: the launched client is told how to record the outcome, against the same target
test('fix ends its prompt with the mark instruction, carrying the run\'s target flags', async (t) => {
  stubFixServer(t)
  {
    const { deps, launches } = fixDeps()
    assert.equal(await runReportFix([REC], ctxWith().ctx, deps), 0)
    assert.ok(launches[0].prompt.endsWith(
      ` When the change is landed, run \`hyp recommendation mark ${REC} applied --reason "<one line>" --link <PR url>\`; ` +
      `if the recommendation should not be done, run \`hyp recommendation mark ${REC} dismissed --reason "<why>"\`.`
    ), launches[0].prompt)
  }
  {
    const { deps, launches } = fixDeps()
    assert.equal(await runReportFix([REC, '--org', 'acme corp', '--remote', 'prod'], ctxWith().ctx, deps), 0)
    assert.match(launches[0].prompt, new RegExp(`run \`hyp recommendation mark ${REC} applied --reason "<one line>" --link <PR url> --org 'acme corp' --remote prod\`;`))
    assert.match(launches[0].prompt, new RegExp(`run \`hyp recommendation mark ${REC} dismissed --reason "<why>" --org 'acme corp' --remote prod\`\\.$`))
  }
})

/* ---------- mark ---------- */

// @ref LLP 0461#mark [tests]: one PUT on the id with the state, reason, links and `via: cli`; the receipt is the server's record
test('mark PUTs the status event with via cli and prints the new state', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    assert.equal(method, 'PUT')
    assert.equal(url.pathname, `/v1/reports/_recommendations/${REC}/status`)
    return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', title: 'Batch the retries', status: APPLIED, history: [STARTED, APPLIED], report: REPORT } } }
  })
  const { ctx, out } = ctxWith()
  const code = await runRecommendationMark([REC, 'applied', '--reason', 'Landed in hyparam/hypaware#912', '--link', 'https://github.com/hyparam/hypaware/pull/912', '--org', 'acme'], ctx)
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers['content-type'], 'application/json')
  assert.equal(calls[0].headers.authorization, 'Bearer tok')
  assert.equal(calls[0].url.searchParams.get('org'), 'acme')
  assert.deepEqual(JSON.parse(String(calls[0].body)), {
    state: 'applied',
    reason: 'Landed in hyparam/hypaware#912',
    links: ['https://github.com/hyparam/hypaware/pull/912'],
    via: 'cli',
  })
  assert.equal(out.join(''), `marked ${REC} [applied]\tBatch the retries\n  reason: Landed in hyparam/hypaware#912\n  link: https://github.com/hyparam/hypaware/pull/912\n`)
})

test('mark sends only the state when there is no reason or link; --link repeats', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendation: { id: REC, status: { state: 'in_progress' } } } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationMark([REC, 'in_progress'], ctx), 0)
  assert.deepEqual(JSON.parse(String(calls[0].body)), { state: 'in_progress', via: 'cli' })
  assert.equal(out.join(''), `marked ${REC} [in_progress]\n`)
  assert.equal(await runRecommendationMark([REC, 'open', '--link', 'https://a.example/1', '--link', 'http://b.example/2'], ctx), 0)
  assert.deepEqual(JSON.parse(String(calls[1].body)).links, ['https://a.example/1', 'http://b.example/2'])
})

// @ref LLP 0461#reason-for-dismissed [tests]: a dismissal without a reason never reaches the server
test('mark refuses dismissed without --reason, a blank one included, before any request', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: {} }))
  for (const argv of [[REC, 'dismissed'], [REC, 'dismissed', '--reason', '  ']]) {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationMark(argv, ctx), 2)
    assert.match(err.join(''), /dismissed needs --reason "<why>"/)
  }
  assert.equal(calls.length, 0)
})

test('mark refuses a state the server has not got, a malformed id, and a link that is not an http(s) URL', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: {} }))
  const { ctx, err } = ctxWith()
  assert.equal(await runRecommendationMark([REC, 'done'], ctx), 2)
  assert.match(err.join(''), /state expects open\|in_progress\|applied\|dismissed \(got done\)/)
  assert.equal(await runRecommendationMark(['rpt-b', 'applied'], ctx), 2)
  assert.match(err.join(''), /'rpt-b' is not a recommendation id/)
  assert.equal(await runRecommendationMark([REC, 'applied', '--link', 'github.com/x/y/pull/1'], ctx), 2)
  assert.match(err.join(''), /--link takes an absolute http\(s\) URL, got 'github.com\/x\/y\/pull\/1'/)
  assert.equal(await runRecommendationMark([REC], ctx), 2)
  assert.match(err.join(''), /usage: hyp recommendation mark <id> <open\|in_progress\|applied\|dismissed>/)
  assert.equal(calls.length, 0)
})

test('mark takes a legacy rec- id and prints the hyprec- id the server answers with', async (t) => {
  const legacy = 'rec-0123456789abcdef'
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendation: { id: REC, status: { state: 'applied' } } } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationMark([legacy, 'applied'], ctx), 0)
  assert.equal(calls[0].url.pathname, `/v1/reports/_recommendations/${legacy}/status`)
  assert.equal(out.join(''), `marked ${REC} [applied]\n`)
})

test('mark names both readings of a 404 and relays the server\'s validation errors', async (t) => {
  {
    stubServer(t, () => ({ status: 404, json: { error: 'unknown_recommendation' } }))
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationMark([REC, 'applied'], ctx), 1)
    assert.match(err.join(''), new RegExp(`no recommendation '${REC}' in this org - list them with 'hyp recommendation list'; if it is on that listing, 'prod' cannot record recommendation status - is the server up to date\\?`))
  }
  {
    stubServer(t, () => ({ status: 400, json: { error: 'invalid_link', detail: 'links[0] is not absolute' } }))
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationMark([REC, 'applied', '--link', 'https://ok.example/'], ctx), 1)
    assert.match(err.join(''), /HTTP 400: invalid_link - links\[0\] is not absolute/)
  }
})

test('mark is a write: a surviving 401 names the missing publisher role', async (t) => {
  stubServer(t, () => ({ status: 401, json: { error: 'unauthorized' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runRecommendationMark([REC, 'applied'], ctx), 1)
  assert.match(err.join(''), /HTTP 401/)
})

/* ---------- recommend ---------- */

/** @param {string} [content] */
async function tmpRecommendationFile(content = '# No python3 on the runner\n\n**Every job installs it. Pin it in the image.**\n') {
  // The shared helper, so this page's call sites leave nothing behind:
  // it binds node:test's module-level `after` to the test that is running.
  const dir = temporaryDirectory('hyp-recommend-test-')
  const file = path.join(dir, 'recommendation-no-python3.md')
  await fs.writeFile(file, content)
  return { dir, file, content }
}

// @ref LLP 0461#standalone [tests]: one Markdown page POSTs to the _recommendations route with the publish headers, and the receipt is the id and its read
test('recommend POSTs the page as text/markdown with the content hash and prints the id and its read', async (t) => {
  const { file, content } = await tmpRecommendationFile()
  const { calls } = stubServer(t, (method, url) => {
    assert.equal(method, 'POST')
    assert.equal(url.pathname, '/v1/reports/_recommendations')
    return {
      status: 201,
      json: {
        recommendation: { id: REC, page: 'recommendation-no-python3', title: 'No python3 on the runner', standalone: true },
        report: { id: 'rpt-s', kind: 'recommendation', period: '2026-10-03', files: 2, bytes: content.length },
      },
    }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationPublish([file, '--title', 'No python3', '--org', 'acme'], ctx), 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers['content-type'], 'text/markdown')
  assert.equal(calls[0].headers['x-report-content-hash'], crypto.createHash('sha256').update(content).digest('hex'))
  assert.equal(calls[0].url.searchParams.get('title'), 'No python3')
  assert.equal(calls[0].url.searchParams.get('org'), 'acme')
  assert.equal(String(calls[0].body), content)
  assert.equal(out.join(''), `published ${REC} (recommendation/2026-10-03/rpt-s)\n  view: hyp recommendation get ${REC} --org acme\n`)
})

test('recommend says already published on a 200 and sends no title param when none was given', async (t) => {
  const { file } = await tmpRecommendationFile()
  const { calls } = stubServer(t, () => ({
    status: 200,
    json: { recommendation: { id: REC, page: 'recommendation-no-python3' }, report: { id: 'rpt-s', kind: 'recommendation', period: '2026-10-03' } },
  }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationPublish([file], ctx), 0)
  assert.equal(calls[0].url.searchParams.has('title'), false)
  assert.equal(out.join(''), `already published as ${REC} (recommendation/2026-10-03/rpt-s, same content) - nothing new uploaded\n  view: hyp recommendation get ${REC}\n`)
})

test('recommend refuses a non-Markdown file, a missing file, and a page with no heading and no --title before any request', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 201, json: {} }))
  const { dir, file } = await tmpRecommendationFile('**A thesis with no title.**\n')
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([path.join(dir, 'page.html')], ctx), 2)
    assert.match(err.join(''), /must be Markdown \(\.md or \.markdown\)/)
  }
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([path.join(dir, 'missing.md')], ctx), 2)
    assert.match(err.join(''), /no such file/)
  }
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([file], ctx), 2)
    assert.match(err.join(''), /has no '# ' heading to take the title from - add one or pass --title <title>/)
  }
  {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([], ctx), 2)
    assert.match(err.join(''), /usage: hyp recommendation publish <file\.md>/)
  }
  assert.equal(calls.length, 0)
  // --title stands in for the heading.
  const { ctx } = ctxWith()
  assert.equal(await runRecommendationPublish([file, '--title', 'Given'], ctx), 0)
  assert.equal(calls.length, 1)
})

test('recommend relays the server\'s refusal and keeps an id that is not one off the command line', async (t) => {
  const { file } = await tmpRecommendationFile()
  {
    stubServer(t, () => ({ status: 507, json: { error: 'report_quota_exceeded' } }))
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([file], ctx), 1)
    assert.match(err.join(''), /report quota is full \(HTTP 507\)/)
  }
  {
    stubServer(t, () => ({ status: 201, json: { recommendation: { id: 'x\u001b[31m; rm -rf /' }, report: {} } }))
    const { ctx, out } = ctxWith()
    assert.equal(await runRecommendationPublish([file], ctx), 0)
    const printed = out.join('')
    assert.doesNotMatch(printed, /\u001b/)
    assert.match(printed, /view: hyp recommendation get <id>\n$/)
  }
})

/* ---------- the flags' empty forms, and an older server ---------- */

// An unset shell variable arrives as an empty argument, and the codec's array
// coercion splits on commas and drops the empty parts, so `--status ''` and
// `--link ''` reach the command carrying nothing. Neither may read as "the
// flag was not given": one would list a different thing, the other would
// record a mark without the link the caller asked to attach.
test('list --status with an empty value still lists the flat form, unfiltered', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendations: FLAT_ROWS } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList(['--status', ''], ctx), 0)
  assert.equal(calls[0].url.pathname, '/v1/reports/_recommendations')
  assert.equal(calls[0].url.searchParams.has('status'), false)
  assert.match(out.join(''), /hyprec-0123456789abcdef\t\[in_progress\]/)
})

test('mark refuses a --link that carries no link instead of recording the mark without it', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: {} }))
  for (const argv of [[REC, 'applied', '--link', ''], [REC, 'applied', '--link', ',']]) {
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationMark(argv, ctx), 2)
    assert.match(err.join(''), /--link takes an absolute http\(s\) URL, got an empty value/)
  }
  assert.equal(calls.length, 0)
})

test('recommend with an empty --title still refuses a page with no heading', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 201, json: {} }))
  const { file } = await tmpRecommendationFile('**A thesis with no title.**\n')
  const { ctx, err } = ctxWith()
  assert.equal(await runRecommendationPublish([file, '--title', ''], ctx), 2)
  assert.match(err.join(''), /has no '# ' heading to take the title from/)
  assert.equal(calls.length, 0)
})

test('recommend sends no title param for an empty --title on a page that has a heading', async (t) => {
  const { file } = await tmpRecommendationFile()
  const { calls } = stubServer(t, () => ({ status: 201, json: { recommendation: { id: REC }, report: {} } }))
  const { ctx } = ctxWith()
  assert.equal(await runRecommendationPublish([file, '--title', ''], ctx), 0)
  assert.equal(calls[0].url.searchParams.has('title'), false)
})

// `mark` already named both readings of a 404; the two other new routes
// answered a bare `HTTP 404`, which names neither.
test('the new routes name the stale-server reading of a 404', async (t) => {
  {
    stubServer(t, () => ({ status: 404 }))
    const { ctx, err } = ctxWith()
    assert.equal(await runReportList(['--recommendations'], ctx), 1)
    assert.match(err.join(''), /'prod' cannot list recommendations on their own - is the server up to date\?/)
  }
  {
    stubServer(t, () => ({ status: 404 }))
    const { file } = await tmpRecommendationFile()
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([file], ctx), 1)
    assert.match(err.join(''), /'prod' cannot publish a standalone recommendation - is the server up to date\?/)
  }
  // A plain `list` asks for a route every server has, so its 404 keeps the
  // generic relay rather than claiming the server is out of date.
  {
    stubServer(t, () => ({ status: 404, json: { error: 'no_such_org' } }))
    const { ctx, err } = ctxWith()
    assert.equal(await runReportList([], ctx), 1)
    assert.match(err.join(''), /HTTP 404: no_such_org/)
  }
})

// A server that answers 404 and names an error has the route: the error is
// about the request (an unknown --org reaches the server unchecked), so the
// stale-server reading must not shadow the one word a caller can act on.
test('the new routes relay a 404 the server named instead of calling it stale', async (t) => {
  {
    stubServer(t, () => ({ status: 404, json: { error: 'no_such_org' } }))
    const { ctx, err } = ctxWith()
    assert.equal(await runReportList(['--recommendations', '--org', 'typpo'], ctx), 1)
    assert.match(err.join(''), /^hyp report list: HTTP 404: no_such_org\n$/)
  }
  {
    stubServer(t, () => ({ status: 404, json: { error: 'no_such_org', detail: 'typpo' } }))
    const { file } = await tmpRecommendationFile()
    const { ctx, err } = ctxWith()
    assert.equal(await runRecommendationPublish([file, '--org', 'typpo'], ctx), 1)
    assert.match(err.join(''), /^hyp recommendation publish: HTTP 404: no_such_org - typpo\n$/)
  }
})

test('mark takes a 201 on the first status event as the success it is', async (t) => {
  stubServer(t, () => ({ status: 201, json: { recommendation: { id: REC, status: { state: 'in_progress' } } } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationMark([REC, 'in_progress'], ctx), 0)
  assert.equal(out.join(''), `marked ${REC} [in_progress]\n`)
})

test('a flat row the server sent without its report join reads as unknown, not undefined', async (t) => {
  stubServer(t, () => ({ status: 200, json: { recommendations: [{ id: REC, title: 'Orphan' }] } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList(['--recommendations'], ctx), 0)
  assert.equal(out.join(''), `  ${REC}\t\t?/?/?\tOrphan\n`)
  assert.doesNotMatch(out.join(''), /undefined/)
})

/* ---------- save and the saved-report store ---------- */

/**
 * A store under a fresh HYP_HOME and a drafted report folder beside it, the
 * shape the skill leaves in the caller's directory.
 *
 * @param {TestContext} t
 * @param {{ name?: string, pages?: Record<string, string> }} [opts]
 */
async function storeFixture(t, { name = 'hypaware-report-2026-08-01-to-2026-08-31', pages = { 'report.md': '# Brief\n', 'usage.md': '# Usage\n' } } = {}) {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-store-home-'))
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-store-cwd-'))
  t.after(async () => {
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(cwd, { recursive: true, force: true })
  })
  const draft = path.join(cwd, name)
  await fs.mkdir(draft)
  for (const [page, text] of Object.entries(pages)) await fs.writeFile(path.join(draft, page), text)
  const io = ctxWith({ HYP_HOME: hypHome })
  io.ctx.cwd = cwd
  return { ...io, hypHome, cwd, draft, name, store: path.join(hypHome, 'reports') }
}

/**
 * Every span the process emits until the test ends.
 *
 * @param {TestContext} t
 */
async function captureSpans(t) {
  /** @type {any[]} */
  const captured = []
  const provider = new TracerProvider({
    resource: { attributes: {} },
    exporters: [{ exportBatch(/** @type {any[]} */ spans) { captured.push(...spans) } }],
  })
  provider.register()
  t.after(() => provider.shutdown())
  return { captured }
}

// @ref LLP 0465#save [tests]: a validated folder moves into $HYP_HOME/reports under its own name
// @ref LLP 0465#move [tests]: the draft is gone once saved; only its pages were removed
test('save moves a validated report folder into the store and removes the draft', async (t) => {
  const { ctx, out, draft, name, store } = await storeFixture(t)
  const code = await runReportSave([draft], ctx)
  assert.equal(code, 0, out.join(''))
  const saved = path.join(store, name)
  assert.deepEqual((await fs.readdir(saved)).sort(), ['report.md', 'usage.md'])
  assert.equal(await fs.readFile(path.join(saved, 'report.md'), 'utf8'), '# Brief\n')
  await assert.rejects(fs.stat(draft), { code: 'ENOENT' })
  const text = out.join('')
  assert.match(text, new RegExp(`^saved ${name} to ${reEsc(saved)}\n`))
  assert.match(text, /list: hyp report list --local/)
  // The period hint is the range the generator encoded in the name, never today.
  assert.match(text, new RegExp(`publish: hyp report publish ${name} --kind usage-review --period 2026-08-01-to-2026-08-31\n`))
})

// @ref LLP 0585#pages [tests]: save takes the same default pages through the shared allow-list
test('save stores the default comparison, automation and repeated-work pages', async (t) => {
  const pages = { 'report.md': '# Brief\n', 'comparison.md': '# Comparison\n', 'work.md': '# Work\n', 'automation.md': '# Automation\n', 'repeated-work.md': '# Repeated work\n' }
  const { ctx, out, draft, name, store } = await storeFixture(t, { pages })
  assert.equal(await runReportSave([draft], ctx), 0, out.join(''))
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), Object.keys(pages).sort())
})

test('save resolves a relative folder against the command\'s cwd', async (t) => {
  const { ctx, draft, name, store } = await storeFixture(t)
  assert.equal(await runReportSave([`./${name}`], ctx), 0)
  assert.ok((await fs.stat(path.join(store, name, 'report.md'))).isFile())
  await assert.rejects(fs.stat(draft), { code: 'ENOENT' })
})

test('save --keep copies and leaves the draft where it was', async (t) => {
  const { ctx, out, draft, name, store } = await storeFixture(t)
  assert.equal(await runReportSave([draft, '--keep'], ctx), 0)
  assert.deepEqual((await fs.readdir(draft)).sort(), ['report.md', 'usage.md'])
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), ['report.md', 'usage.md'])
  assert.match(out.join(''), new RegExp(`kept: ${reEsc(draft)}`))
})

// @ref LLP 0465#save [tests]: the publish allow-list gates the store, so working notes never reach it
test('save refuses a folder with a stray file before creating anything in the store', async (t) => {
  const { ctx, err, draft, hypHome } = await storeFixture(t, { pages: { 'report.md': '# Brief\n', 'ledger.md': 'q1: ...\n' } })
  assert.equal(await runReportSave([draft], ctx), 2)
  assert.match(err.join(''), /unsupported report entry 'ledger\.md'/)
  // Nothing was created: not the store, not even HYP_HOME's reports parent.
  await assert.rejects(fs.stat(path.join(hypHome, 'reports')), { code: 'ENOENT' })
  // And the draft is intact.
  assert.deepEqual((await fs.readdir(draft)).sort(), ['ledger.md', 'report.md'])
})

test('save refuses a missing folder, a file, a folder without report.md, and an unsafe name', async (t) => {
  const { ctx, err, draft, cwd } = await storeFixture(t)
  assert.equal(await runReportSave([path.join(cwd, 'nowhere')], ctx), 2)
  assert.match(err.join(''), /no such directory/)
  assert.equal(await runReportSave([path.join(draft, 'report.md')], ctx), 2)
  assert.match(err.join(''), /is not a directory/)
  const noEntry = path.join(cwd, 'notes')
  await fs.mkdir(noEntry)
  await fs.writeFile(path.join(noEntry, 'usage.md'), '# Usage\n')
  assert.equal(await runReportSave([noEntry], ctx), 2)
  assert.match(err.join(''), /must contain report\.md/)
  const hidden = path.join(cwd, '.hidden-report')
  await fs.mkdir(hidden)
  await fs.writeFile(path.join(hidden, 'report.md'), '# Brief\n')
  assert.equal(await runReportSave([hidden], ctx), 2)
  assert.match(err.join(''), /folder name must match/)
  assert.equal(await runReportSave([], ctx), 2)
  assert.equal(await runReportSave([draft, '--nope'], ctx), 2)
})

test('save suffixes a taken name instead of overwriting, and says so', async (t) => {
  const { ctx, out, draft, name, store, cwd } = await storeFixture(t)
  assert.equal(await runReportSave([draft, '--keep'], ctx), 0)
  // A second draft with the same name and different content.
  await fs.writeFile(path.join(draft, 'report.md'), '# Brief, revised\n')
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.equal(await fs.readFile(path.join(store, name, 'report.md'), 'utf8'), '# Brief\n')
  assert.equal(await fs.readFile(path.join(store, `${name}-2`, 'report.md'), 'utf8'), '# Brief, revised\n')
  assert.match(out.join(''), new RegExp(`saved ${name}-2 to .* \\(${name} was taken\\)`))
  assert.match(out.join(''), new RegExp(`publish: hyp report publish ${name}-2 --kind usage-review --period 2026-08-01-to-2026-08-31`))
  assert.deepEqual(await fs.readdir(cwd), [])
})

test('the save receipt names the slot by path when its bare name would publish something else', async (t) => {
  const { ctx, out, draft, name, store, cwd } = await storeFixture(t)
  assert.equal(await runReportSave([draft, '--keep'], ctx), 0)
  // Another draft under cwd already carries the name the store suffixes to:
  // a bare name would publish that unreviewed draft, since a path wins.
  await fs.mkdir(path.join(cwd, `${name}-2`))
  out.length = 0
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.match(out.join(''), new RegExp(`publish: hyp report publish ${reEsc(shellWordForTest(path.join(store, `${name}-2`)))} --kind`))
  // A suffix that outgrows the name grammar is printed by path too.
  const long = 'r'.repeat(128)
  const { ctx: ctx2, out: out2, draft: draft2, store: store2 } = await storeFixture(t, { name: long })
  assert.equal(await runReportSave([draft2, '--keep'], ctx2), 0)
  assert.equal(await runReportSave([draft2], ctx2), 0)
  assert.match(out2.join(''), new RegExp(`publish: hyp report publish ${reEsc(shellWordForTest(path.join(store2, `${long}-2`)))} --kind`))
})

test('save refuses a folder that is already in the store', async (t) => {
  const { ctx, err, draft, name, store } = await storeFixture(t)
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.equal(await runReportSave([path.join(store, name)], ctx), 2)
  assert.match(err.join(''), /is already in the store/)
  assert.deepEqual(await fs.readdir(store), [name])
})

// @ref LLP 0518#refusals [tests]: a link is refused, so its target's pages are never unlinked
test('save refuses a symlinked folder and leaves the link, its target, and the store untouched', { skip: process.platform === 'win32' && 'symlink creation needs Developer Mode on win32' }, async (t) => {
  const { ctx, err, draft, cwd, hypHome } = await storeFixture(t)
  const link = path.join(cwd, 'hypaware-report-linked')
  await fs.symlink(draft, link)
  for (const argv of [[link], [link, '--keep']]) {
    err.length = 0
    assert.equal(await runReportSave(argv, ctx), 2)
    assert.match(err.join(''), /is a symbolic link; a move would empty its target and leave the link/)
  }
  assert.ok((await fs.lstat(link)).isSymbolicLink())
  assert.deepEqual((await fs.readdir(draft)).sort(), ['report.md', 'usage.md'])
  await assert.rejects(fs.stat(path.join(hypHome, 'reports')), { code: 'ENOENT' })
})

// @ref LLP 0518#refusals [tests]: a source holding the cwd is refused, so the shell is never left in a deleted directory
test('save refuses . and any folder holding the cwd, and leaves the draft and store untouched', async (t) => {
  const { ctx, err, draft, name, hypHome } = await storeFixture(t)
  const inner = path.join(draft, 'notes')
  await fs.mkdir(inner)
  for (const [where, source] of [[draft, '.'], [draft, draft], [inner, '..']]) {
    ctx.cwd = where
    err.length = 0
    assert.equal(await runReportSave([source], ctx), 2)
    assert.match(err.join(''), new RegExp(`holds the current directory; .*Run it from the folder's parent: hyp report save ${reEsc(name)}\n`))
  }
  assert.deepEqual((await fs.readdir(draft)).sort(), ['notes', 'report.md', 'usage.md'])
  await assert.rejects(fs.stat(path.join(hypHome, 'reports')), { code: 'ENOENT' })
})

// @ref LLP 0518#refusals [tests]: the refusals do not reach a plain folder saved from its parent
test('a plain folder named from its parent still saves after the link and cwd checks', async (t) => {
  const { ctx, draft, name, store } = await storeFixture(t)
  assert.equal(await runReportSave([name], ctx), 0)
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), ['report.md', 'usage.md'])
  await assert.rejects(fs.stat(draft), { code: 'ENOENT' })
})

test('save that runs out of space mid-copy leaves no slot, nothing to list or publish, and the draft intact', async (t) => {
  const pages = { 'report.md': '# Brief\n', 'usage.md': '# Usage\n', 'work.md': '# Work\n' }
  const { ctx, err, out, draft, name, store } = await storeFixture(t, { pages })
  // Fault injection: the third page writes a partial file, then the disk is
  // full. Before LLP 0519 the first two pages sat in a visible slot of that
  // name, which `list --local` showed and `publish <name>` sent.
  const original = fs.copyFile
  let copies = 0
  t.after(() => { fs.copyFile = original })
  fs.copyFile = /** @type {any} */ (async (/** @type {string} */ src, /** @type {string} */ dest, /** @type {number | undefined} */ mode) => {
    if (++copies === 3) {
      await fs.writeFile(dest, '# Wo')
      throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' })
    }
    return original(src, dest, mode)
  })
  assert.equal(await runReportSave([draft], ctx), 1)
  assert.match(err.join(''), /could not copy .* into the store: ENOSPC: no space left on device, copyfile; the source is untouched and nothing was saved\n$/)
  assert.doesNotMatch(err.join(''), /hidden partial copy/)
  assert.deepEqual(await fs.readdir(store), [])
  assert.deepEqual((await fs.readdir(draft)).sort(), Object.keys(pages))
  for (const [page, text] of Object.entries(pages)) assert.equal(await fs.readFile(path.join(draft, page), 'utf8'), text)

  out.length = 0
  assert.equal(await runReportList(['--local'], ctx), 0)
  assert.doesNotMatch(out.join(''), new RegExp(name))
  // From a directory with no draft of that name, so the bare name can only
  // resolve to the store.
  ctx.cwd = path.dirname(store)
  const { calls } = stubServer(t, () => ({ status: 201, json: {} }))
  assert.equal(await runReportPublish([name, '--kind', 'k', '--period', 'p'], ctx), 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /no saved report of that name/)

  // With space again, the retry takes the name itself, not `-2`.
  fs.copyFile = original
  out.length = 0
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.deepEqual(await fs.readdir(store), [name])
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), Object.keys(pages))
})

test('save names a hidden partial copy it could not remove', async (t) => {
  const { ctx, err, draft, store } = await storeFixture(t)
  const copy = fs.copyFile
  const rmdir = fs.rmdir
  t.after(() => { fs.copyFile = copy; fs.rmdir = rmdir })
  fs.copyFile = /** @type {any} */ (async () => { throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' }) })
  fs.rmdir = /** @type {any} */ (async () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }) })
  assert.equal(await runReportSave([draft], ctx), 1)
  const [left] = await fs.readdir(store)
  assert.match(left, /^\.saving-/)
  assert.match(err.join(''), new RegExp(`nothing was saved; a hidden partial copy is left at ${reEsc(path.join(store, left))} \\(EBUSY`))
  assert.deepEqual(await fs.readdir(path.join(store, left)), [])
})

test('save leaves a draft folder in place when a file appeared during the move, and names it', async (t) => {
  const { ctx, out, draft, name, store } = await storeFixture(t)
  // Validation ran against a clean folder; the stray file lands after. The
  // test cannot interleave, so it stands in for a race by writing the file
  // before the unlinks but after the copy would have validated: the command
  // never `rm -rf`s, so the outcome is the same.
  const original = fs.copyFile
  let planted = false
  t.after(() => { fs.copyFile = original })
  fs.copyFile = /** @type {any} */ (async (/** @type {string} */ src, /** @type {string} */ dest, /** @type {number | undefined} */ mode) => {
    if (!planted) {
      planted = true
      await fs.writeFile(path.join(draft, 'late-notes.txt'), 'x')
    }
    return original(src, dest, mode)
  })
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), ['report.md', 'usage.md'])
  assert.deepEqual(await fs.readdir(draft), ['late-notes.txt'])
  assert.match(out.join(''), /not removed: .*; its report pages are saved/)
})

test('save still succeeds with its receipt when the draft cannot be removed', async (t) => {
  const { ctx, out, draft, name, store } = await storeFixture(t)
  // A read-only draft: the copy lands, the first unlink fails. Stub unlink so
  // the test holds under root too, where chmod would not stop it.
  const original = fs.unlink
  t.after(() => { fs.unlink = original })
  fs.unlink = /** @type {any} */ (async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) })
  assert.equal(await runReportSave([draft], ctx), 0)
  assert.deepEqual((await fs.readdir(path.join(store, name))).sort(), ['report.md', 'usage.md'])
  assert.deepEqual((await fs.readdir(draft)).sort(), ['report.md', 'usage.md'])
  const text = out.join('')
  assert.match(text, /not removed: .*EACCES.*; its report pages are saved/)
  assert.match(text, /publish: hyp report publish /)
})

test('save telemetry records the outcome and never a path or name', async (t) => {
  const { ctx, draft, name } = await storeFixture(t)
  const { captured } = await captureSpans(t)
  assert.equal(await runReportSave([draft], ctx), 0)
  const { ctx: ctx2 } = await storeFixture(t, { pages: { 'report.md': '# b\n', 'ledger.md': 'x' } })
  assert.equal(await runReportSave([path.join(ctx2.cwd, name)], ctx2), 2)
  const spans = captured.filter((span) => span.name === 'report.save')
  assert.equal(spans.length, 2)
  assert.equal(spans[0].attributes.status, 'ok')
  assert.equal(spans[0].attributes.keep, false)
  assert.equal(spans[0].attributes.page_count, 2)
  assert.equal(spans[1].attributes.error_kind, 'unsupported-entry')
  for (const span of spans) {
    for (const value of Object.values(span.attributes)) {
      assert.ok(!String(value).includes(name), `span leaks the folder name: ${value}`)
      assert.ok(!String(value).includes(os.tmpdir()), `span leaks a path: ${value}`)
    }
  }
})

/* ---------- list: the saved section ---------- */

/**
 * @param {string} store
 * @param {string} name
 * @param {Date} mtime
 */
async function savedReport(store, name, mtime) {
  await fs.mkdir(path.join(store, name), { recursive: true })
  const brief = path.join(store, name, 'report.md')
  await fs.writeFile(brief, '# Brief\n')
  await fs.utimes(brief, mtime, mtime)
}

// @ref LLP 0465#list [tests]: --local reads the store and nothing else
test('list --local lists saved reports newest first without a remote read', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  const { calls } = stubServer(t, () => { throw new Error('--local must not contact a server') })
  await savedReport(store, 'hypaware-report-2026-07-01-to-2026-07-31', new Date('2026-08-02T10:00:00Z'))
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  await savedReport(store, '.hidden', new Date('2026-09-03T10:00:00Z'))
  await fs.mkdir(path.join(store, 'no-brief'))
  await fs.writeFile(path.join(store, 'stray.md'), '# not a folder\n')
  // Symlinked noise entries only where an unprivileged process can create
  // them; the ignores they exercise are extra coverage, not the listing rule.
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(store, 'hypaware-report-2026-08-01-to-2026-08-31'), path.join(store, 'linked'))
    await fs.mkdir(path.join(store, 'linked-brief'))
    await fs.symlink(path.join(store, 'hypaware-report-2026-08-01-to-2026-08-31', 'report.md'), path.join(store, 'linked-brief', 'report.md'))
  }
  assert.equal(await runReportList(['--local'], ctx), 0)
  assert.equal(calls.length, 0)
  const lines = out.join('').split('\n').filter(Boolean)
  assert.deepEqual(lines, [
    `saved reports (${store}):`,
    '  2026-09-02T10:00:00.000Z\tlocal\thypaware-report-2026-08-01-to-2026-08-31',
    '  2026-08-02T10:00:00.000Z\tlocal\thypaware-report-2026-07-01-to-2026-07-31',
    '  publish one: hyp report publish <name> --kind <kind> --period <period>',
  ])
})

test('list --local --json prints the saved rows as an array marked local', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  assert.equal(await runReportList(['--local', '--json'], ctx), 0)
  assert.deepEqual(JSON.parse(out.join('')), [
    { source: 'local', name: 'hypaware-report-2026-08-01-to-2026-08-31', path: path.join(store, 'hypaware-report-2026-08-01-to-2026-08-31'), modifiedAt: '2026-09-02T10:00:00.000Z' },
  ])
})

test('list --local with no store says where saves go', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  assert.equal(await runReportList(['--local'], ctx), 0)
  assert.match(out.join(''), new RegExp(`^no saved reports in ${reEsc(store)} - 'hyp report save <dir>'`))
})

test('list --local refuses the remote\'s selectors and filters', async (t) => {
  const { ctx, err } = await storeFixture(t)
  const { calls } = stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  for (const argv of [['--local', '--remote', 'prod'], ['--local', '--kind', 'k'], ['--local', '--recommendations'], ['--local', '--status', 'open'], ['--local', '--org', 'acme']]) {
    assert.equal(await runReportList(argv, ctx), 2, argv.join(' '))
  }
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /--local lists saved reports only and takes none of --remote/)
  assert.match(err.join(''), /takes none of --status/)
})

test('list caps the saved section at the newest 100 and counts the rest', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  for (let i = 0; i < 101; i++) {
    await savedReport(store, `r-${String(i).padStart(3, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, i)))
  }
  assert.equal(await runReportList(['--local'], ctx), 0)
  const lines = out.join('').split('\n').filter(Boolean)
  assert.equal(lines.length, 1 + 100 + 1 + 1)
  assert.match(lines[1], /\tr-100$/)
  assert.match(lines[100], /\tr-001$/)
  assert.equal(lines[101], '  1 more not listed (newest 100 shown)')
})

// @ref LLP 0465#list [tests]: saved reports are a section after the remote's rows in text
// @ref LLP 0467#json-remote-only [tests]: --json carries the remote's rows alone
test('list appends the saved section after the published reports, but not to the JSON array', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  stubServer(t, () => ({
    status: 200,
    json: { reports: [{ id: 'rpt-b', kind: 'usage-review', period: '2026-W29', title: 'Weekly', bytes: 1200, publishedAt: '2026-07-20T10:00:00.000Z' }] },
  }))
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  assert.equal(await runReportList([], ctx), 0)
  assert.deepEqual(out.join('').split('\n'), [
    '  2026-07-20T10:00:00.000Z\tusage-review/2026-W29\trpt-b\t1200 bytes\tWeekly',
    '',
    `saved reports (${store}):`,
    '  2026-09-02T10:00:00.000Z\tlocal\thypaware-report-2026-08-01-to-2026-08-31',
    '  publish one: hyp report publish <name> --kind <kind> --period <period>',
    '',
  ])
  out.length = 0
  assert.equal(await runReportList(['--json'], ctx), 0)
  const rows = JSON.parse(out.join(''))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'rpt-b')
  assert.equal(rows[0].source, undefined)
  out.length = 0
  assert.equal(await runReportList(['--local', '--json'], ctx), 0)
  assert.deepEqual(JSON.parse(out.join('')), [
    { source: 'local', name: 'hypaware-report-2026-08-01-to-2026-08-31', path: path.join(store, 'hypaware-report-2026-08-01-to-2026-08-31'), modifiedAt: '2026-09-02T10:00:00.000Z' },
  ])
})

// @ref LLP 0467#json-remote-only [tests]: a --limit/--before page holds only remote rows, so the next cursor is the last row's publishedAt
test('list --json pages by --limit and --before with no saved rows mixed in', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  const published = [
    { id: 'rpt-c', kind: 'usage-review', period: '2026-W30', bytes: 1, publishedAt: '2026-07-27T10:00:00.000Z' },
    { id: 'rpt-b', kind: 'usage-review', period: '2026-W29', bytes: 1, publishedAt: '2026-07-20T10:00:00.000Z' },
    { id: 'rpt-a', kind: 'usage-review', period: '2026-W28', bytes: 1, publishedAt: '2026-07-13T10:00:00.000Z' },
  ]
  const { calls } = stubServer(t, (/** @type {string} */ _method, /** @type {URL} */ url) => {
    const params = url.searchParams
    const before = params.get('before')
    const limit = Number(params.get('limit') ?? 100)
    return { status: 200, json: { reports: published.filter((r) => before === null || r.publishedAt < before).slice(0, limit) } }
  })
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  await savedReport(store, 'hypaware-report-2026-09-01-to-2026-09-30', new Date('2026-10-02T10:00:00Z'))
  /** @type {string[]} */
  const seen = []
  /** @type {string | null} */
  let before = null
  for (let page = 0; page < 5; page++) {
    out.length = 0
    const argv = ['--kind', 'usage-review', '--limit', '2', '--json', ...(before ? ['--before', before] : [])]
    assert.equal(await runReportList(argv, ctx), 0)
    const rows = JSON.parse(out.join(''))
    assert.ok(rows.length <= 2, `page ${page} exceeds --limit: ${rows.length}`)
    for (const row of rows) {
      assert.equal(row.source, undefined, `page ${page} carries a saved row`)
      assert.equal(typeof row.publishedAt, 'string')
      seen.push(row.id)
    }
    if (rows.length < 2) break
    before = rows[rows.length - 1].publishedAt
  }
  assert.deepEqual(seen, ['rpt-c', 'rpt-b', 'rpt-a'])
  assert.equal(calls.length, 2)
})

test('list with nothing published still shows the saved section after the hint', async (t) => {
  const { ctx, out, store } = await storeFixture(t)
  stubServer(t, () => ({ status: 200, json: { reports: [] } }))
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  assert.equal(await runReportList([], ctx), 0)
  const text = out.join('')
  assert.match(text, /^no reports published/)
  assert.match(text, /saved reports \(/)
})

// @ref LLP 0465#list [tests]: an implicit remote failure degrades to the saved section; an explicit one, or --json, keeps its exit
test('list degrades an implicit remote failure to the saved section, but not an explicit or --json one', async (t) => {
  const { ctx, out, err, store } = await storeFixture(t)
  stubServer(t, () => ({ status: 503, json: { error: 'unavailable' } }))
  await savedReport(store, 'hypaware-report-2026-08-01-to-2026-08-31', new Date('2026-09-02T10:00:00Z'))
  assert.equal(await runReportList([], ctx), 0)
  assert.match(err.join(''), /hyp report list: HTTP 503: unavailable - listing saved reports only\n/)
  assert.match(out.join(''), /saved reports \(/)
  for (const argv of [['--remote', 'prod'], ['--kind', 'usage-review'], ['--json']]) {
    out.length = 0
    err.length = 0
    assert.equal(await runReportList(argv, ctx), 1, argv.join(' '))
    assert.equal(out.join(''), '')
    assert.match(err.join(''), /HTTP 503: unavailable\n/)
    assert.doesNotMatch(err.join(''), /listing saved reports only/)
  }
  // The flat form never has a saved section to fall back to.
  err.length = 0
  assert.equal(await runReportList(['--recommendations'], ctx), 1)
  assert.doesNotMatch(err.join(''), /listing saved reports only/)
})

test('list with an unreadable store warns and still lists the remote', { skip: process.platform === 'win32' && 'chmod 0o000 does not make a directory unreadable on win32' }, async (t) => {
  const { ctx, out, err, store } = await storeFixture(t)
  stubServer(t, () => ({ status: 200, json: { reports: [{ id: 'rpt-b', kind: 'k', period: 'p', bytes: 1, publishedAt: 'x' }] } }))
  await fs.mkdir(store, { recursive: true })
  await fs.chmod(store, 0o000)
  // Restored in a `finally`, not `t.after`: the fixture's recursive rm cannot
  // enter a 0o000 directory, so a failed assertion would wedge the cleanup.
  try {
    assert.equal(await runReportList([], ctx), 0)
    assert.match(err.join(''), /cannot read saved reports in/)
    assert.match(out.join(''), /rpt-b/)
    err.length = 0
    assert.equal(await runReportList(['--local'], ctx), 1)
    assert.match(err.join(''), /cannot read saved reports in/)
  } finally {
    await fs.chmod(store, 0o700)
  }
})

/* ---------- publish by saved name ---------- */

// @ref LLP 0465#publish-by-name [tests]: a saved name is what publish takes once the folder left the caller's directory
test('publish takes a saved report by name and bundles the store folder', async (t) => {
  const { ctx, out, draft, name } = await storeFixture(t)
  assert.equal(await runReportSave([draft], ctx), 0)
  out.length = 0
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-1', kind: 'usage-review', period: '2026-08-01-to-2026-08-31', files: 2, bytes: 10 } } }))
  assert.equal(await runReportPublish([name, '--kind', 'usage-review', '--period', '2026-08-01-to-2026-08-31'], ctx), 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers['content-type'], 'application/gzip')
  assert.deepEqual(ustarMemberNames(zlib.gunzipSync(/** @type {Buffer} */ (calls[0].body))), ['report.md', 'usage.md'])
  assert.match(out.join(''), /published usage-review\/2026-08-01-to-2026-08-31\/rpt-1/)
})

test('publish prefers a path that exists over a saved report of the same name', async (t) => {
  const { ctx, draft, name, store } = await storeFixture(t)
  assert.equal(await runReportSave([draft, '--keep'], ctx), 0)
  await fs.writeFile(path.join(draft, 'report.md'), '# Brief, revised locally\n')
  await fs.rm(path.join(draft, 'usage.md'))
  const { calls } = stubServer(t, () => ({ status: 201, json: { report: { id: 'rpt-1', kind: 'k', period: 'p' } } }))
  assert.equal(await runReportPublish([name, '--kind', 'k', '--period', 'p'], ctx), 0)
  assert.deepEqual(ustarMemberNames(zlib.gunzipSync(/** @type {Buffer} */ (calls[0].body))), ['report.md'])
  assert.ok((await fs.stat(path.join(store, name, 'usage.md'))).isFile())
})

test('publish names the store when a bare name is neither a path nor saved', async (t) => {
  const { ctx, err, store } = await storeFixture(t)
  const { calls } = stubServer(t, () => ({ status: 201, json: {} }))
  assert.equal(await runReportPublish(['hypaware-report-2025-01-01-to-2025-01-31', '--kind', 'k', '--period', 'p'], ctx), 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), new RegExp(`no such file or directory: hypaware-report-2025-01-01-to-2025-01-31, and no saved report of that name in ${reEsc(store)}`))
  err.length = 0
  assert.equal(await runReportPublish(['./missing/dir', '--kind', 'k', '--period', 'p'], ctx), 2)
  assert.match(err.join(''), /no such file or directory: \.\/missing\/dir\n/)
})

test('generate tells the client to finish with hyp report save', async (t) => {
  const { ctx } = await generateFixture(t)
  const { deps, launches } = fixDeps()
  assert.equal(await runReportGenerate([], ctx, deps), 0)
  assert.match(launches[0].prompt, /'hyp report save <that directory>'/)
})

test('report generate help names the shipped skill\'s draft folder and says publishing is explicit', async () => {
  const { createCommandRegistry } = await import('../../src/core/registry/commands.js')
  const { registerCoreCommands } = await import('../../src/core/cli/core_commands.js')
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const help = String(registry.get('report generate')?.help ?? '').replace(/\s+/g, ' ')
  assert.match(help, /drafts \.\/hypaware-report-<from>-to-<to>\/ here, appending -2, -3, etc\. if it exists/)
  assert.match(help, /Publishing requires an explicit request\./)
  assert.match(help, /'hyp report save', which moves the folder into \$HYP_HOME\/reports\./)
  // The help and the reference say what every shipped copy of the skill does.
  const root = path.resolve(import.meta.dirname, '../..')
  for (const copy of [
    'hypaware-core/skills/hypaware-report/SKILL.md',
  ]) {
    const skill = (await fs.readFile(path.join(root, copy), 'utf8')).replace(/\s+/g, ' ')
    assert.match(skill, /Draft in `\.\/hypaware-report-<from>-to-<to>\/` or the requested destination\. Append `-2`, `-3`, etc\. if it exists/, copy)
  }
  const reference = (await fs.readFile(path.join(root, 'docs/CLI_REFERENCE.md'), 'utf8')).replace(/\s+/g, ' ')
  assert.match(reference, /The skill drafts `\.\/hypaware-report-<from>-to-<to>\/report\.md` and linked pages, using `-2`, `-3`, etc\. if the folder already exists/)
})

/* ---------- one launcher order for every command (#671) ---------- */

// The default is the first client in ascending id order, compared by code
// unit, and the picker offers that same order so its deadline fallback is
// the same default. Mixed case and non-ASCII ids, scrambled, so neither the
// input order nor a locale compare can pass for it.
const MIXED_IDS = ['émile', 'zeta', 'Zulu', 'beta', 'Émile', 'alpha']
const MIXED_ORDER = ['Zulu', 'alpha', 'beta', 'zeta', 'Émile', 'émile']

/**
 * The real `resolveLaunchers` over fixture clients. Their descriptors go
 * into the map the command built, because `hyp report generate` reads each
 * one's skill path off that same map afterwards.
 *
 * @param {any} deps
 */
function withMixedClients(deps) {
  deps.resolveLaunchers = async (/** @type {any} */ args) => {
    for (const id of MIXED_IDS) {
      args.descriptors.set(id, { plugin: `@test/${id}`, name: id, skillDir: `.${id}/skills`, launch: { bin: `bin-${id}`, args: ['{prompt}'], label: `Label ${id}` } })
    }
    return resolveLaunchers({ ...args, clients: MIXED_IDS, resolve: async (bin) => `/test-owned/${bin}` })
  }
  return deps
}

/** @param {string} home */
async function mixedReportSkills(home) {
  for (const id of MIXED_IDS) {
    const dir = path.join(home, `.${id}`, 'skills', 'hypaware-report')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Report skill\n')
  }
}

test('generate: the default and the picker share ascending client-id order', { timeout: 5000 }, async (t) => {
  const { ctx, home } = await generateFixture(t)
  await mixedReportSkills(home)
  // A run that cannot prompt takes the first.
  const piped = fixDeps()
  assert.equal(await runReportGenerate([], ctx, withMixedClients(piped.deps)), 0)
  assert.equal(piped.launches[0].launcher.client, MIXED_ORDER[0])

  // A terminal is offered the same order.
  ctx.stdout = ttyOut()
  ctx.stdin = silentTtyIn()
  const picked = fixDeps({ pick: async () => 'émile' })
  assert.equal(await runReportGenerate([], ctx, withMixedClients(picked.deps)), 0)
  assert.deepEqual(picked.prompts[0].options.map((/** @type {any} */ o) => o.value), MIXED_ORDER)
  assert.equal(picked.launches[0].launcher.client, 'émile')

  // An unanswered picker falls back to that same first.
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = silentTtyIn()
  const idle = fixDeps()
  delete idle.deps.select
  idle.deps.pickDeadlineMs = 50
  assert.equal(await runReportGenerate([], ctx, withMixedClients(idle.deps)), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(idle.launches[0].launcher.client, MIXED_ORDER[0])
})

test('fix: the default and the picker share ascending client-id order', { timeout: 5000 }, async (t) => {
  stubFixServer(t)
  // A run that cannot prompt takes the first.
  const { ctx } = ctxWith()
  const piped = fixDeps()
  assert.equal(await runReportFix([REC], ctx, withMixedClients(piped.deps)), 0)
  assert.equal(piped.launches[0].launcher.client, MIXED_ORDER[0])

  // A terminal is offered the same order.
  ctx.stdout = ttyOut()
  ctx.stdin = silentTtyIn()
  const picked = fixDeps({ pick: async () => 'émile' })
  assert.equal(await runReportFix([REC], ctx, withMixedClients(picked.deps)), 0)
  assert.deepEqual(picked.prompts[0].options.map((/** @type {any} */ o) => o.value), MIXED_ORDER)
  assert.equal(picked.launches[0].launcher.client, 'émile')

  // An unanswered picker falls back to that same first.
  const stdout = ttyOut()
  ctx.stdout = stdout
  ctx.stdin = silentTtyIn()
  const idle = fixDeps()
  delete idle.deps.select
  idle.deps.pickDeadlineMs = 50
  assert.equal(await runReportFix([REC], ctx, withMixedClients(idle.deps)), 0)
  assert.match(stdout.text(), /No answer at the client prompt - starting the first one\./)
  assert.equal(idle.launches[0].launcher.client, MIXED_ORDER[0])
})

// A recommendation published on its own, which a current server stores with
// no report (hypaware-server LLP 0705).
const LONE = 'hyprec-qcyx22sjav'
const LONE_ROW = { id: LONE, page: 'recommendation-no-python3', title: 'No python3 on the runner', standalone: true, publishedAt: '2026-11-12T09:00:00.000Z', url: `/v1/reports/_recommendations/${LONE}/page/` }
const LONE_PAGE = '# No python3 on the runner\n\n**Every job installs it. Pin it in the image.**\n'

/** @param {TestContext} t */
function stubLoneServer(t) {
  return stubServer(t, (method, url) => {
    const p = url.pathname
    if (p === '/v1/reports') return { status: 200, json: { reports: [{ ...REPORT, recommendations: [{ id: REC, page: 'recommendation-batch-the-retries' }] }] } }
    if (p === '/v1/reports/_recommendations') {
      // An older server ignores `standalone` and answers every row, so the
      // row a report carries is here too and must not be offered twice.
      return { status: 200, json: { recommendations: [LONE_ROW, { id: REC, page: 'recommendation-batch-the-retries', standalone: false, report: REPORT }] } }
    }
    if (p === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { recommendation: LONE_ROW } }
    if (p === `/v1/reports/_recommendations/${LONE}/page/recommendation-no-python3.md`) return { status: 200, body: new TextEncoder().encode(LONE_PAGE) }
    return { status: 404, json: { error: 'not_found' } }
  })
}

// @ref LLP 0604#no-report [tests]: the receipt names no report when the server answers none
test('recommend prints standalone when the server answers no report', async (t) => {
  const { file } = await tmpRecommendationFile()
  stubServer(t, () => ({ status: 201, json: { recommendation: LONE_ROW, url: LONE_ROW.url } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationPublish([file], ctx), 0)
  assert.equal(out.join(''), `published ${LONE} (standalone)\n  view: hyp recommendation get ${LONE}\n`)
})

test('recommend says already published, standalone, on a 200 with no report', async (t) => {
  const { file } = await tmpRecommendationFile()
  stubServer(t, () => ({ status: 200, json: { recommendation: LONE_ROW, url: LONE_ROW.url } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runRecommendationPublish([file], ctx), 0)
  assert.equal(out.join(''), `already published as ${LONE} (standalone, same content) - nothing new uploaded\n  view: hyp recommendation get ${LONE}\n`)
})

// @ref LLP 0604#no-report [tests]: the page is read under the id, at an address the CLI builds
test('get <rec-id> reads a report-less recommendation from its own page address', async (t) => {
  const { calls } = stubLoneServer(t)
  const { ctx, out } = ctxWith()
  assert.equal(await runReportGet([LONE, '--org', 'acme'], ctx), 0)
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    `/v1/reports/_recommendations/${LONE}`,
    `/v1/reports/_recommendations/${LONE}/page/recommendation-no-python3.md`,
  ])
  assert.equal(calls[1].url.searchParams.get('org'), 'acme')
  assert.ok(out.join('').startsWith(LONE_PAGE), 'the page comes first, unchanged')
})

test('get <rec-id> does not follow the url a report-less row carries', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    if (url.pathname === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { recommendation: { ...LONE_ROW, url: 'https://elsewhere.example/steal' } } }
    if (url.pathname === `/v1/reports/_recommendations/${LONE}/page/recommendation-no-python3.md`) return { status: 200, body: new TextEncoder().encode(LONE_PAGE) }
    return { status: 404, json: { error: 'not_found' } }
  })
  const { ctx } = ctxWith()
  assert.equal(await runReportGet([LONE], ctx), 0)
  assert.ok(calls.every((c) => c.url.host === 'hyp.internal'), 'every request went to the configured remote')
})

test('get <rec-id> still refuses an answer with no report that is not marked standalone', async (t) => {
  stubServer(t, () => ({ status: 200, json: { recommendation: { id: LONE, page: 'recommendation-no-python3' } } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([LONE], ctx), 1)
  assert.match(err.join(''), /answered without the recommendation's report/)
})

test('get <rec-id> on a report-less recommendation whose page is gone says so without a report to point at', async (t) => {
  stubServer(t, (method, url) => url.pathname === `/v1/reports/_recommendations/${LONE}`
    ? { status: 200, json: { recommendation: LONE_ROW } }
    : { status: 404, json: { error: 'unknown_recommendation' } })
  const { ctx, err } = ctxWith()
  assert.equal(await runReportGet([LONE], ctx), 1)
  assert.match(err.join(''), new RegExp(`^hyp report get: '${LONE}' has no page to read`))
})

test('list --recommendations shows a report-less row with its own publish time', async (t) => {
  stubServer(t, () => ({ status: 200, json: { recommendations: [LONE_ROW] } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportList(['--recommendations'], ctx), 0)
  assert.equal(out.join(''), `  ${LONE}\t2026-11-12T09:00:00.000Z\tstandalone\tNo python3 on the runner\n`)
})

test('fix <id> on a report-less recommendation starts the client and says it was published on its own', async (t) => {
  stubLoneServer(t)
  const { ctx } = ctxWith()
  const { deps, launches } = fixDeps()
  assert.equal(await runReportFix([LONE], ctx, deps), 0)
  assert.equal(launches.length, 1)
  assert.match(launches[0].prompt, new RegExp(`hyp recommendation get ${LONE}`))
  assert.match(launches[0].prompt, /one HypAware recommendation \(published on its own, in no report\): "No python3 on the runner"/)
})

// @ref LLP 0604#picker [tests]: report-less recommendations are one last group, and a row a report carries is not offered twice
test('fix with no id offers report-less recommendations as a last group', async (t) => {
  const { calls } = stubLoneServer(t)
  const { ctx } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  let asked = 0
  const { deps, launches, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => asked++ === 0 ? spec.options.at(-1).value : spec.options[0].value })
  assert.equal(await runReportFix([], ctx, deps), 0)
  assert.equal(calls[1].url.pathname, '/v1/reports/_recommendations')
  assert.equal(calls[1].url.searchParams.get('standalone'), 'true')
  assert.deepEqual(prompts[0].options, [
    { value: '0', label: 'Weekly', summary: '2026-07-20  usage-review/2026-W29  1 recommendation' },
    { value: '1', label: 'Standalone recommendations', summary: 'in no report  1 recommendation' },
  ])
  assert.deepEqual(prompts[1].options, [{ value: LONE, label: 'No python3 on the runner', summary: LONE }])
  assert.equal(launches.length, 1)
  assert.match(launches[0].prompt, new RegExp(`hyp recommendation get ${LONE}`))
})

test('fix with a --kind filter does not ask for report-less recommendations', async (t) => {
  const { calls } = stubFixServer(t)
  const { ctx } = ctxWith()
  ctx.stdin.isTTY = true
  ctx.stdout.isTTY = true
  const { deps, prompts } = fixDeps({ pick: async (/** @type {any} */ spec) => spec.options[0].value })
  assert.equal(await runReportFix(['--kind', 'usage-review'], ctx, deps), 0)
  assert.ok(!calls.some((c) => c.url.pathname === '/v1/reports/_recommendations'))
  assert.equal(prompts[0].options.length, 1)
})

/* ---------- delete <rec-id> ---------- */

// @ref LLP 0604#delete [tests]: a lone recommendation id deletes a report-less recommendation
test('delete <rec-id> resolves a standalone recommendation and deletes it at an address built from the id', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    if (method === 'GET' && url.pathname === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { recommendation: { ...LONE_ROW, url: 'https://elsewhere.example/steal' } } }
    if (method === 'DELETE' && url.pathname === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { status: 'deleted' } }
    return { status: 404, json: { error: 'not_found' } }
  })
  const { ctx, out } = ctxWith()
  assert.equal(await runReportDelete([LONE, '--yes', '--org', 'acme'], ctx), 0)
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    `GET /v1/reports/_recommendations/${LONE}`,
    `DELETE /v1/reports/_recommendations/${LONE}`,
  ])
  assert.ok(calls.every((c) => c.url.host === 'hyp.internal'), 'every request went to the configured remote')
  assert.equal(calls[1].url.searchParams.get('org'), 'acme')
  assert.equal(out.join(''), `deleted ${LONE}\n`)
})

test('delete <rec-id> refuses a recommendation inside a report and names the command that deletes the report', async (t) => {
  const { calls } = stubServer(t, (method, url) => url.pathname === `/v1/reports/_recommendations/${REC}`
    ? { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', standalone: false }, report: REPORT } }
    : { status: 404, json: { error: 'not_found' } })
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete([REC, '--yes', '--org', 'acme'], ctx), 1)
  assert.ok(calls.every((c) => c.method === 'GET'), 'nothing was deleted')
  assert.match(err.join(''), /a report is deleted whole - nothing was deleted/)
  assert.match(err.join(''), /'hyp report delete usage-review 2026-W29 rpt-b --org acme'/)
})

test('delete <rec-id> against an older server, which answers a one-page report, deletes nothing', async (t) => {
  const wrapper = { id: 'rpt-lone', kind: 'recommendation', period: '2026-11-12', title: 'No python3 on the runner' }
  const { calls } = stubServer(t, (method, url) => url.pathname === `/v1/reports/_recommendations/${LONE}`
    ? { status: 200, json: { recommendation: { id: LONE, page: 'recommendation-no-python3' }, report: wrapper } }
    : { status: 404, json: { error: 'not_found' } })
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete([LONE, '--yes'], ctx), 1)
  assert.ok(calls.every((c) => c.method === 'GET'), 'nothing was deleted')
  assert.match(err.join(''), /'hyp report delete recommendation 2026-11-12 rpt-lone'/)
})

test('delete <rec-id> deletes nothing when the answer has no report and no standalone mark', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendation: { id: LONE, page: 'recommendation-no-python3' } } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete([LONE, '--yes'], ctx), 1)
  assert.ok(calls.every((c) => c.method === 'GET'), 'nothing was deleted')
  assert.match(err.join(''), /answered without the recommendation's report/)
})

test('delete <rec-id> with an unknown id deletes nothing', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 404, json: { error: 'unknown_recommendation' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete([LONE, '--yes'], ctx), 1)
  assert.deepEqual(calls.map((c) => c.method), ['GET'])
  assert.match(err.join(''), new RegExp(`no recommendation '${LONE}'`))
})

test('delete <rec-id> refuses without --yes off a TTY before asking the server anything', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { recommendation: LONE_ROW } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete([LONE], ctx), 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /pass --yes/)
})

test('delete with three arguments is still a report delete, even when the kind looks like a recommendation id', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { status: 'deleted' } }))
  const { ctx, out } = ctxWith()
  assert.equal(await runReportDelete([LONE, 'p', 'rpt-1', '--yes'], ctx), 0)
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`DELETE /v1/reports/${LONE}/p/rpt-1`])
  assert.equal(out.join(''), `deleted ${LONE}/p/rpt-1\n`)
})

test('delete with one argument that is not a recommendation id prints the usage', async (t) => {
  const { calls } = stubServer(t, () => ({ status: 200, json: { status: 'deleted' } }))
  const { ctx, err } = ctxWith()
  assert.equal(await runReportDelete(['rpt-1', '--yes'], ctx), 2)
  assert.equal(calls.length, 0)
  assert.match(err.join(''), /usage: hyp report delete <kind> <period> <id> \| <rec-id>/)
})

/* ---------- hyp recommendation: the same runners under their own noun ---------- */

// @ref LLP 0614#list [tests]: the flat listing without the report command's flag, and the server's standalone filter
test('recommendation list lists the flat form and passes --standalone through', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    assert.equal(url.pathname, '/v1/reports/_recommendations')
    return { status: 200, json: { recommendations: FLAT_ROWS } }
  })
  const { ctx, out, err } = ctxWith()
  assert.equal(await runRecommendationList([], ctx), 0)
  assert.equal(calls[0].url.searchParams.has('standalone'), false)
  assert.match(out.join(''), /hyprec-fedcba9876543210\t2026-10-03T09:00:00.000Z\tstandalone\tNo python3 on the runner/)
  assert.equal(await runRecommendationList(['--standalone', '--status', 'open'], ctx), 0)
  assert.equal(calls[1].url.searchParams.get('standalone'), 'true')
  assert.equal(calls[1].url.searchParams.get('status'), 'open')
  // Report-only flags are not this command's.
  assert.equal(await runRecommendationList(['--local'], ctx), 2)
  assert.match(err.join(''), /--local/)
  assert.equal(calls.length, 2)
})

// @ref LLP 0614#decision [tests]: the recommendation commands take a recommendation id and nothing else
test('recommendation get reads by id and refuses a report address', async (t) => {
  const { calls } = stubLoneServer(t)
  const { ctx, out, err } = ctxWith()
  assert.equal(await runRecommendationGet([LONE, '--org', 'acme'], ctx), 0)
  assert.equal(calls[0].url.pathname, `/v1/reports/_recommendations/${LONE}`)
  assert.ok(out.join('').startsWith(LONE_PAGE))
  const before = calls.length
  assert.equal(await runRecommendationGet(['usage-review'], ctx), 2)
  assert.match(err.join(''), /^hyp recommendation get: 'usage-review' is not a recommendation id/)
  assert.equal(await runRecommendationGet([], ctx), 2)
  assert.match(err.join(''), /hyp recommendation get: a recommendation id is required/)
  assert.equal(calls.length, before, 'a refused id never reaches the server')
})

test('recommendation delete deletes a standalone one and names the report command for one inside a report', async (t) => {
  const { calls } = stubServer(t, (method, url) => {
    if (method === 'GET' && url.pathname === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { recommendation: LONE_ROW } }
    if (method === 'DELETE' && url.pathname === `/v1/reports/_recommendations/${LONE}`) return { status: 200, json: { status: 'deleted' } }
    if (url.pathname === `/v1/reports/_recommendations/${REC}`) return { status: 200, json: { recommendation: { id: REC, page: 'recommendation-batch-the-retries', standalone: false }, report: REPORT } }
    return { status: 404, json: { error: 'not_found' } }
  })
  const { ctx, out, err } = ctxWith()
  assert.equal(await runRecommendationDelete([LONE, '--yes'], ctx), 0)
  assert.equal(out.join(''), `deleted ${LONE}\n`)
  assert.equal(await runRecommendationDelete([REC, '--yes'], ctx), 1)
  assert.match(err.join(''), /^hyp recommendation delete: .*a report is deleted whole - nothing was deleted/)
  assert.match(err.join(''), /'hyp report delete usage-review 2026-W29 rpt-b'/)
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1)
})
