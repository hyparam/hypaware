// @ts-check

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { createControlHandler } from '../../src/core/control/session_ignore.js'
import {
  applyPathRewrite,
  compileUpstreams,
  forwardHeaders,
  interceptsHost,
  matchUpstream,
  matchUpstreamByHost,
  narrowAcceptEncoding,
  pathMatchesPrefix,
  startProxy,
} from '../../hypaware-core/plugins-workspace/ai-gateway/src/proxy.js'

// @ref LLP 0109#consequences [tests]: `x-hypaware-*` request headers are
// gateway-local metadata (projector match signal + undo record); the
// upstream request must never carry them, while ordinary headers pass
// through untouched.
test('forwardHeaders strips x-hypaware-* request headers before proxying upstream', () => {
  const out = forwardHeaders({
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'x-hypaware-client': 'openclaw',
    'X-HypAware-Marker': '{"port":4317}',
    'x-hypaware': 'boundary case: no trailing dash, forwarded',
  }, 'api.anthropic.com')
  assert.equal(out['content-type'], 'application/json')
  assert.equal(out['anthropic-version'], '2023-06-01')
  assert.equal(out.host, 'api.anthropic.com')
  assert.equal(out['x-hypaware-client'], undefined)
  assert.equal(out['X-HypAware-Marker'], undefined)
  assert.equal(out['x-hypaware'], 'boundary case: no trailing dash, forwarded')
})

test('compileUpstreams sorts by descending priority, then longer prefix, then registration order', () => {
  const compiled = compileUpstreams([
    { name: 'short-default', base_url: 'http://a', path_prefix: '/' },
    { name: 'specific-low-pri', base_url: 'http://b', path_prefix: '/v1/foo', priority: 1 },
    { name: 'specific-high-pri', base_url: 'http://c', path_prefix: '/v1/foo', priority: 5 },
    { name: 'wider-high-pri', base_url: 'http://d', path_prefix: '/v1', priority: 5 },
  ])
  assert.deepEqual(
    compiled.map((u) => u.name),
    ['specific-high-pri', 'wider-high-pri', 'specific-low-pri', 'short-default'],
  )
})

test('compileUpstreams rejects non-http(s) base_url', () => {
  assert.throws(
    () => compileUpstreams([{ name: 'bad', base_url: 'ftp://x/', path_prefix: '/' }]),
    /must use http:\/\/ or https:\/\//,
  )
})

// @ref LLP 0313#the-rewrite-is-declarative-data [tests]: a single path-segment
// prefix swap, applied by core, validated once at compile
test('applyPathRewrite swaps the prefix and carries the rest verbatim', () => {
  const rule = { from: '/backend-api/codex', to: '/v1' }
  assert.equal(applyPathRewrite('/backend-api/codex/responses', rule), '/v1/responses')
  assert.equal(applyPathRewrite('/backend-api/codex', rule), '/v1')
  assert.equal(applyPathRewrite('/backend-api/codex/a/b', rule), '/v1/a/b')
  // Segment boundary: a look-alike is not under the prefix and is untouched.
  assert.equal(applyPathRewrite('/backend-api/codexx/responses', rule), '/backend-api/codexx/responses')
  assert.equal(applyPathRewrite('/v1/responses', rule), '/v1/responses')
  assert.equal(applyPathRewrite('/v1/responses', undefined), '/v1/responses')
})

// A `to` of '/' is the "strip the prefix entirely" rule. The rest of the
// path already carries the separator (`pathMatchesPrefix` matches on segment
// boundaries), so concatenating would forward '//responses'.
test('applyPathRewrite does not double the separator when rewriting to the root', () => {
  const rule = { from: '/backend-api/codex', to: '/' }
  assert.equal(applyPathRewrite('/backend-api/codex/responses', rule), '/responses')
  assert.equal(applyPathRewrite('/backend-api/codex/a/b', rule), '/a/b')
  // The prefix on its own leaves nothing behind, so the root is the path.
  assert.equal(applyPathRewrite('/backend-api/codex', rule), '/')
})

test('compileUpstreams carries a valid rewrite onto the compiled upstream', () => {
  const [compiled] = compileUpstreams([{
    name: 'openai-codex',
    base_url: 'https://api.openai.com',
    path_prefix: '/backend-api/codex',
    rewrite: { from: '/backend-api/codex', to: '/v1' },
  }])
  assert.deepEqual(compiled.rewrite, { from: '/backend-api/codex', to: '/v1' })
})

