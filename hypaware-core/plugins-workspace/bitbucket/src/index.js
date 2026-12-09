// @ts-check

import { createLocalObservedReposIndex } from '../../github/src/observed-repos.js'
import * as commands from './commands.js'
import { validateBitbucketConfig } from './config.js'
import { bitbucketEventsDatasetRegistration } from './dataset.js'
import { createBitbucketGraphContract } from './graph_contract.js'
import { OBSERVED_REPO_FORGE } from './keys.js'
import { setBitbucketRuntime } from './runtime.js'
import { startBitbucketSource } from './source.js'

/** @import { BitbucketGraph, BitbucketStorage, PluginActivationContext } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

const PLUGIN_NAME = '@hypaware/bitbucket'

/**
 * Activate `@hypaware/bitbucket`: validate config, register the
 * `bitbucket_events` dataset and its T0 graph contract, and register the poll
 * source and commands. Nothing here makes a network call.
 *
 * The session-repository inventory is the GitHub source's index with this
 * forge's remote recipe and its own sidecar, so the export-seam read and
 * withholding revalidation are one implementation, not two.
 *
 * @ref LLP 0629#scope [implements]: explicit activation; the shared observed-repository index supplies the inventory
 * @ref LLP 0367#triggers [constrained-by]: revalidation against withholding applies to this forge unchanged
 *
 * @param {PluginActivationContext} ctx
 */
export async function activate(ctx) {
  ctx.configRegistry.registerSection({
    plugin: PLUGIN_NAME,
    section: 'bitbucket',
    validate: (value) => {
      const result = validateBitbucketConfig(value)
      return result.ok ? { ok: true } : { ok: false, errors: result.errors.map((e) => ({ pointer: e.pointer, message: e.message })) }
    },
  })
  const validated = validateBitbucketConfig(ctx.config)
  if (!validated.ok) {
    const detail = validated.errors.map((e) => `${e.pointer || '/'}: ${e.message}`).join('; ')
    const err = /** @type {Error & { hypErrorKind?: string }} */ (new Error(`${PLUGIN_NAME}: invalid config - ${detail}`))
    err.hypErrorKind = 'bitbucket_config_invalid'
    throw err
  }
  const config = validated.config
  const graph = /** @type {BitbucketGraph} */ (ctx.requireCapability('hypaware.context-graph', '^1.1.0'))

  ctx.query.registerDataset(bitbucketEventsDatasetRegistration())
  setBitbucketRuntime({
    config,
    stateDir: ctx.paths.stateDir,
    env: ctx.env,
    log: ctx.log,
    storage: /** @type {BitbucketStorage} */ (ctx.storage),
    graph,
    observedRepos: createLocalObservedReposIndex({
      storage: ctx.storage,
      stateDir: ctx.paths.stateDir,
      log: ctx.log,
      forge: OBSERVED_REPO_FORGE,
    }),
  })
  graph.registerContract(createBitbucketGraphContract(graph.kit))

  ctx.sources.register({ name: 'bitbucket', plugin: PLUGIN_NAME, configSection: 'bitbucket', summary: 'Poll session-observed Bitbucket Cloud repositories', start: startBitbucketSource })
  for (const command of [
    { name: 'bitbucket', run: commands.runBitbucket, summary: 'Bitbucket capture and authentication', usage: 'hyp bitbucket <connect|login|logout|status|backfill|sync>' },
    { name: 'bitbucket login', run: commands.runBitbucketLogin, summary: 'Store a Bitbucket API token or access token', usage: 'hyp bitbucket login [--email <address>]' },
    { name: 'bitbucket logout', run: commands.runBitbucketLogout, summary: 'Remove the stored Bitbucket credential', usage: 'hyp bitbucket logout' },
    { name: 'bitbucket status', run: commands.runBitbucketStatus, summary: 'Verify Bitbucket authentication and show its source', usage: 'hyp bitbucket status' },
    { name: 'bitbucket backfill', run: commands.runBitbucketBackfill, summary: 'Pull full history into bitbucket_events', usage: 'hyp bitbucket backfill [workspace/repo ...]' },
    { name: 'bitbucket sync', run: commands.runBitbucketSync, summary: 'Run one poll tick now', usage: 'hyp bitbucket sync' },
  ]) ctx.commands.register({ ...command, plugin: PLUGIN_NAME })

  ctx.log.info('bitbucket.activated', { operation: 'bitbucket.activate', ignore: config.ignore.length, cadence: config.poll_interval })
}
