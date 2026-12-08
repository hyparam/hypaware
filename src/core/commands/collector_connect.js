// @ts-check

import { enablePlugins, updateLocalPluginSelection } from '../config/local_plugin_selection.js'
import { readObservabilityEnv } from '../observability/env.js'
import { Attr, withSpan } from '../observability/index.js'
import { resolveConfigPath } from '../runtime/boot.js'

/** @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js' */

/**
 * The standalone opt-in a forge collector shares: enable its plugins in the
 * local config, run the plugin's own `login` through the in-process command
 * seam (which activates the newly enabled plugins), then restart a running
 * service daemon so it loads them.
 *
 * @param {CommandRunContext} ctx
 * @param {{
 *   name: string,
 *   label: string,
 *   plugins: readonly string[],
 *   loginArgv: string[],
 * }} collector `name` is the command group (`github`), `label` its display name
 * @returns {Promise<number>}
 * @ref LLP 0615#connect [implements]: the standalone opt-in enables config before invoking the existing login
 */
export function connectCollector(ctx, { name, label, plugins, loginArgv }) {
  const { stateDir: stateRoot, hypHome } = readObservabilityEnv(ctx.env)
  const configPath = resolveConfigPath({ env: ctx.env, hypHome })
  const retry = `${label} collection is configured. Re-run \`hyp ${name} connect\` to finish sign-in and load the settings.`
  return withSpan(`${name}.connect`, { [Attr.OPERATION]: `${name}.connect` }, async span => {
    let step = 'save_config'
    try {
      const changed = await updateLocalPluginSelection({ stateRoot, configPath, select(config, { centralConfig }) {
        const locked = new Set()
        for (const plugin of centralConfig?.plugins ?? []) {
          if (!plugins.includes(plugin.name)) continue
          if (plugin.enabled === false) throw new Error(`${plugin.name} is disabled by your organization. Ask your administrator to enable it.`)
          locked.add(plugin.name)
        }
        enablePlugins(config, plugins, locked)
      } })
      span.setAttribute('config_changed', changed)

      step = 'login'
      const code = await ctx.commands.run(`${name} login`, loginArgv)
      if (code !== 0) {
        span.setAttribute('status', code === 130 ? 'cancelled' : 'error')
        span.setAttribute(Attr.ERROR_KIND, `${name}_login_incomplete`)
        ctx.stderr.write(`${retry}\n`)
        return code
      }

      step = 'restart_daemon'
      const { serviceDaemonStatus, restartServiceDaemon } = await import('../daemon/install.js')
      const options = { homeDir: ctx.env.HOME, platform: ctx.platform }
      const status = await serviceDaemonStatus(options)
      if (status.unreachable) throw new Error('could not check the running daemon')
      if (status.active || status.pid) await restartServiceDaemon(options)
      ctx.stdout.write(`${label} collection is configured. Run \`hyp ${name} status\` to check it.\n`)
      span.setAttribute('status', 'ok')
      return 0
    } catch (err) {
      span.setAttribute('status', 'error')
      span.setAttribute(Attr.ERROR_KIND, `${name}_connect_${step}`)
      const message = step === 'restart_daemon' ? 'Sign-in succeeded. Run `hyp daemon restart` to load the settings.'
        : step === 'login' ? retry
        : err instanceof Error ? err.message : `could not save the ${label} settings`
      ctx.stderr.write(`hyp ${name} connect: ${message}\n`)
      return 1
    }
  }, { component: name })
}