for (const bad of [
  { label: 'a relative prefix', rewrite: { from: 'backend-api/codex', to: '/v1' } },
  { label: 'a path escape', rewrite: { from: '/backend-api/codex', to: '/v1/../../etc' } },
  { label: 'a glued-on query string', rewrite: { from: '/backend-api/codex', to: '/v1?key=leaked' } },
  { label: 'a trailing slash', rewrite: { from: '/backend-api/codex', to: '/v1/' } },
  { label: 'a missing field', rewrite: { from: '/backend-api/codex' } },
  { label: 'a non-object rule', rewrite: 'from /backend-api/codex to /v1' },
  // '/' clears every other check (leading slash, non-empty, no query, and the
  // trailing-slash rule skips a single character) and then matches every path
  // while slicing away its leading separator, so '/responses' would leave as
  // '/v1responses'. A `from` is a prefix to strip; the whole path is not one.
  { label: 'a from of the bare root', rewrite: { from: '/', to: '/v1' } },
]) {
  test(`compileUpstreams rejects ${bad.label} in a rewrite`, () => {
    assert.throws(
      () => compileUpstreams([{
        name: 'bad',
        base_url: 'https://api.openai.com',
        path_prefix: '/backend-api/codex',
        rewrite: /** @type {any} */ (bad.rewrite),
      }]),
      /upstream "bad"/,
    )
  })
}

// @ref LLP 0313#the-rewrite-is-declarative-data [tests]: a rewriting entry is
// a reverse-proxy door's rule and claims no host, so the two host-keyed
// predicates have to skip it in step.
//
// The pair is directional and the direction matters: `interceptsHost` decides
// whether to terminate a CONNECT, `matchUpstreamByHost` decides where the
// terminated request then goes. If the first can say yes where the second
// says no, the tunnel is decrypted after `200 Connection Established` and
// then 502s, which kills that client's egress to the host rather than only
// its capture.
test('interceptsHost never outruns matchUpstreamByHost on a rewriting upstream', () => {
  // The shipping shape: a non-rewriting entry owns the host, so nothing moves.
  const shipping = compileUpstreams([
    { name: 'openai', base_url: 'https://api.openai.com', path_prefix: '/v1' },
    {
      name: 'openai-codex',
      base_url: 'https://api.openai.com',
      path_prefix: '/backend-api/codex',
      priority: 10,
      rewrite: { from: '/backend-api/codex', to: '/v1' },
    },
  ])
  assert.equal(interceptsHost(shipping, 'api.openai.com', 443), true)
  assert.equal(matchUpstreamByHost(shipping, 'api.openai.com', 443)?.name, 'openai')

  // The shape that inverted the pair: operator config repointed `openai`
  // elsewhere by name, leaving the rewriting entry as the only one naming
  // api.openai.com. The host must fall out of the intercept set with it.
  const onlyRewriting = compileUpstreams([
    { name: 'openai', base_url: 'https://codex-proxy.corp.internal', path_prefix: '/v1' },
    {
      name: 'openai-codex',
      base_url: 'https://api.openai.com',
      path_prefix: '/backend-api/codex',
      priority: 10,
      rewrite: { from: '/backend-api/codex', to: '/v1' },
    },
  ])
  assert.equal(matchUpstreamByHost(onlyRewriting, 'api.openai.com', 443), undefined)
  assert.equal(
    interceptsHost(onlyRewriting, 'api.openai.com', 443),
    false,
    'the tunnel would be terminated and then 502, killing egress the blind tunnel used to carry'
  )
})

test('compileUpstreams rejects a rewrite.from outside the upstream path_prefix', () => {
  assert.throws(
    () => compileUpstreams([{
      name: 'bad',
      base_url: 'https://api.openai.com',
      path_prefix: '/backend-api/codex',
      rewrite: { from: '/v1', to: '/v2' },
    }]),
    /is outside its path_prefix/,
  )
})

test('compileUpstreams rejects unparseable base_url', () => {
  assert.throws(
    () => compileUpstreams([{ name: 'bad', base_url: 'not a url', path_prefix: '/' }]),
    /invalid base_url for upstream "bad"/,
  )
})

