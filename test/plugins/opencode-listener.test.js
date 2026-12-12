// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'

import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { createStartOpenCodeSource } from '../../hypaware-core/plugins-workspace/opencode/src/listener.js'

function makeStorage() {
  /** @type {Record<string, unknown>[]} */
  const appended = []
  return {
    appended,
    cacheTablePath: (/** @type {string} */ dataset) => `/cache/${dataset}`,
    async discoverCachePartitions() { return [] },
    async *readRows() {},
    async *readSpooledRows() {},
    async appendRows(/** @type {string} */ _path, /** @type {unknown} */ _columns, /** @type {Record<string, unknown>[]} */ rows) {
      appended.push(...rows)
    },
  }
}

/** @param {string} id @param {string | undefined} directory @param {string} [entrypoint] */
function snapshot(id, directory, entrypoint = 'cli') {
  return {
    session: {
      id,
      ...(directory ? { directory } : {}),
      version: '1.18.22',
      time: { created: Date.parse('2026-08-24T10:00:00.000Z') },
    },
    messages: [
      {
        info: { id: `${id}-user`, role: 'user', time: { created: Date.parse('2026-08-24T10:00:01.000Z') } },
        parts: [{ id: `${id}-user-part`, type: 'text', text: 'Use the read tool' }],
      },
      {
        info: {
          id: `${id}-assistant`,
          role: 'assistant',
          parentID: `${id}-user`,
          providerID: 'openai',
          modelID: 'gpt-5.6-luna',
          finish: 'stop',
          time: {
            created: Date.parse('2026-08-24T10:00:02.000Z'),
            completed: Date.parse('2026-08-24T10:00:04.000Z'),
          },
        },
        parts: [
          { id: `${id}-text`, type: 'text', text: 'Reading it.' },
          {
            id: `${id}-tool`,
            type: 'tool',
            callID: `${id}-call`,
            tool: 'read',
            state: {
              status: 'completed',
              input: { path: 'notes.txt' },
              output: 'notes fixture',
              title: 'Read',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ],
    entrypoint,
    entrypoint_source: 'plugin-process',
    trigger: 'message.updated',
  }
}

/**
 * @param {boolean} [damagedExclusions]
 * @param {{ runCommand?: (args: string[], timeoutMs: number) => Promise<string> }} [opts]
 */
async function startListener(damagedExclusions = false, opts = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-opencode-listener-'))
  const policyPath = path.join(root, 'usage-policy', 'local-only.json')
  const storage = makeStorage()
  /** @type {Array<{ event: string, fields: Record<string, unknown> }>} */
  const logs = []
  const sink = (/** @type {string} */ event, /** @type {Record<string, unknown>} */ fields) => logs.push({ event, fields })
  const ignoredSessions = new SessionIgnoreSet(root)
  if (damagedExclusions) {
    ignoredSessions.add('private')
    const marker = path.join(ignoredSessions.directory, (await fs.readdir(ignoredSessions.directory))[0])
    await fs.writeFile(marker, 'broken json')
    assert.throws(() => ignoredSessions.refresh())
  }
  const start = createStartOpenCodeSource({ localOnlyListPath: policyPath, ignoredSessions, runCommand: opts.runCommand })
  const source = await start(/** @type {any} */ ({
    config: { listen_port: 0 },
    storage,
    log: { info: sink, warn: sink, error: sink, debug: sink },
  }))
  const status = await source.status?.()
  const port = /** @type {number} */ (status?.details?.listen_port)
  const endpoint = `http://127.0.0.1:${port}`
  return {
    root,
    policyPath,
    storage,
    logs,
    source,
    endpoint,
    /** @param {unknown} body */
    post(body) {
      return fetch(`${endpoint}/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
    async cleanup() {
      await source.stop()
      await fs.rm(root, { recursive: true, force: true })
    },
  }
}

/**
 * POST with an explicit `Host` header, which `fetch` forbids.
 *
 * @param {string} endpoint
 * @param {{ path: string, host: string, body?: unknown }} options
 * @returns {Promise<{ status: number, body: string }>}
 */
function postWithHost(endpoint, options) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(new URL(endpoint).port),
        path: options.path,
        method: 'POST',
        headers: { host: options.host, 'content-type': 'application/json' },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(options.body ?? {}))
  })
}

test('OpenCode listener writes text and tool rows, converges replays, and publishes source health', async () => {
  const listener = await startListener()
  const cwd = path.join(listener.root, 'work')
  await fs.mkdir(cwd, { recursive: true })
  try {
    const first = await listener.post(snapshot('ses_live', cwd, 'desktop'))
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { status: 'ok', rowsWritten: 3, rowsSkipped: 0 })
    const replay = await listener.post(snapshot('ses_live', cwd, 'desktop'))
    assert.equal(replay.status, 200)
    assert.deepEqual(await replay.json(), { status: 'ok', rowsWritten: 0, rowsSkipped: 0 })

    assert.deepEqual(listener.storage.appended.map((row) => row.part_id), [
      'ses_live-user-part',
      'ses_live-text',
      'ses_live-tool',
    ])
    assert.equal(listener.storage.appended.every((row) => row.entrypoint === 'desktop'), true)
    assert.equal(listener.storage.appended.find((row) => row.part_id === 'ses_live-tool')?.tool_call_id, 'ses_live-call')

    const status = await listener.source.status?.()
    assert.equal(status?.state, 'ready')
    assert.equal(status?.rowsWritten, 3)
    assert.equal(status?.details?.plugin_events, 2)
    assert.equal(status?.details?.snapshots_received, 2)
    assert.equal(status?.details?.reconciliation_cursor, 'ses_live:ses_live-assistant')
    assert.equal(status?.details?.last_event_at === null, false)
    assert.deepEqual(status?.details?.control_routes, ['ignore/session'])
  } finally {
    await listener.cleanup()
  }
})

test('OpenCode 1 and 2 listeners apply privacy gates before writing the session directory', async () => {
  const listener = await startListener()
  const dotIgnored = path.join(listener.root, 'dot-ignored')
  const privateDir = path.join(listener.root, 'machine-private')
  const localOnly = path.join(listener.root, 'local-only')
  await fs.mkdir(dotIgnored, { recursive: true })
  await fs.mkdir(privateDir, { recursive: true })
  await fs.mkdir(localOnly, { recursive: true })
  await fs.writeFile(path.join(dotIgnored, '.hypignore'), 'ignore\n', 'utf8')
  await fs.mkdir(path.dirname(listener.policyPath), { recursive: true })
  await fs.writeFile(listener.policyPath, JSON.stringify({
    version: 2,
    entries: [
      { dir: privateDir, class: 'ignore' },
      { dir: localOnly, class: 'local-only' },
    ],
  }), 'utf8')
  try {
    const ignoredControl = await fetch(`${listener.endpoint}/_hypaware/ignore/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'ses_optout' }),
    })
    assert.equal(ignoredControl.status, 200)

    for (const v2 of [false, true]) {
      const body = (id, cwd, entrypoint = 'cli') => {
        const raw = /** @type {any} */ (snapshot(id, cwd, entrypoint))
        if (v2) {
          raw.session.location = { directory: raw.session.directory }
          delete raw.session.directory
          raw.messages = [{ id: `${id}-user`, type: 'user', text: 'V2 fixture', time: { created: 1000 } }]
        }
        return raw
      }
      assert.equal((await listener.post(body('ses_dot', dotIgnored))).status, 202)
      assert.equal((await listener.post(body('ses_private', privateDir))).status, 202)
      assert.equal((await listener.post(body('ses_optout', localOnly))).status, 202)
      assert.equal((await listener.post(body('ses_missing', undefined))).status, 202)
      assert.equal((await listener.post(body(`ses_local${v2 ? '_v2' : ''}`, localOnly, 'unknown'))).status, 200)
    }

    assert.equal(listener.storage.appended.length, 4)
    assert.equal(listener.storage.appended.every((row) => String(row.session_id).startsWith('ses_local')), true)
    assert.equal(listener.storage.appended.every((row) => row.cwd === localOnly), true)

    const status = await listener.source.status?.()
    assert.equal(status?.details?.policy_drops, 4)
    assert.equal(status?.details?.session_drops, 2)
    assert.equal(status?.details?.missing_cwd, 2)
    assert.equal(status?.details?.unknown_entrypoints, 2)
    assert.equal(status?.details?.ignored_sessions, 1)
    assert.equal(status?.details?.store_activity_gaps, 0)
  } finally {
    await listener.cleanup()
  }
})

// DNS rebinding is what is left once the content-type gate is up: an attacker
// page whose domain re-resolves to 127.0.0.1 is same-origin with this
// listener, so it can post whatever content type it likes. What it cannot
// change is the `Host` it carries, which names the attacker, not loopback.
test('a request carrying a foreign Host reaches neither /snapshot nor the control route', async () => {
  const listener = await startListener()
  const cwd = path.join(listener.root, 'work')
  await fs.mkdir(cwd, { recursive: true })
  try {
    const injected = await postWithHost(listener.endpoint, {
      path: '/snapshot',
      host: 'attacker.example',
      body: snapshot('ses_rebound', cwd),
    })
    assert.equal(injected.status, 421)
    assert.deepEqual(JSON.parse(injected.body), { error: 'misdirected request' })
    assert.equal(listener.storage.appended.length, 0, 'no row was injected')

    const optOut = await postWithHost(listener.endpoint, {
      path: '/_hypaware/ignore/session',
      host: 'attacker.example',
      body: { session_id: 'ses_rebound' },
    })
    assert.equal(optOut.status, 421)

    // Both refusals are counted, but a page can send these as fast as it
    // likes, so only the first is written: a line apiece would answer blocked
    // row injection with unbounded row growth in `logs`.
    const refused = listener.logs.filter((entry) => entry.event === 'listener.host_refused')
    assert.equal(refused.length, 1)
    assert.equal(refused[0]?.fields?.error_kind, 'host_not_loopback')
    assert.equal(refused[0]?.fields?.host, 'attacker.example')
    // The running tally rides along, so the next line past the interval says
    // how much the interval swallowed.
    assert.equal(refused[0]?.fields?.refused_total, 1)

    const status = await listener.source.status?.()
    assert.equal(status?.details?.snapshots_received, 0)
    assert.equal(status?.details?.ignored_sessions, 0, 'the control route mutated nothing')

    // Every loopback spelling, with any port, still records.
    const hosts = ['127.0.0.1', `127.0.0.1:${new URL(listener.endpoint).port}`, 'localhost:9999', '[::1]']
    for (const host of hosts) {
      const allowed = await postWithHost(listener.endpoint, {
        path: '/snapshot',
        host,
        body: snapshot(`ses_${host.replace(/\W/g, '')}`, cwd),
      })
      assert.equal(allowed.status, 200, `Host: ${host} still records`)
    }
    assert.equal(listener.storage.appended.length, hosts.length * 3)
  } finally {
    await listener.cleanup()
  }
})

// The refusal tally is module state keyed by listener name. Unless stopping
// hands it back, a listener the daemon restarts inside the log interval
// inherits the stopped one's `loggedAt` and writes nothing for its own first
// refusals, and every test in this file that refuses shares one tally.
test('a restarted listener logs its first refusal rather than inheriting the stopped one', async () => {
  const first = await startListener()
  try {
    const before = await postWithHost(first.endpoint, {
      path: '/snapshot',
      host: 'attacker.example',
      body: snapshot('ses_before_restart', first.root),
    })
    assert.equal(before.status, 421)
    assert.equal(first.logs.filter((entry) => entry.event === 'listener.host_refused').length, 1)
  } finally {
    await first.cleanup()
  }

  const second = await startListener()
  try {
    const after = await postWithHost(second.endpoint, {
      path: '/snapshot',
      host: 'attacker.example',
      body: snapshot('ses_after_restart', second.root),
    })
    assert.equal(after.status, 421)
    const refused = second.logs.filter((entry) => entry.event === 'listener.host_refused')
    assert.equal(refused.length, 1, 'the restarted listener wrote its own first refusal')
    // And counts its own run, so the line is not read as a burst of two.
    assert.equal(refused[0]?.fields?.refused_total, 1)
  } finally {
    await second.cleanup()
  }
})

// Every listener this plugin starts carries the same name, so name-keyed
// refusal state would let one live listener's stop wipe another's tally and
// rate-limit clock. The state is per server instead, and this is what says so.
test('two live listeners sharing a name keep their own refusal state', async () => {
  const a = await startListener()
  const b = await startListener()
  let aStopped = false
  /** @param {{ endpoint: string, root: string, logs: Array<{ event: string }> }} listener @param {string} id */
  const refusedBy = async (listener, id) => {
    const res = await postWithHost(listener.endpoint, {
      path: '/snapshot',
      host: 'attacker.example',
      body: snapshot(id, listener.root),
    })
    assert.equal(res.status, 421)
    return listener.logs.filter((entry) => entry.event === 'listener.host_refused')
  }
  try {
    assert.equal((await refusedBy(a, 'ses_a_first')).length, 1)
    // Not swallowed by the other listener's clock, which is what one shared
    // tally would do inside the one-minute interval.
    assert.equal((await refusedBy(b, 'ses_b_first')).length, 1, 'b wrote its own first refusal')

    await a.cleanup()
    aStopped = true

    // And that stop took only a's entry: this refusal is still inside b's
    // interval, so it is counted and not written a second time.
    assert.equal(
      (await refusedBy(b, 'ses_b_after_a_stopped')).length,
      1,
      "the other listener's stop did not reset b's rate limit"
    )
  } finally {
    if (!aStopped) await a.cleanup()
    await b.cleanup()
  }
})

// The handler here is synchronous, so a throw out of it is an
// `uncaughtException`, and this repo installs no handler for one.
test('a request target new URL rejects is answered 400 rather than ending the daemon', async () => {
  const listener = await startListener()
  const port = Number(new URL(listener.endpoint).port)
  try {
    const line = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1')
      let received = ''
      socket.on('connect', () => socket.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'))
      socket.on('data', (chunk) => {
        received += chunk.toString('utf8')
        if (received.includes('\r\n')) {
          socket.destroy()
          resolve(received.split('\r\n')[0])
        }
      })
      socket.on('error', reject)
      socket.on('close', () =>
        reject(new Error(`socket closed with no status line, got ${JSON.stringify(received)}`))
      )
    })
    assert.equal(line, 'HTTP/1.1 400 Bad Request')
    // Still serving.
    const banner = await fetch(`${listener.endpoint}/`)
    assert.equal(banner.status, 200)
  } finally {
    await listener.cleanup()
  }
})

