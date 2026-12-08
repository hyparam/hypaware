// @ts-check

import { parseCoreCommandArgv } from '../cli/command_args.js'
import { GITHUB_COLLECTION_PLUGINS } from '../cli/wizard/pick.js'
import { connectCollector } from './collector_connect.js'

/** @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js' */

/**
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runGithubConnect(argv, ctx) {
  const args = parseCoreCommandArgv('github connect', argv, ctx)
  if (!args.ok) return args.code
  return connectCollector(ctx, {
    name: 'github',
    label: 'GitHub',
    plugins: GITHUB_COLLECTION_PLUGINS,
    loginArgv: args.params['no-browser'] === true ? ['--no-browser'] : [],
  })
}