test('matchUpstream invokes match() and returns the first upstream whose match() is true', () => {
  /** @type {string[]} */
  const calls = []
  const compiled = compileUpstreams([
    {
      name: 'anthropic-like',
      base_url: 'http://a',
      priority: 10,
      match: (input) => {
        calls.push(`anthropic:${input.path}`)
        return input.path.startsWith('/v1/messages')
      },
    },
    {
      name: 'codex-like',
      base_url: 'http://b',
      priority: 5,
      match: (input) => {
        calls.push(`codex:${input.path}`)
        return input.path.startsWith('/v1/responses')
      },
    },
  ])
  const chosen = matchUpstream(compiled, 'POST', '/v1/responses', {})
  assert.equal(chosen?.name, 'codex-like')
  assert.deepEqual(calls, ['anthropic:/v1/responses', 'codex:/v1/responses'])
})

test('matchUpstream short-circuits on the first match - lower-priority match() is not called', () => {
  let lowCalled = false
  const compiled = compileUpstreams([
    {
      name: 'always',
      base_url: 'http://a',
      priority: 10,
      match: () => true,
    },
    {
      name: 'never-reached',
      base_url: 'http://b',
      priority: 5,
      match: () => {
        lowCalled = true
        return true
      },
    },
  ])
  const chosen = matchUpstream(compiled, 'GET', '/anything', {})
  assert.equal(chosen?.name, 'always')
  assert.equal(lowCalled, false)
})

test('matchUpstream ties on priority are broken by registration order', () => {
  const compiled = compileUpstreams([
    { name: 'first',  base_url: 'http://a', priority: 10, match: () => true },
    { name: 'second', base_url: 'http://b', priority: 10, match: () => true },
  ])
  const chosen = matchUpstream(compiled, 'GET', '/x', {})
  assert.equal(chosen?.name, 'first')
})

test('matchUpstream falls back to path-prefix when no match() is supplied', () => {
  const compiled = compileUpstreams([
    { name: 'echo', base_url: 'http://a', path_prefix: '/v1/echo' },
    { name: 'all',  base_url: 'http://b', path_prefix: '/' },
  ])
  assert.equal(matchUpstream(compiled, 'GET', '/v1/echo/x', {})?.name, 'echo')
  assert.equal(matchUpstream(compiled, 'GET', '/other', {})?.name, 'all')
})

test('matchUpstream treats a throwing match() as a non-match and continues to the next upstream', () => {
  const compiled = compileUpstreams([
    {
      name: 'boom',
      base_url: 'http://a',
      priority: 10,
      match: () => { throw new Error('boom') },
    },
    { name: 'fallback', base_url: 'http://b', priority: 5, path_prefix: '/' },
  ])
  assert.equal(matchUpstream(compiled, 'GET', '/x', {})?.name, 'fallback')
})

test('matchUpstream returns undefined when nothing matches', () => {
  const compiled = compileUpstreams([
    { name: 'codex', base_url: 'http://a', path_prefix: '/v1/responses' },
  ])
  assert.equal(matchUpstream(compiled, 'GET', '/v1/messages', {}), undefined)
})

test('matchUpstream hands match() a lowercased, array-valued header view', () => {
  /** @type {Record<string, string[]> | undefined} */
  let received
  const compiled = compileUpstreams([
    {
      name: 'capture',
      base_url: 'http://a',
      match: (input) => {
        received = input.headers
        return true
      },
    },
  ])
  matchUpstream(compiled, 'POST', '/x', { 'Content-Type': 'text/plain', 'X-Multi': ['a', 'b'] })
  assert.ok(received, 'match() should have been invoked')
  assert.deepEqual(received['content-type'], ['text/plain'])
  assert.deepEqual(received['x-multi'], ['a', 'b'])
})

test('pathMatchesPrefix: catch-all root, exact, segment, and non-match', () => {
  assert.equal(pathMatchesPrefix('/anything', '/'), true)
  assert.equal(pathMatchesPrefix('/v1/messages', '/v1/messages'), true)
  assert.equal(pathMatchesPrefix('/v1/messages/foo', '/v1/messages'), true)
  assert.equal(pathMatchesPrefix('/v1/messagesfoo', '/v1/messages'), false)
  assert.equal(pathMatchesPrefix('/v2/messages', '/v1/messages'), false)
})