test('OpenCode listener reports malformed snapshot errors without exposing request content', async () => {
  const listener = await startListener()
  try {
    const response = await fetch(`${listener.endpoint}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'snapshot receive failed' })
    const status = await listener.source.status?.()
    assert.match(String(status?.lastError), /JSON/)
    const failure = listener.logs.find((entry) => entry.event === 'opencode.snapshot.failed')
    assert.equal(failure?.fields?.error_kind, 'snapshot_receive_failed')
    assert.equal(JSON.stringify(failure).includes('{not-json'), false)
  } finally {
    await listener.cleanup()
  }
})

test('a turn observed mid-stream lands once, complete, when the assistant message settles', async () => {
  const listener = await startListener()
  const cwd = path.join(listener.root, 'streaming')
  await fs.mkdir(cwd, { recursive: true })
  const id = 'ses_stream'
  /** @param {boolean} settled */
  const turn = (settled) => ({
    session: { id, directory: cwd, version: '1.18.22', time: { created: 1 } },
    messages: [
      {
        info: { id: `${id}-user`, role: 'user', time: { created: 2 } },
        parts: [{ id: `${id}-user-part`, type: 'text', text: 'Read notes.txt' }],
      },
      {
        info: {
          id: `${id}-assistant`,
          role: 'assistant',
          parentID: `${id}-user`,
          providerID: 'openai',
          modelID: 'gpt-5.6-luna',
          time: settled ? { created: 3, completed: 9 } : { created: 3 },
          ...(settled ? { finish: 'stop' } : {}),
        },
        parts: [
          {
            id: `${id}-text`,
            type: 'text',
            text: settled ? 'I read it: the notes say hello.' : 'I read',
          },
          {
            id: `${id}-tool`,
            type: 'tool',
            callID: `${id}-call`,
            tool: 'read',
            state: settled
              ? { status: 'completed', input: { path: 'notes.txt' }, output: 'hello' }
              : { status: 'running', input: { path: 'notes.txt' } },
          },
        ],
      },
    ],
    entrypoint: 'cli',
    entrypoint_source: 'plugin-process',
  })

  try {
    // Mid-stream: only the user message is settled, so only it is persisted.
    // Writing the assistant message here would freeze its streaming prefix -
    // the shared writer dedupes at message grain, so nothing could replace it.
    const midTurn = await listener.post(turn(false))
    assert.equal(midTurn.status, 200)
    assert.deepEqual(await midTurn.json(), { status: 'ok', rowsWritten: 1, rowsSkipped: 0 })

    const settled = await listener.post(turn(true))
    assert.equal(settled.status, 200)
    assert.deepEqual(await settled.json(), { status: 'ok', rowsWritten: 2, rowsSkipped: 0 })

    const replay = await listener.post(turn(true))
    assert.deepEqual(await replay.json(), { status: 'ok', rowsWritten: 0, rowsSkipped: 0 })

    const rows = listener.storage.appended
    assert.equal(rows.length, 3)
    const text = rows.find((row) => row.part_id === `${id}-text`)
    assert.equal(text?.content_text, 'I read it: the notes say hello.')
    const tool = rows.find((row) => row.part_id === `${id}-tool`)
    assert.equal(tool?.tool_name, 'read')
    assert.equal(tool?.tool_call_id, `${id}-call`)
  } finally {
    await listener.cleanup()
  }
})

// `server.close()` alone waits for every outstanding socket, so a client that
// is connected but between requests keeps the listener open. The OpenCode
// plugin posts with fetch, whose agent holds the connection across turns, so a
// running OpenCode would block `hyp daemon stop` on this. Every peer listener
// (otel, claude telemetry) closes idle and then all connections for the same
// reason.
test('OpenCode listener stop() does not wait on a connected client socket', async () => {
  const listener = await startListener()
  const cwd = path.join(listener.root, 'work')
  await fs.mkdir(cwd, { recursive: true })
  /** @type {import('node:net').Socket | undefined} */
  let held
  try {
    const posted = await listener.post(snapshot('ses_keepalive', cwd))
    assert.equal(posted.status, 200)
    await posted.json()

    const port = Number(new URL(listener.endpoint).port)
    held = net.connect(port, '127.0.0.1')
    await new Promise((resolve, reject) => {
      held?.once('connect', resolve)
      held?.once('error', reject)
    })

    const started = Date.now()
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 2000) })
    const result = await Promise.race([listener.source.stop().then(() => 'stopped'), timedOut])
    clearTimeout(timer)
    assert.equal(result, 'stopped', `stop() did not return within 2s (waited ${Date.now() - started}ms)`)

    await assert.rejects(listener.post(snapshot('ses_after_stop', cwd)))
  } finally {
    held?.destroy()
    await fs.rm(listener.root, { recursive: true, force: true })
  }
})

// A browser page cannot preflight its way onto this listener, but it can fire a
// preflight-free "simple request" at it: `text/plain`,
// `application/x-www-form-urlencoded` and `multipart/form-data` all go out
// without asking. `/snapshot` used to parse whatever arrived, so any page the
// user had open could inject fabricated rows into `ai_gateway_messages`. The
// shared OTLP listener already closes this by requiring `application/json`
// (`src/core/otlp/server.js`), which is a content-type no browser can send
// cross-origin without a preflight this server never answers.
test('OpenCode listener rejects a snapshot whose content-type a browser could send cross-origin', async () => {
  const listener = await startListener()
  const cwd = path.join(listener.root, 'work')
  await fs.mkdir(cwd, { recursive: true })
  try {
    const simpleRequestTypes = [
      'text/plain;charset=UTF-8',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      '',
    ]
    for (const contentType of simpleRequestTypes) {
      // A string body makes fetch stamp on 'text/plain;charset=UTF-8' of its
      // own accord, which would silently turn the header-absent case into a
      // repeat of the first one. A BufferSource body carries no implied type,
      // so this is the only shape that reaches the `|| ''` branch.
      const res = await fetch(`${listener.endpoint}/snapshot`, {
        method: 'POST',
        ...(contentType ? { headers: { 'content-type': contentType } } : {}),
        body: new TextEncoder().encode(JSON.stringify(snapshot('ses_simple_request', cwd))),
      })
      assert.equal(res.status, 415, `content-type '${contentType || 'none'}' was accepted`)
      assert.match(
        String(/** @type {any} */ (await res.json()).error),
        contentType ? /unsupported content-type/ : /got 'none'/,
        `content-type '${contentType || 'none'}' was misreported`
      )
    }
    assert.deepEqual(listener.storage.appended, [], 'a rejected snapshot must write no rows')

    // Every rejection is countable: a header regression in the managed asset
    // must not read as "OpenCode is not running".
    const rejected = await listener.source.status?.()
    assert.equal(rejected?.details?.unsupported_content_types, simpleRequestTypes.length)

    // The log line is throttled, though. This route is unauthenticated and
    // reachable by the same browser page the gate refuses, so one line per
    // rejection would swap blocked row injection for unbounded growth in
    // `logs`. The first rejection names itself in the log; the rest of a burst
    // is left to the counter above, and to the running total the next line
    // past the interval carries.
    const warned = listener.logs.filter((entry) => entry.event === 'opencode.snapshot.unsupported_content_type')
    assert.equal(warned.length, 1, 'a rejection burst must not write a log line per request')
    assert.equal(warned[0].fields.content_type, 'text/plain')
    assert.equal(warned[0].fields.rejected_total, 1)

    // The real plugin asset sends `application/json`, with or without a charset
    // parameter, and must keep working.
    const ok = await fetch(`${listener.endpoint}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(snapshot('ses_json_ok', cwd)),
    })
    assert.equal(ok.status, 200)
    await ok.json()
    assert.ok(listener.storage.appended.length > 0, 'an application/json snapshot still records')
  } finally {
    await listener.cleanup()
  }
})

