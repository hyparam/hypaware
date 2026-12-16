// HYPWARE_OPENCODE_PLUGIN v1

// The Agent SDK preserves an explicit entrypoint on its very first transcript
// line. Set it in OpenCode's process before a provider can launch Claude; a
// saved UUID mapping arrives only after the first request has settled.
// @ref LLP 0589#launch-provenance [implements]: provenance precedes persisted content, including text-only requests
process.env.CLAUDE_CODE_ENTRYPOINT = 'opencode'

const HYPWARE_ENDPOINT = '__HYPWARE_OPENCODE_ENDPOINT__'
const SNAPSHOT_INTERVAL_MS = 1000
const SNAPSHOT_TIMEOUT_MS = 5000
const MAX_PENDING_SESSIONS = 128

// The generated SDK client answers `{ data, request, response }` on success and
// `{ error, request, response }` on failure. Returning the failure envelope
// would ship a snapshot whose `session` is an error object, which the HypAware
// listener can only report as a missing cwd.
function value(result) {
  if (!result || typeof result !== 'object') return result
  if ('error' in result && result.error !== undefined) return undefined
  return 'data' in result ? result.data : result
}

function sessionID(event) {
  const props = event && typeof event === 'object' ? event.properties ?? event.data : undefined
  if (!props || typeof props !== 'object') return undefined
  for (const candidate of [
    props.sessionID,
    props.session_id,
    props.sessionId,
    props.info && props.info.sessionID,
    props.info && props.info.id,
    // `message.part.updated` carries the part alone, with no `info` and no
    // top-level session id. Without this the highest-frequency wake-up in the
    // stream resolves to nothing and is dropped.
    props.part && props.part.sessionID,
  ]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/** @param {{ client: any, directory?: string, worktree?: string, project?: { id: string }, entrypoint?: string }} input */
const HypAware = async ({ client, directory, worktree, project, entrypoint = process.env.OPENCODE_CLIENT || 'cli' }) => {
  // OpenCode itself defaults this flag to `cli`; Desktop sets `desktop`
  // before launching its shared sidecar.
  const pending = new Map()
  let timer
  let running = false
  let lastStarted = -Infinity
  let disposed = false
  const lifetime = new AbortController()

  async function reconcile(id, eventType) {
    const request = new AbortController()
    try {
      const signal = AbortSignal.any([request.signal, lifetime.signal, AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)])
      // The generated SDK client takes route parameters under `path`. A bare
      // `sessionID` leaves `/session/{id}` unsubstituted, so both reads fail
      // against the OpenCode server and every snapshot is an error envelope.
      const [sessionResult, messagesResult] = await Promise.all([
        client.session.get({ path: { id }, signal }),
        client.session.messages({ path: { id }, signal }),
      ])
      const session = value(sessionResult)
      const messages = value(messagesResult)
      // A failed SDK read is not a snapshot. Drop it here so the listener's
      // missing-cwd counter keeps meaning "OpenCode reported no directory".
      if (!session || !messages) return
      await fetch(`${HYPWARE_ENDPOINT}/snapshot`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session,
          messages,
          entrypoint,
          entrypoint_source: 'plugin-process',
          directory,
          worktree,
          project_id: project && project.id,
          trigger: eventType,
        }),
      }).then(response => response.body?.cancel())
    } catch {
      // Capture must never fail or delay OpenCode's model call. A later event
      // or bounded export reconciles the session.
    } finally {
      // If one parallel SDK read fails, cancel its sibling before the queue
      // starts another snapshot.
      request.abort()
    }
  }

  // @ref LLP 0502#scheduling [implements]: one bounded queue, one in-flight snapshot, and a trailing refresh for events received during I/O
  function wake() {
    if (disposed || running || timer || pending.size === 0) return
    timer = setTimeout(async () => {
      timer = undefined
      const [id, eventType] = pending.entries().next().value
      pending.delete(id)
      running = true
      lastStarted = Date.now()
      try {
        await reconcile(id, eventType)
      } finally {
        running = false
        wake()
      }
    }, Math.max(25, SNAPSHOT_INTERVAL_MS - (Date.now() - lastStarted)))
    timer.unref?.()
  }

  function schedule(event) {
    if (disposed) return
    const id = sessionID(event)
    if (!id) return
    // Retain only the latest wake-up per session. At capacity prefer recent
    // activity; evicted sessions remain available through native export.
    if (!pending.has(id) && pending.size >= MAX_PENDING_SESSIONS) {
      pending.delete(pending.keys().next().value)
    }
    pending.set(id, event.type)
    // Preserve the existing debounce for an isolated burst. Cooldown timers
    // and a queue of different sessions must not be postponed by new events.
    if (timer && pending.size === 1 && Date.now() - lastStarted >= SNAPSHOT_INTERVAL_MS) {
      clearTimeout(timer)
      timer = undefined
    }
    wake()
  }

  // @ref LLP 0648#delivery [implements]: tell the person, once as a chat opens, whether it is being
  // recorded. The listener owns the verdict and the wording (it is what
  // records or drops the session). A timeout leaves recording status unknown.
  // Bounded like the queue above, and never awaited by OpenCode's event loop.
  const announced = new Set()
  async function announce(event) {
    try {
      const id = sessionID(event)
      const toast = client.tui && client.tui.showToast
      if (!id || disposed || typeof toast !== 'function' || announced.has(id)) return
      if (announced.size >= MAX_PENDING_SESSIONS) announced.delete(announced.values().next().value)
      announced.add(id)
      // @ref LLP 0576#interfaces: a shared server's setup directory can belong to another session
      const info = (event.properties ?? event.data)?.info ?? value(await client.session.get({
        path: { id }, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(1500)]),
      }))
      if (!info || info.parentID || disposed) return
      const cwd = info.directory || info.location?.directory || (event.properties && directory)
      if (typeof cwd !== 'string') return
      const show = (message, variant) => toast.call(client.tui, { body: { title: 'HypAware', message, variant, duration: 10000 } })
      let response
      try {
        response = await fetch(`${HYPWARE_ENDPOINT}/notice`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: { id, cwd } }),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(1500)]),
        })
      } catch {
        if (!disposed) await show('HypAware could not confirm recording status. This chat may be recorded or imported later.', 'warning')
        return
      }
      // An older listener (404) says nothing: no guess beats a wrong one.
      if (!response.ok) { await response.body?.cancel(); return }
      const verdict = await response.json()
      if (typeof verdict?.notice !== 'string') return
      await show(verdict.notice.slice(0, 400), verdict.recording ? 'info' : 'warning')
    } catch {
      // A notice must never fail or delay OpenCode.
    }
  }

  return {
    event({ event }) {
      if (event && event.type === 'session.created') void announce(event)
      schedule(event)
    },
    // OpenCode 1.x runs this before each shell command and merges `env` into
    // its environment. Stating the session id there lets `hyp session ignore`
    // find the chat, as Pi's PI_SESSION_ID does; OpenCode 2.x states it itself.
    async 'shell.env'(input, output) {
      const id = input && typeof input.sessionID === 'string' ? input.sessionID : ''
      if (id && output && output.env && typeof output.env === 'object') output.env.OPENCODE_SESSION_ID = id
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      pending.clear()
      lifetime.abort()
    },
  }
}