test('a /_hypaware/* control request is handled locally: not forwarded to a catch-all upstream and starts no exchange (R2)', async () => {
  // @ref LLP 0066#control-path [tests]: the control short-circuit runs BEFORE
  // matchUpstream, so even a catch-all (`/`) upstream cannot leak a control
  // request to a provider, and no exchange is recorded for it.
  let upstreamHit = false
  const upstream = http.createServer((req, res) => {
    upstreamHit = true
    req.resume()
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('upstream')
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const upstreamAddr = upstream.address()
  assert.ok(upstreamAddr && typeof upstreamAddr === 'object')
  const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`

  const ignoredSessions = /** @type {Set<string>} */ (new Set())
  let startExchangeCalls = 0
  const proxy = await startProxy({
    listen: '127.0.0.1:0',
    upstreams: [{ name: 'catch-all', base_url: upstreamUrl, path_prefix: '/' }],
    startExchange: () => {
      startExchangeCalls++
      // Minimal Exchange stub: enough surface for the proxy to forward a
      // normal request through it (a control request never reaches here).
      return /** @type {any} */ ({
        isSse: false,
        response: undefined,
        setResponseStart() {},
        appendResponseChunk() {},
        appendRequestChunk() {},
        consumeStreamChunk() {},
        setError() {},
      })
    },
    onExchangeFinished: () => {},
    onControlRequest: createControlHandler({ ignoredSessions }),
  })

  try {
    // The control request is served locally over the ignored-session set.
    const controlRes = await fetch(`http://${proxy.host}:${proxy.port}/_hypaware/ignore/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-control' }),
    })
    const controlBody = await controlRes.json()
    assert.equal(controlRes.status, 200)
    assert.deepEqual(controlBody, { session_id: 'sess-control', ignored: true, total: 1 })
    assert.ok(ignoredSessions.has('sess-control'), 'the control request updated the set locally')
    assert.equal(startExchangeCalls, 0, 'a control request starts no exchange')
    assert.equal(upstreamHit, false, 'a control request is never forwarded to the catch-all upstream')

    // A normal request under the same catch-all IS forwarded and DOES record.
    const proxied = await fetch(`http://${proxy.host}:${proxy.port}/v1/anything`)
    assert.equal(await proxied.text(), 'upstream')
    assert.equal(upstreamHit, true, 'a non-control request still reaches the catch-all upstream')
    assert.equal(startExchangeCalls, 1, 'a non-control request records exactly one exchange')
  } finally {
    await proxy.stop()
    await new Promise((resolve, reject) => {
      upstream.close((err) => (err ? reject(err) : resolve(undefined)))
    })
  }
})

test('R2 proxy edge cases: query string and trailing slash stay local; a look-alike path is proxied', async () => {
  // @ref LLP 0066#control-path [tests]: R2 edge cases end-to-end through
  // startProxy with a catch-all (`/`) upstream registered, asserting via
  // which side actually served the request (the control router vs the
  // upstream stub), not just status codes.
  let upstreamHit = false
  /** @type {string | undefined} */
  let upstreamHitPath
  const upstream = http.createServer((req, res) => {
    upstreamHit = true
    upstreamHitPath = req.url
    req.resume()
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('upstream')
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const upstreamAddr = upstream.address()
  assert.ok(upstreamAddr && typeof upstreamAddr === 'object')
  const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`

  const ignoredSessions = /** @type {Set<string>} */ (new Set())
  let startExchangeCalls = 0
  const proxy = await startProxy({
    listen: '127.0.0.1:0',
    upstreams: [{ name: 'catch-all', base_url: upstreamUrl, path_prefix: '/' }],
    startExchange: () => {
      startExchangeCalls++
      return /** @type {any} */ ({
        isSse: false,
        response: undefined,
        setResponseStart() {},
        appendResponseChunk() {},
        appendRequestChunk() {},
        consumeStreamChunk() {},
        setError() {},
      })
    },
    onExchangeFinished: () => {},
    onControlRequest: createControlHandler({ ignoredSessions }),
  })

  try {
    // A query string on the exact control path is still handled locally as
    // a control request: the query string lives in URL.search, not
    // .pathname, so it does not change the control-path match.
    upstreamHit = false
    startExchangeCalls = 0
    const withQuery = await fetch(`http://${proxy.host}:${proxy.port}/_hypaware/ignore/session?x=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-query' }),
    })
    const withQueryBody = await withQuery.json()
    assert.equal(withQuery.status, 200)
    assert.deepEqual(withQueryBody, { session_id: 'sess-query', ignored: true, total: 1 })
    assert.ok(ignoredSessions.has('sess-query'), 'the control request with a query string updated the set locally')
    assert.equal(upstreamHit, false, 'a control request with a query string is never proxied upstream')
    assert.equal(startExchangeCalls, 0, 'a control request with a query string starts no exchange')

    // A trailing slash no longer matches IGNORE_SESSION_PATH exactly, so the
    // control router itself 404s it, but it is still handled LOCALLY, never
    // forwarded to the catch-all upstream.
    upstreamHit = false
    startExchangeCalls = 0
    const trailingSlash = await fetch(`http://${proxy.host}:${proxy.port}/_hypaware/ignore/session/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess-trailing' }),
    })
    assert.equal(trailingSlash.status, 404, 'the control router itself 404s an unrecognized exact path')
    assert.equal(ignoredSessions.has('sess-trailing'), false, 'nothing is recorded for the 404 path')
    assert.equal(upstreamHit, false, 'a trailing-slash control-look-alike path is never proxied upstream')
    assert.equal(startExchangeCalls, 0, 'a trailing-slash control-look-alike path starts no exchange')

    // A look-alike path that is NOT a `/_hypaware/` segment (no separating
    // slash) is not a control path at all, so it reaches the catch-all
    // upstream like any other request.
    upstreamHit = false
    startExchangeCalls = 0
    const lookAlike = await fetch(`http://${proxy.host}:${proxy.port}/_hypawarefoo`)
    assert.equal(await lookAlike.text(), 'upstream')
    assert.equal(upstreamHit, true, 'a look-alike path that is not a /_hypaware/ segment is proxied upstream')
    assert.equal(upstreamHitPath, '/_hypawarefoo')
    assert.equal(startExchangeCalls, 1, 'a proxied look-alike path records exactly one exchange')
  } finally {
    await proxy.stop()
    await new Promise((resolve, reject) => {
      upstream.close((err) => (err ? reject(err) : resolve(undefined)))
    })
  }
})