// A rejected body is drained so that an ordinary caller still uploading can
// read the answer, and draining it without a bound hands the length of that
// read to the sender. So the drain is capped, and a body past the cap has its
// connection reset. Depending on socket scheduling, that adversarial sender
// may lose the response, which is the documented price of the bound.
test('a rejected snapshot body is drained only up to a cap, while a small one still reads the whole 415', async () => {
  // The cap is only visible as bytes the server read off the socket: a sender
  // cannot tell a paused read from a socket buffer that swallowed its write.
  // The listener does not hand its server back, so capture the connections.
  /** @type {net.Socket[]} */
  const serverSockets = []
  const createServer = http.createServer
  http.createServer = (/** @type {any[]} */ ...args) => {
    const server = createServer(...args)
    server.on('connection', (socket) => serverSockets.push(socket))
    return server
  }
  const listener = await startListener().finally(() => {
    http.createServer = createServer
  })
  try {
    // Far larger than the cap, and larger than any socket buffer either side
    // could swallow whole, so a server that stops reading stalls the write.
    const body = Buffer.alloc(32 * 1024 * 1024, 'x')
    let received = ''
    let sent = 0
    await new Promise((resolve, reject) => {
      const socket = net.connect(Number(new URL(listener.endpoint).port), '127.0.0.1')
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`the listener read ${sent} bytes and left the connection open`))
      }, 3000)
      function pump() {
        while (sent < body.length && !socket.destroyed) {
          const end = Math.min(sent + 64 * 1024, body.length)
          const chunk = body.subarray(sent, end)
          sent = end
          if (!socket.write(chunk)) {
            socket.once('drain', pump)
            return
          }
        }
      }
      socket.on('connect', () => {
        socket.write(
          'POST /snapshot HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
            `content-type: text/plain\r\ncontent-length: ${body.length}\r\n\r\n`
        )
        pump()
      })
      socket.on('data', (chunk) => { received += chunk.toString('utf8') })
      // The close is the point of the test, so a reset counts as one rather
      // than as a failure.
      socket.on('error', () => {})
      socket.on('close', () => {
        clearTimeout(timer)
        resolve(undefined)
      })
    })
    assert.ok(sent < body.length, `the listener read all ${body.length} bytes of a rejected body`)
    if (received) {
      assert.match(received, /^HTTP\/1\.1 415 /, `the oversized sender got ${JSON.stringify(received.slice(0, 80))}`)
      // The reset must not be answered as a reusable connection, or a pooling
      // client meets it on a request it already considers finished.
      assert.match(received, /\r\nconnection: close\r\n/i, `the oversized sender got ${JSON.stringify(received.slice(0, 200))}`)
    }

    // The cap must not cost the callers the 415 is written for: the answer
    // flushes before the connection is closed, so a body under the cap still
    // reads back the whole JSON naming the offending header.
    const small = await fetch(`${listener.endpoint}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: new TextEncoder().encode(JSON.stringify({ session: { id: 'ses_small' } })),
    })
    assert.equal(small.status, 415)
    assert.match(String(/** @type {any} */ (await small.json()).error), /unsupported content-type/)

    // What the cap itself is worth: a body the sender delivers in one write,
    // small enough that both socket buffers take it whole, so nothing but the
    // cap can stop the listener reading all of it. The read settles at the cap
    // plus the socket read already in the parser when the pause lands.
    const overCap = Buffer.alloc(256 * 1024, 'x')
    serverSockets.length = 0
    const capped = await fetch(`${listener.endpoint}/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: overCap,
    }).catch((err) => {
      // Winsock discards the queued 415 when the reset lands, so on win32
      // this sender can meet ECONNRESET instead of the answer; the cap is
      // measured on the listener's own socket below either way.
      if (process.platform === 'win32') return undefined
      throw err
    })
    if (capped) {
      assert.equal(capped.status, 415)
      await capped.text()
    }
    const [served] = serverSockets
    assert.ok(served, 'the rejected upload opened no server connection to measure')
    if (!served.destroyed) await new Promise((resolve) => served.on('close', resolve))
    // On win32 the reset waits out a grace behind the flushed answer (see
    // `winsockSoftClose` in `src/core/util/reject_body.js`), so the read
    // settles at the backpressure figure, one 64 KiB socket read higher. The
    // bound there still fails an unbounded read of this 262144-byte body.
    assert.ok(
      served.bytesRead < (process.platform === 'win32' ? 4 : 3) * 64 * 1024,
      `the listener read ${served.bytesRead} of the ${overCap.length} bytes it refused`
    )
  } finally {
    await listener.cleanup()
  }
})


