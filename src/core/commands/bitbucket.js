// @ts-check

import { parseCoreCommandArgv } from '../cli/command_args.js'
import { connectCollector } from './collector_connect.js'

/** @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js' */

/**
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0641#connect [implements]: the same opt-in as GitHub's, with the pasted-token login in place of a device code
 */
export async function runBitbucketConnect(argv, ctx) {
  const args = parseCoreCommandArgv('bitbucket connect', argv, ctx)
  if (!args.ok) return args.code
  const email = args.params.email
  return connectCollector(ctx, {
    name: 'bitbucket',
    label: 'Bitbucket',
    plugins: ['@hypaware/context-graph', '@hypaware/bitbucket'],
    loginArgv: typeof email === 'string' && email ? ['--email', email] : [],
  })
}
