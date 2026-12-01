// @ts-check

import fs from 'node:fs/promises'
import path from 'node:path'
import { Attr, installObservability } from '../../../src/core/observability/index.js'
import { createCommandRegistry } from '../../../src/core/registry/commands.js'
import { registerCoreCommands } from '../../../src/core/cli/core_commands.js'
import { createKernelRuntime } from '../../../src/core/runtime/activation.js'
import { loadManifests } from '../../../src/core/manifest.js'
import { activatePlugins } from '../../../src/core/runtime/loader.js'
import { AI_GATEWAY_SCHEMA_COLUMNS, aiGatewayTablePath } from '../../plugins-workspace/ai-gateway/src/dataset.js'
import { loginBitbucket } from '../../plugins-workspace/bitbucket/src/auth.js'
import { createBitbucketClient } from '../../plugins-workspace/bitbucket/src/client.js'
import { requireBitbucketRuntime, setBitbucketRuntime } from '../../plugins-workspace/bitbucket/src/runtime.js'
import { EMAIL, PR_SHA, REVIEWER_UUID, TOKEN, fakeBitbucketApi } from '../lib/bitbucket_fixture.js'
import { dispatchText, githubSessionRow, makeStep, sqlCount } from '../lib/github_fixture.js'

/** @param {{ harness: any, expect: any }} args */
// @ref LLP 0629#verification [tests]: session evidence selects the repository, the real client captures it, and the graph joins session to pull request
export async function run({ harness, expect }) {
  const obs = installObservability()
  const step = makeStep(harness)
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const kernel = createKernelRuntime({ commandRegistry: registry, cacheRoot: path.join(harness.stateDir, 'cache') })
  const lifetime = { kernel, registry }
  const workspace = path.resolve(import.meta.dirname, '../../plugins-workspace')
  const tmpRoot = path.join(harness.tmpDir, 'plugin-temp')
  await fs.mkdir(tmpRoot, { recursive: true })
  const api = fakeBitbucketApi()

  try {
    await step('activate', async () => {
      const { loaded } = await loadManifests(['ai-gateway', 'context-graph', 'ai-gateway-graph', 'bitbucket'].map((name) => path.join(workspace, name)))
      const activated = await activatePlugins({ plugins: loaded, stateRoot: harness.stateDir, runId: harness.devRunId, runtime: kernel, tmpRoot })
      expect.that('the source and graph contracts activate', activated.results, (rows) => rows.length === 4 && rows.every((row) => row.ok))
    })

    // A recorded session in a Bitbucket checkout, sitting on a commit of the pull request.
    await step('seed_session', async () => {
      const session = { ...githubSessionRow({ gatewayId: 'bitbucket-smoke', id: 'bitbucket-session', cwd: '/work/widgets', remote: 'git@bitbucket.org:Acme/Widgets.git' }), head_sha: PR_SHA }
      const table = aiGatewayTablePath(kernel.storage)
      await kernel.storage.appendRows(table, [...AI_GATEWAY_SCHEMA_COLUMNS], [session])
      await kernel.storage.flushTable(table, { force: true, reason: 'smoke_seed' })
    })

    const activated = requireBitbucketRuntime()
    const rt = { ...activated, env: { ...activated.env, BITBUCKET_API_TOKEN: '', BITBUCKET_EMAIL: '' } }
    setBitbucketRuntime({ ...rt, clientFactory: (signal) => createBitbucketClient({ config: rt.config, stateDir: rt.stateDir, env: rt.env, signal, fetchImpl: api.fetchImpl }) })

    await step('login', async () => {
      const before = await dispatchText(['bitbucket', 'sync'], lifetime)
      expect.that('capture without a credential fails and names the repair', before, (r) => r.code === 1 && r.stderr.includes('hyp bitbucket login'))
      expect.that('no request leaves without a credential', api.calls.length, (n) => n === 0)
      const account = await loginBitbucket(rt.stateDir, { token: TOKEN, email: EMAIL, fetchImpl: api.fetchImpl })
      expect.that('the credential is verified before it is stored', account, (a) => a?.nickname === 'dev')
    })

    await step('capture', async () => {
      const result = await dispatchText(['bitbucket', 'sync'], lifetime)
      expect.that('registered sync succeeds with the stored credential', result, (r) => r.code === 0 && r.stderr === '')
      expect.that('the session-observed repository is captured as structural rows', await sqlCount('select count(*) as n from bitbucket_events', lifetime), (n) => n === 8)
      expect.that('the provider was asked for the repository the session named, lowercased',
        api.calls.map((u) => u.pathname), (paths) => paths.some((p) => p.startsWith('/2.0/repositories/acme/widgets/pullrequests')))
    })

    await step('verify_graph', async () => {
      expect.that('Bitbucket nodes are projected automatically, before any graph command',
        await sqlCount("select count(*) as n from node where node_type = 'PullRequest' and natural_key = 'bitbucket.org/acme/widgets#7' and source_dataset = 'bitbucket_events'", lifetime), (n) => n === 1)
      expect.that('an approval is a Review on the pull request',
        await sqlCount(`select count(*) as n from node where node_type = 'Review' and natural_key = 'bitbucket.org/acme/widgets#7:review:${REVIEWER_UUID}:APPROVED'`, lifetime), (n) => n === 1)
      const projected = await dispatchText(['graph', 'project', '--source', 'ai_gateway_messages'], lifetime)
      expect.that('session projection succeeds', projected, (r) => r.code === 0)
      expect.that('the session and the collector converge on one Repo',
        await sqlCount("select count(*) as n from node where node_type = 'Repo' and natural_key = 'bitbucket.org/acme/widgets'", lifetime), (n) => n === 1)
      const traversal = `select count(*) as n from edge a
        join edge r on r.dst_id = a.dst_id
        join edge o on o.dst_id = r.src_id
        where a.src_type = 'Session' and a.edge_type = 'at'
          and r.src_type = 'PullRequest' and r.edge_type = 'references' and r.source_dataset = 'bitbucket_events'
          and o.src_type = 'Review' and o.edge_type = 'on'`
      expect.that('a session walks through its commit to the pull request and its review', await sqlCount(traversal, lifetime), (n) => n === 1)
      const idle = await dispatchText(['bitbucket', 'sync'], lifetime)
      expect.that('idle sync succeeds', idle.code, (code) => code === 0)
      expect.that('idle sync does not reappend history', await sqlCount('select count(*) as n from bitbucket_events', lifetime), (n) => n === 8)
    })
  } finally {
    await obs.shutdown()
  }
  const logs = await expect.logs()
  for (const name of ['bitbucket.activated', 'bitbucket.inventory_resolved', 'bitbucket.capture_completed', 'bitbucket.projection_completed']) {
    expect.that(`telemetry proves ${name}`, logs, (rows) => rows.some((row) => row.body === name))
  }
  expect.that('telemetry never contains the credential', JSON.stringify(logs), (text) => !text.includes(TOKEN))
  const traces = await expect.traces()
  expect.that('cache append span proves the Bitbucket write', traces, (rows) => rows.some((row) => row.name === 'cache.append' && row.attributes?.[Attr.DATASET] === 'bitbucket_events'))
}