/**
 * Send raw bytes to the listener and collect what comes back until the
 * connection closes or `ms` passes, keeping the body flowing from `pump`.
 *
 * @param {string} endpoint
 * @param {string} head
 * @param {{ chunk?: Buffer, ms?: number }} [opts]
 */
function rawExchange(endpoint, head, opts = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(Number(new URL(endpoint).port), '127.0.0.1')
    let received = ''
    let closed = false
    const timer = setTimeout(() => { socket.destroy(); finish() }, opts.ms ?? 1000)
    function finish() {
      clearTimeout(timer)
      resolve({ received, closed })
    }
    function pump() {
      const chunk = opts.chunk
      if (!chunk) return
      const frame = `${chunk.length.toString(16)}\r\n`
      while (!socket.destroyed) {
        if (!socket.write(frame) || !socket.write(chunk) || !socket.write('\r\n')) {
          socket.once('drain', pump)
          return
        }
      }
    }
    socket.on('connect', () => {
      socket.write(head)
      pump()
    })
    socket.on('data', (data) => { received += data.toString('utf8') })
    socket.on('error', () => {})
    socket.on('close', () => {
      closed = true
      finish()
    })
  })
}

// GET / reads no body, but answering without touching the request leaves
// Node's `_dump()` fallback reading whatever the sender attaches to EOF
// (issue #1344). The route discards a body under the shared drain cap and
// refuses one declared past it.
test('the readiness route bounds the body it discards and keeps a bodiless probe reusable', async () => {
  /** @type {net.Socket[]} */
  const serverSockets = []
  const createServer = http.createServer
  http.createServer = (/** @type {any[]} */ ...args) => {
    const server = createServer(...args)
    server.on('connection', (socket) => serverSockets.push(socket))
    return server
  }
  const listener = await startListener().finally(() => {
    http.createServer = createServer
  })
  try {
    // A bodiless probe is unchanged: 200, the same shape, and a connection
    // left open for the next request.
    const probe = /** @type {{ received: string, closed: boolean }} */ (
      await rawExchange(listener.endpoint, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n', { ms: 300 })
    )
    assert.match(probe.received, /^HTTP\/1\.1 200 /)
    assert.doesNotMatch(probe.received, /\r\nconnection: close\r\n/i)
    assert.match(probe.received, /"status":"ready"/)
    assert.equal(probe.closed, false, 'a bodiless readiness probe closed its connection')

    // An endless chunked body is cut at the cap rather than read to EOF.
    serverSockets.length = 0
    const endless = /** @type {{ received: string, closed: boolean }} */ (
      await rawExchange(
        listener.endpoint,
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\ntransfer-encoding: chunked\r\n\r\n',
        { chunk: Buffer.alloc(16 * 1024, 'x'), ms: 3000 }
      )
    )
    assert.equal(endless.closed, true, 'the listener kept reading an endless readiness body')
    const [served] = serverSockets
    assert.ok(served, 'the chunked probe opened no server connection to measure')
    assert.ok(served.bytesRead < 3 * 64 * 1024, `the listener read ${served.bytesRead} bytes of a readiness body`)
    if (endless.received) {
      assert.match(endless.received, /^HTTP\/1\.1 200 /)
      assert.match(endless.received, /\r\nconnection: close\r\n/i)
    }

    // A body declared past the cap is refused with a 413 the caller can read
    // (on a raw socket, since fetch will not send a GET body).
    const oversized = /** @type {{ received: string, closed: boolean }} */ (
      await rawExchange(
        listener.endpoint,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-length: ${1024 * 1024}\r\n\r\n`,
        { ms: 1000 }
      )
    )
    assert.match(oversized.received, /^HTTP\/1\.1 413 /)
    assert.match(oversized.received, /\r\nconnection: close\r\n/i)
    assert.match(oversized.received, /request body too large/)
  } finally {
    await listener.cleanup()
  }
})

test('invalid exclusions disable OpenCode capture while its listener remains available', async () => {
  const env = await startListener(true)
  try {
    for (const id of ['private', 'other', undefined]) {
      const body = /** @type {any} */ (snapshot('private', env.root))
      body.session.id = id
      const res = await env.post(body)
      assert.equal(res.status, 202)
      assert.equal(/** @type {any} */ (await res.json()).status, 'skipped')
    }
    assert.deepEqual(env.storage.appended, [])
    assert.match((await env.source.status?.())?.lastError ?? '', /capture is disabled/)
  } finally { await env.cleanup() }
})

// OpenCode 2.3.1 swaps a background compaction in right after an assistant
// message settles, and `session.context` starts at the newest completed
// compaction, so a live snapshot can miss that message entirely (#3195). A
// snapshot that shows a new completed compaction makes the listener export the
// session once and write it through the same writer, so part-id dedupe drops
// everything live capture already stored.

/** @param {string} id @param {number} n */
const v2User = (id, n) => ({ id: `${id}-u${n}`, type: 'user', text: `prompt ${n}`, time: { created: 1000 + n * 10 } })
/** @param {string} id @param {number} n */
const v2Assistant = (id, n) => ({
  id: `${id}-a${n}`,
  type: 'assistant',
  model: { id: 'model', providerID: 'openai' },
  finish: 'stop',
  time: { created: 1001 + n * 10, completed: 1002 + n * 10 },
  content: [{ type: 'text', text: `answer ${n}` }],
})
/** @param {string} id @param {number} n @param {string} [status] */
const v2Compaction = (id, n, status = 'completed') => ({
  id: `${id}-c${n}`,
  type: 'compaction',
  status,
  reason: 'auto',
  summary: `summary ${n}`,
  time: { created: 1005 + n * 10 },
})
/** @param {string} id @param {string | undefined} cwd */
const v2Session = (id, cwd) => ({ id, ...(cwd ? { location: { directory: cwd } } : {}), version: '2.3.1', time: { created: 1000 } })
/** @param {string} id @param {string} cwd @param {unknown[]} messages */
const v2Snapshot = (id, cwd, messages) => ({
  session: v2Session(id, cwd),
  messages,
  entrypoint: 'cli',
  entrypoint_source: 'plugin-process',
  trigger: 'message.updated',
})

/** @param {() => boolean} predicate */
async function until(predicate) {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * A fake `opencode` command runner. Every export of a session answers from
 * `exports`, and `hold()` parks the next export until `release()`, so a test
 * can keep one export in flight while it queues more.
 *
 * @param {Record<string, unknown>} exports
 */
function fakeOpenCode(exports) {
  /** @type {string[][]} */
  const calls = []
  /** @type {(() => void) | undefined} */
  let release
  /** @type {Promise<void> | undefined} */
  let held
  return {
    calls,
    hold() { held = new Promise((resolve) => { release = () => resolve(undefined) }) },
    release() { release?.(); held = undefined },
    /** @param {string[]} args */
    async runCommand(args) {
      calls.push(args)
      assert.equal(args[0], 'export', 'only an exact-session export is run')
      if (held) await held
      const out = exports[args[1]]
      if (out === undefined) throw new Error(`no export fixture for ${args[1]}`)
      return JSON.stringify(out)
    },
  }
}

/** @param {Array<{ event: string, fields: Record<string, unknown> }>} logs */
const reconcileLogs = (logs) => logs.filter((entry) => entry.event === 'opencode.compaction.reconcile')

test('a new completed compaction triggers one exact-session export that recovers the missed reply with no duplicates', async () => {
  const id = 'ses_compact'
  /** @type {Record<string, unknown>} */
  const exports = {}
  const opencode = fakeOpenCode(exports)
  const listener = await startListener(false, { runCommand: opencode.runCommand })
  const cwd = path.join(listener.root, 'compacting')
  await fs.mkdir(cwd, { recursive: true })
  try {
    // Live capture saw turn 1 and turn 2's prompt, but never saw a2: it
    // settled and was compacted away before the next snapshot.
    assert.equal((await listener.post(v2Snapshot(id, cwd, [v2User(id, 1), v2Assistant(id, 1), v2User(id, 2)]))).status, 200)
    assert.equal(listener.storage.appended.length, 3)

    // No compaction yet: nothing is exported. A running compaction is not one.
    assert.equal((await listener.post(v2Snapshot(id, cwd, [v2User(id, 1), v2Assistant(id, 1), v2User(id, 2), v2Compaction(id, 1, 'running')]))).status, 200)
    assert.deepEqual(opencode.calls, [])

    exports[id] = { info: v2Session(id, cwd), messages: [v2User(id, 1), v2Assistant(id, 1), v2User(id, 2), v2Assistant(id, 2), v2Compaction(id, 1)] }
    const compacted = await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1)]))
    assert.equal(compacted.status, 200)
    await until(() => reconcileLogs(listener.logs).length === 1)
    assert.deepEqual(opencode.calls, [['export', id]])

    // Exactly the missed reply landed; nothing live capture stored is repeated.
    const ids = listener.storage.appended.map((row) => row.message_id)
    assert.equal(ids.filter((message) => message === `${id}-a2`).length, 1)
    const partIds = listener.storage.appended.map((row) => row.part_id)
    assert.equal(new Set(partIds).size, partIds.length)
    const [line] = reconcileLogs(listener.logs)
    assert.equal(line.fields.status, 'ok')
    assert.equal(line.fields.rows_written, 1)
    assert.equal(line.fields.session_id, id)
    // The recovered row keeps the live lane's entrypoint.
    assert.equal(listener.storage.appended.find((row) => row.message_id === `${id}-a2`)?.entrypoint, 'cli')

    // The same compaction again exports nothing; a newer one exports once more.
    await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1), v2User(id, 3)]))
    await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1), v2User(id, 3), v2Assistant(id, 3), v2Compaction(id, 2)]))
    await until(() => reconcileLogs(listener.logs).length === 2)
    assert.equal(opencode.calls.length, 2)
    // The second export overlaps live capture entirely: zero rows.
    assert.equal(reconcileLogs(listener.logs)[1].fields.rows_written, 0)

    // An older compaction ahead of the newest one (OpenCode's fallback replay
    // window) still keys on the newest.
    await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1), v2User(id, 3), v2Assistant(id, 3), v2Compaction(id, 2)]))
    assert.equal(opencode.calls.length, 2)

    const status = await listener.source.status?.()
    assert.equal(status?.details?.compaction_exports, 2)
    assert.equal(status?.details?.compaction_export_pending, 0)

    // The telemetry carries ids and counts only: no content, paths or prompts.
    for (const entry of reconcileLogs(listener.logs)) {
      const text = JSON.stringify(entry.fields)
      assert.doesNotMatch(text, /answer|prompt|summary/)
      assert.equal(text.includes(cwd), false)
    }
  } finally {
    await listener.cleanup()
  }
})

test('the reconcile path applies the session-ignore, .hypignore, missing-cwd and local-only gates', async () => {
  /** @type {Record<string, unknown>} */
  const exports = {}
  const opencode = fakeOpenCode(exports)
  const listener = await startListener(false, { runCommand: opencode.runCommand })
  const open = path.join(listener.root, 'open')
  const later = path.join(listener.root, 'later-ignored')
  const localOnly = path.join(listener.root, 'local-only')
  for (const dir of [open, later, localOnly]) await fs.mkdir(dir, { recursive: true })
  await fs.mkdir(path.dirname(listener.policyPath), { recursive: true })
  await fs.writeFile(listener.policyPath, JSON.stringify({ version: 2, entries: [{ dir: localOnly, class: 'local-only' }] }), 'utf8')
  // The export's own session directory is what the gate reads, as on the
  // backfill path: here it carries a .hypignore the live snapshot's did not.
  await fs.writeFile(path.join(later, '.hypignore'), 'ignore\n', 'utf8')
  /** @param {string} id @param {string | undefined} cwd */
  const full = (id, cwd) => ({ info: v2Session(id, cwd), messages: [v2User(id, 1), v2Assistant(id, 1), v2Compaction(id, 1)] })
  exports.ses_blocker = full('ses_blocker', open)
  exports.ses_optout = full('ses_optout', open)
  exports.ses_dot = full('ses_dot', later)
  exports.ses_nocwd = full('ses_nocwd', undefined)
  exports.ses_local = full('ses_local', localOnly)
  try {
    // Hold the first export so the rest queue behind it, then opt one session
    // out while they wait: the gates are read again at export time.
    opencode.hold()
    await listener.post(v2Snapshot('ses_blocker', open, [v2Compaction('ses_blocker', 1)]))
    await until(() => opencode.calls.length === 1)
    for (const [id, cwd] of [['ses_optout', open], ['ses_dot', open], ['ses_nocwd', open], ['ses_local', localOnly]]) {
      assert.equal((await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1)]))).status, 200)
    }
    const ignored = await fetch(`${listener.endpoint}/_hypaware/ignore/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'ses_optout' }),
    })
    assert.equal(ignored.status, 200)
    const before = listener.storage.appended.length
    opencode.release()
    await until(() => reconcileLogs(listener.logs).length === 5)

    // An ignored session is not even exported.
    assert.equal(opencode.calls.some(([, id]) => id === 'ses_optout'), false)
    const bySession = Object.fromEntries(reconcileLogs(listener.logs).map((entry) => [entry.fields.session_id, entry.fields]))
    assert.equal(bySession.ses_optout.status, 'skipped')
    assert.equal(bySession.ses_optout.reason, 'session_ignored')
    assert.equal(bySession.ses_dot.status, 'skipped')
    assert.equal(bySession.ses_dot.reason, 'usage_policy')
    assert.equal(bySession.ses_nocwd.status, 'skipped')
    assert.equal(bySession.ses_nocwd.reason, 'missing_cwd')
    assert.equal(bySession.ses_local.status, 'ok')

    const recovered = listener.storage.appended.slice(before)
    assert.equal(recovered.some((row) => ['ses_optout', 'ses_dot', 'ses_nocwd'].includes(String(row.session_id))), false)
    // local-only is written with its cwd, exactly as the live lane writes it,
    // so the export seam withholds it the same way.
    const local = recovered.filter((row) => row.session_id === 'ses_local')
    assert.equal(local.length > 0, true)
    assert.equal(local.every((row) => row.cwd === localOnly), true)
  } finally {
    opencode.release()
    await listener.cleanup()
  }
})