test('an unknown /_hypaware/* path with no control handler is 404ed locally, not proxied', async () => {
  // With no onControlRequest wired, the proxy still short-circuits the reserved
  // prefix to a local 404 rather than forwarding it to the catch-all upstream.
  let upstreamHit = false
  const upstream = http.createServer((req, res) => {
    upstreamHit = true
    req.resume()
    res.writeHead(200)
    res.end('upstream')
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const upstreamAddr = upstream.address()
  assert.ok(upstreamAddr && typeof upstreamAddr === 'object')

  const proxy = await startProxy({
    listen: '127.0.0.1:0',
    upstreams: [{ name: 'catch-all', base_url: `http://127.0.0.1:${upstreamAddr.port}`, path_prefix: '/' }],
    startExchange: () => /** @type {any} */ ({}),
    onExchangeFinished: () => {},
  })

  try {
    const res = await fetch(`http://${proxy.host}:${proxy.port}/_hypaware/ignore/session`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 404)
    assert.equal(upstreamHit, false, 'the reserved prefix is never proxied even without a handler')
  } finally {
    await proxy.stop()
    await new Promise((resolve, reject) => {
      upstream.close((err) => (err ? reject(err) : resolve(undefined)))
    })
  }
})

/** @param {string} coding */
const decodesWithoutZstd = coding => ['identity', 'gzip', 'x-gzip', 'br', 'deflate'].includes(coding)
/** @param {string} coding */
const decodesWithZstd = coding => decodesWithoutZstd(coding) || coding === 'zstd'

test('narrowAcceptEncoding keeps only codings the recorder decodes, in the client\'s own text', () => {
  /** @type {[string | undefined, string | undefined, string | undefined][]} [header, without zstd, with zstd] */
  const cases = [
    // Codex 0.171 (reqwest gzip + zstd features).
    ['gzip, zstd', 'gzip', 'gzip, zstd'],
    ['gzip, deflate, br, zstd', 'gzip, deflate, br', 'gzip, deflate, br, zstd'],
    // q-values ride with their token; mixed case and spaces are kept as sent.
    ['GZip ;q=0.8,  ZSTD;q=1.0', 'GZip ;q=0.8', 'GZip ;q=0.8,  ZSTD;q=1.0'],
    ['  gzip ,  zstd  ', 'gzip', '  gzip ,  zstd  '],
    // A refusal advertises nothing, so it stays and changes nothing.
    ['gzip, zstd;q=0', 'gzip, zstd;q=0', 'gzip, zstd;q=0'],
    ['zstd;Q=0.000, br', 'zstd;Q=0.000, br', 'zstd;Q=0.000, br'],
    // The star token would let the upstream choose any coding.
    ['gzip, *', 'gzip', 'gzip'],
    ['*', 'identity', 'identity'],
    ['gzip, *;q=0', 'gzip, *;q=0', 'gzip, *;q=0'],
    // Nothing acceptable left: identity, not a dropped header, which would
    // let the server pick any coding (RFC 9110 section 12.5.3).
    ['zstd', 'identity', 'zstd'],
    ['xz', 'identity', 'identity'],
    ['zstd, identity', 'identity', 'zstd, identity'],
    // The client refused identity too: its header goes as it came.
    ['zstd, identity;q=0', 'zstd, identity;q=0', 'zstd, identity;q=0'],
    ['zstd, *;q=0', 'zstd, *;q=0', 'zstd, *;q=0'],
    ['identity', 'identity', 'identity'],
    // No header: none added.
    [undefined, undefined, undefined],
  ]
  for (const [header, without, withZstd] of cases) {
    assert.equal(narrowAcceptEncoding(header, decodesWithoutZstd), without, `without zstd: ${header}`)
    assert.equal(narrowAcceptEncoding(header, decodesWithZstd), withZstd, `with zstd: ${header}`)
  }
})

test('a recorded exchange forwards a narrowed accept-encoding; a pass-through one forwards the client\'s header byte for byte', async () => {
  /** @type {Record<string, string | undefined>} */
  const seen = {}
  const upstream = http.createServer((req, res) => {
    seen[/** @type {string} */ (req.url)] = req.headers['accept-encoding']
    req.resume()
    if (req.url?.endsWith('/xz')) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'xz' })
      res.end('opaque')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const upstreamAddr = upstream.address()
  assert.ok(upstreamAddr && typeof upstreamAddr === 'object')
  const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`
  /** @type {[string, Record<string, unknown> | undefined][]} */
  const warnings = []
  const proxy = await startProxy({
    listen: '127.0.0.1:0',
    upstreams: [
      { name: 'unrecorded', base_url: upstreamUrl, path_prefix: '/pass', captureMatch: () => false },
      { name: 'recorded', base_url: upstreamUrl, path_prefix: '/' },
    ],
    log: { warn: (message, fields) => { warnings.push([message, fields]) } },
    startExchange: () => /** @type {any} */ ({
      isSse: false,
      response: undefined,
      setResponseStart() {},
      appendResponseChunk() {},
      appendRequestChunk() {},
      consumeStreamChunk() {},
      setError() {},
    }),
    onExchangeFinished: () => {},
  })
  /**
   * node:http adds no accept-encoding of its own, unlike fetch.
   * @param {string} path
   * @param {string} [acceptEncoding]
   * @returns {Promise<{ body: string, encoding: string | undefined }>}
   */
  const get = (path, acceptEncoding) => new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.host, port: proxy.port, path, method: 'GET',
      headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ body, encoding: res.headers['content-encoding'] }))
    })
    req.on('error', reject)
    req.end()
  })
  try {
    const sent = 'gzip, XZ;q=0.5 ,  br'
    assert.equal((await get('/v1/recorded', sent)).body, 'ok')
    assert.equal(seen['/v1/recorded'], 'gzip, br', 'a coding the recorder cannot decode is not advertised')
    await get('/v1/only-xz', 'xz')
    assert.equal(seen['/v1/only-xz'], 'identity', 'nothing decodable left: identity, which the client can read')
    await get('/v1/none')
    assert.equal(seen['/v1/none'], undefined, 'no header in, none added')
    await get('/pass/through', sent)
    assert.equal(seen['/pass/through'], sent, 'pass-through keeps the client\'s header byte for byte')
    assert.deepEqual(warnings, [], 'no undecodable response yet')

    // An upstream that answers in a coding the recorder cannot decode is
    // named in one warning carrying the codec, route and status only.
    assert.deepEqual(await get('/v1/xz', 'gzip'), { body: 'opaque', encoding: 'xz' })
    await get('/pass/xz', 'gzip')
    assert.deepEqual(warnings, [['aigw.response_encoding_undecodable', { upstream: 'recorded', path: '/v1/xz', status: 200, encoding: 'xz' }]])
  } finally {
    await proxy.stop()
    await new Promise((resolve, reject) => {
      upstream.close((err) => (err ? reject(err) : resolve(undefined)))
    })
  }
})
