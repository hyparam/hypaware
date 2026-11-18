// @ts-check

import { createBitbucketClient } from './client.js'

/** @import { BitbucketClient, BitbucketRuntime } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/** @type {BitbucketRuntime | null} */
let runtime = null

/** @param {BitbucketRuntime} value */
export function setBitbucketRuntime(value) {
  runtime = value
}

/** @returns {BitbucketRuntime} */
export function requireBitbucketRuntime() {
  if (!runtime) throw new Error('@hypaware/bitbucket: plugin is not active')
  return runtime
}

/**
 * A client for one capture invocation. A fresh one per invocation keeps one
 * stop from reaching another run.
 *
 * @param {BitbucketRuntime} rt
 * @param {AbortSignal} [signal]
 * @returns {BitbucketClient}
 */
export function getBitbucketClient(rt, signal) {
  return rt.clientFactory ? rt.clientFactory(signal) : createBitbucketClient({ config: rt.config, stateDir: rt.stateDir, env: rt.env, signal })
}