test('an opt-out during the export, or an export of another session, writes nothing', async () => {
  /** @type {Record<string, unknown>} */
  const exports = {}
  const opencode = fakeOpenCode(exports)
  const listener = await startListener(false, { runCommand: opencode.runCommand })
  const open = path.join(listener.root, 'open')
  await fs.mkdir(open, { recursive: true })
  /** @param {string} id */
  const full = (id) => ({ info: v2Session(id, open), messages: [v2User(id, 1), v2Assistant(id, 1), v2Compaction(id, 1)] })
  exports.ses_during = full('ses_during')
  // The CLI answers the request for ses_asked with a different session.
  exports.ses_asked = full('ses_other')
  try {
    // The export is already running when the session is ignored: ignore does
    // not purge, so the rows must not be written after the opt-out.
    opencode.hold()
    await listener.post(v2Snapshot('ses_during', open, [v2Compaction('ses_during', 1)]))
    await until(() => opencode.calls.length === 1)
    const before = listener.storage.appended.length
    const ignored = await fetch(`${listener.endpoint}/_hypaware/ignore/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'ses_during' }),
    })
    assert.equal(ignored.status, 200)
    opencode.release()
    await until(() => reconcileLogs(listener.logs).length === 1)
    const [during] = reconcileLogs(listener.logs)
    assert.equal(during.fields.status, 'skipped')
    assert.equal(during.fields.reason, 'session_ignored')
    assert.equal(listener.storage.appended.length, before)

    await listener.post(v2Snapshot('ses_asked', open, [v2Compaction('ses_asked', 1)]))
    await until(() => reconcileLogs(listener.logs).length === 2)
    const mismatch = reconcileLogs(listener.logs)[1]
    assert.equal(mismatch.fields.session_id, 'ses_asked')
    assert.equal(mismatch.fields.status, 'failed')
    assert.equal(mismatch.fields.error_kind, 'export_session_mismatch')
    assert.equal(listener.storage.appended.some((row) => row.session_id === 'ses_other'), false)
    const status = await listener.source.status?.()
    assert.equal(status?.details?.compaction_export_failures, 1)
    assert.equal(status?.details?.compaction_exports, 0)
  } finally {
    opencode.release()
    await listener.cleanup()
  }
})

test('a missing opencode binary is reported once and disables compaction recovery', async () => {
  let calls = 0
  const listener = await startListener(false, {
    async runCommand() {
      calls += 1
      throw Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' })
    },
  })
  const cwd = path.join(listener.root, 'desktop-only')
  await fs.mkdir(cwd, { recursive: true })
  try {
    await listener.post(v2Snapshot('ses_a', cwd, [v2Compaction('ses_a', 1)]))
    await until(() => reconcileLogs(listener.logs).length === 1)
    await listener.post(v2Snapshot('ses_a', cwd, [v2Compaction('ses_a', 1), v2Compaction('ses_a', 2)]))
    await listener.post(v2Snapshot('ses_b', cwd, [v2Compaction('ses_b', 1)]))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(calls, 1)
    const lines = reconcileLogs(listener.logs)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].fields.error_kind, 'opencode_cli_absent')
    assert.equal(lines[0].fields.status, 'disabled')
    const status = await listener.source.status?.()
    assert.equal(status?.details?.compaction_export_unavailable, true)
    // Live capture is unaffected, so the source does not report an error.
    assert.equal(status?.lastError, undefined)
  } finally {
    await listener.cleanup()
  }
})

test('compaction recovery stays bounded: one export in flight, capped pending set and seen map', async () => {
  /** @type {Record<string, unknown>} */
  const exports = {}
  const opencode = fakeOpenCode(exports)
  const listener = await startListener(false, { runCommand: opencode.runCommand })
  const cwd = path.join(listener.root, 'many')
  await fs.mkdir(cwd, { recursive: true })
  const ids = Array.from({ length: 300 }, (_, n) => `ses_${String(n).padStart(3, '0')}`)
  for (const id of ids) exports[id] = { info: v2Session(id, cwd), messages: [v2Compaction(id, 1)] }
  try {
    opencode.hold()
    for (const id of ids) await listener.post(v2Snapshot(id, cwd, [v2Compaction(id, 1)]))
    assert.equal(opencode.calls.length, 1, 'one export in flight')
    const status = await listener.source.status?.()
    assert.equal(status?.details?.compaction_export_pending, 128)
    opencode.release()
    await until(() => reconcileLogs(listener.logs).length === 129)
    // Only the first export plus the capped pending set ever ran.
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(opencode.calls.length, 129)
    assert.equal((await listener.source.status?.())?.details?.compaction_export_pending, 0)
    // The oldest sessions were evicted from the seen map, so a repeat
    // snapshot of one queues one more export; a recent one does not.
    const runs = opencode.calls.length
    await listener.post(v2Snapshot(ids.at(-1) ?? '', cwd, [v2Compaction(ids.at(-1) ?? '', 1)]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(opencode.calls.length, runs)
    await listener.post(v2Snapshot(ids[5], cwd, [v2Compaction(ids[5], 1)]))
    await until(() => opencode.calls.length === runs + 1)
  } finally {
    opencode.release()
    await listener.cleanup()
  }
})