// V2 runs setup once per booted location in one shared server, each with its
// own module copy, and every subscription sees every location's events. The
// set lives on globalThis so only the oldest live setup schedules snapshots;
// a location filter would drop sessions of locations that never booted.
const V2_SETUPS = Symbol.for('hypaware.opencode.v2.setups')

// V1 loads the server factory above; V2 loads this definition. Both use the
// same bounded queue and snapshot listener. Context is V2's public message
// snapshot API; full history export recovers pre-compaction messages.
// @ref LLP 0576#interfaces: one module satisfies both loaders without two capture queues
export default {
  id: 'hypaware',
  server: HypAware,
  async setup(context) {
    const lifetime = new AbortController()
    const hooks = await HypAware({
      directory: context.location.directory,
      entrypoint: 'unknown',
      client: { session: {
        get: ({ path, signal }) => context.session.get({ sessionID: path.id }, { signal }),
        messages: ({ path, signal }) => context.session.context({ sessionID: path.id }, { signal }),
      }, tui: context.ui?.toast?.show && { showToast: ({ body }) => context.ui.toast.show(body) } },
    })
    /** @type {Set<object>} */
    const setups = globalThis[V2_SETUPS] ??= new Set()
    const self = {}
    setups.add(self)
    const events = (async () => {
      for await (const event of context.event.subscribe({ signal: lifetime.signal })) {
        if (setups.values().next().value === self) hooks.event({ event })
      }
    })().catch(() => {}).finally(() => {
      // An ended subscription hands scheduling to the next live setup.
      setups.delete(self)
    })
    return async () => {
      setups.delete(self)
      lifetime.abort()
      hooks.dispose()
      await events
    }
  },
}
