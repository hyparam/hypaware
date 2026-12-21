// @ts-check

import { createRequire } from 'node:module'
import process from 'node:process'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  Attr,
  buildAttrs,
  context,
  getKernelInstruments,
  getLogger,
  getTracer,
  installObservability,
  ROOT_CONTEXT,
  SpanStatusCode,
} from '../observability/index.js'
import { resolveDependencies } from '../dep_graph.js'
import { createCommandRegistry } from '../registry/commands.js'
import { createKernelRuntime, pluginRegistryFacades } from '../runtime/activation.js'
import { bootKernel, resolveConfigPath, resolveLayeredConfigFromDisk, selectBootPlugins } from '../runtime/boot.js'
import { discoverBundledPlugins } from '../runtime/bundled.js'
import { cacheRootOf } from '../runtime/paths.js'
import { discoverInstalledPlugins } from '../runtime/installed.js'
import { activatePlugins, loaderActivationKind } from '../runtime/loader.js'
import { reclaimPluginTempDirs } from '../runtime/paths.js'
import { buildPluginCatalog } from '../plugin_catalog.js'
import { pluginScopedConfig } from '../config/plugin_scope.js'
import { readObservabilityEnv } from '../observability/env.js'
import { registerCoreCommands } from './core_commands.js'
import { isHelpFlag, listGroupChildren, renderCommandHelp, renderGroupHelp, synthesizeGroupSummary } from './group_help.js'
import { colorizeStderr } from './style.js'
import { createCommandLog, isClientHookCommand } from './command_log.js'
import { logHookUnavailable } from '../observability/cli_log.js'
import { recordFailedPlugins } from '../daemon/boot_failure.js'
import { compareStrings } from '../util/compare_strings.js'
import { setupUnsupportedNote } from '../daemon/platform.js'
import { booleanFlagValue } from './verb_codec.js'
import { materializeSinks } from '../sinks/materialize.js'
import { noteCommandTransition, noteInvocation, productAdapters, startInvocationDelivery, withProductInvocation } from '../product_telemetry/client.js'

/**
 * @import { ActivePlugin, BlobSinkConfigInstance, CommandActivationOutcome, CommandRunContext, HypAwareV2Config, JsonObject, PluginManifest, PluginName, RequestSinkConfigInstance } from '../../../hypaware-plugin-kernel-types.js'
 * @import { ActivationResult, BootProfile } from '../../../src/core/runtime/types.js'
 * @import { DispatchOptions } from '../../../src/core/cli/types.js'
 * @import { MaterializeError } from '../../../src/core/sinks/types.js'
 * @import { LoadedManifest, UnsatisfiedRequirement } from '../../../src/core/types.js'
 */

const HELP_FLAGS = new Set(['--help', '-h', 'help'])
const VERSION_FLAGS = new Set(['--version', '-V'])

/**
 * Map a sink materialization failure to a one-line, actionable hint.
 * The raw `[errorKind]: message` line stays for operators; this adds a
 * "what do I do about it" line for the common, confusing cases: a host
 * that hasn't joined a fleet, and a configured sink whose writer or
 * destination plugin isn't enabled in the active config.
 *
 * Note this only runs for commands that actually activate plugins.
 * Lifecycle/read-only commands (boot profile `{ activate: [] }`) skip
 * sink materialization entirely, so they never reach this hint.
 *
 * @param {{ instance: string, errorKind: string, message: string }} err
 * @returns {string | undefined}
 */
function sinkWarningHint(err) {
  if (/bootstrap_token is not set/.test(err.message)) {
    return "this host hasn't joined a fleet. Run `hyp join <central-url> <token>` to enable the central sink, or ignore this warning if you only capture locally"
  }
  if (err.errorKind === 'sink_plugin_not_active') {
    return `sink '${err.instance}' names a writer/destination plugin that isn't enabled in the active config. Add it to plugins[] or remove the sink`
  }
  return undefined
}

/**
 * Whether a boot profile intends to activate any plugins. Lifecycle and
 * read-only commands boot with `{ activate: [] }` (see `decideBootProfile`)
 * so they never load sink writer/destination plugins; a sink can therefore
 * never materialize and every `sink_plugin_not_active` warning would be
 * structurally guaranteed noise. Sink materialization only carries signal
 * when the command actually intended to load those plugins.
 *
 * @param {BootProfile} bootProfile
 * @returns {boolean}
 */
function bootProfileActivatesPlugins(bootProfile) {
  if (typeof bootProfile === 'object' && Array.isArray(bootProfile.activate)) {
    return bootProfile.activate.length > 0
  }
  return true
}

/**
 * Plugin names a sink instance needs active to materialize: the single
 * `plugin` of a request sink, or the `writer` + `destination` pair of a
 * blob/table-format sink. Mirrors the shape dispatch in `materializeOne`.
 *
 * @param {BlobSinkConfigInstance | RequestSinkConfigInstance} raw
 * @returns {PluginName[]}
 */
function sinkPluginNames(raw) {
  if ('writer' in raw && 'destination' in raw) {
    return [
      /** @type {PluginName} */ (raw.writer),
      /** @type {PluginName} */ (raw.destination),
    ]
  }
  if ('plugin' in raw) return [/** @type {PluginName} */ (raw.plugin)]
  return []
}

/**
 * Whether a `sink_plugin_not_active` failure is an artifact of the boot
 * profile rather than a config defect the operator can act on.
 *
 * Bare `hyp` and `hyp init` boot `all-available`, which selects the default
 * bundled surface plus installed plugins and drops the opt-in plugins even
 * when the effective config names them, so the walkthrough picker never
 * surfaces them. A fleet-joined host's effective config carries both
 * `@hypaware/central` in `plugins[]` and the central sink pushed by the
 * fleet layer, so under this profile that sink cannot materialize: the same
 * structurally guaranteed noise `bootProfileActivatesPlugins` filters for
 * the zero-plugin profiles, one profile down. The hint is wrong there too,
 * since it asks for a `plugins[]` entry that already exists.
 *
 * Materializing the sink instead is not an option: `@hypaware/central`
 * acquires a server identity while creating its sink, which a CLI boot must
 * not do.
 *
 * The condition is exactly "the config asked for this plugin and the boot
 * profile withheld it anyway", read off boot's own selection
 * (`withheldByProfile`) rather than inferred from the config alone. Being
 * named in `plugins[]` is not sufficient: a config can name a plugin that no
 * profile could activate (never installed, or eliminated by dependency
 * resolution), and those are real defects whose warning and "add it to
 * plugins[]" repair stay actionable. Neither is the profile alone: a sink
 * naming a plugin the config never enabled is still misconfigured. Under the
 * `config` profile the two can never coincide (that profile selects every
 * config-named plugin it has a manifest for), so it needs no special case.
 *
 * @param {MaterializeError} err
 * @param {{ config: HypAwareV2Config | null, activePlugins: ActivePlugin[], withheldByProfile: PluginName[] }} args
 * @returns {boolean}
 */
function sinkPluginExcludedByBootProfile(err, { config, activePlugins, withheldByProfile }) {
  if (err.errorKind !== 'sink_plugin_not_active') return false
  const raw = config?.sinks?.[err.instance]
  if (!raw) return false
  const names = sinkPluginNames(raw)
  if (names.length === 0) return false
  const active = new Set(activePlugins.map((p) => p.name))
  const withheld = new Set(withheldByProfile)
  const namedByConfig = new Set(
    (config?.plugins ?? [])
      .filter((entry) => entry.enabled !== false)
      .map((entry) => /** @type {PluginName} */ (entry.name))
  )
  return names.every((name) => active.has(name) || (namedByConfig.has(name) && withheld.has(name)))
}

/**
 * The exit code for a setup run on a platform the daemon installer does not
 * support, after saying so on `stderr`; `undefined` on a supported platform.
 *
 * @param {{ write(chunk: string): unknown }} stderr
 * @param {NodeJS.Platform} [platform]
 * @returns {number | undefined}
 */
function refuseUnsupportedSetupPlatform(stderr, platform = process.platform) {
  const note = setupUnsupportedNote(platform)
  if (note === undefined) return undefined
  getLogger('cmd-dispatch').warn('dispatch.setup_refused', {
    [Attr.COMPONENT]: 'cmd-dispatch',
    [Attr.OPERATION]: 'setup.preflight',
    [Attr.ERROR_KIND]: 'unsupported_platform',
    platform,
  })
  stderr.write(note)
  return 1
}

/**
 * Boot the kernel CLI and dispatch `argv` to a registered command.
 *
 * Lifecycle:
 *
 * 1. `installObservability()` (idempotent: shares state with smoke
 *    harnesses and prior dispatch calls within the same process).
 * 2. Assemble a `CommandRegistry`. Core commands register directly;
 *    plugin-contributed commands land during `bootKernel` below.
 * 3. Render help and exit when argv is empty on a non-TTY stdout or
 *    begins with a help flag (no kernel boot required).
 * 4. Otherwise call `bootKernel({ ... })`: the single shared boot
 *    path that loads the config, discovers bundled plugin manifests,
 *    resolves dependencies, and activates the selected plugins
 *    *before* command dispatch. Active plugins land on
 *    `CommandRunContext.plugins` and their registry contributions
 *    (sources, sinks, capabilities, skills, init-presets) are
 *    available to the command body. `bootProfile=all-available` for
 *    `hyp init` (so the walkthrough picker sees bundled defaults plus
 *    installed plugin presets);
 *    lifecycle/status commands boot an empty runtime, and ordinary
 *    plugin-aware commands use the config.
 * 5. Match the longest registered prefix (now including plugin-
 *    contributed commands) and run the command inside a root
 *    `command.run` span. Records `command_name`, `hyp_command`,
 *    `argv_count`, `exit_code`, `status`, and `error_kind` on
 *    failure. Ticks `hyp_command_runs_total` and records the
 *    histogram `hyp_command_duration_ms`.
 *
 * Callers may inject `opts.kernel` to skip the boot step entirely;
 * existing smokes that pre-build a kernel rely on this contract.
 *
 * @param {string[]} argv
 * @param {DispatchOptions} [opts]
 * @returns {Promise<number>}
 */
export async function dispatch(argv, opts = {}) {
  return withProductInvocation(argv, opts.env ?? process.env, async () => {
    // Only the outermost dispatch of a non-hook command gets lifecycle lines:
    // the hooks run on every tool call and must stay fast.
    if (activeCommandLog || isClientHookCommand(argv)) return dispatchInternal(argv, opts)
    const commandLog = createCommandLog(argv)
    activeCommandLog = commandLog
    try {
      const exitCode = await dispatchInternal(argv, opts, commandLog)
      commandLog.finish(exitCode)
      return exitCode
    } catch (error) {
      commandLog.failed(error)
      throw error
    } finally {
      activeCommandLog = undefined
    }
  })
}

/**
 * The outermost dispatch's lifecycle log, read by the signal teardown so an
 * interrupted command still leaves a closing line.
 * @type {ReturnType<typeof createCommandLog> | undefined}
 */
let activeCommandLog

/**
 * @param {string[]} argv
 * @param {DispatchOptions} opts
 * @param {ReturnType<typeof createCommandLog>} [commandLog]
 */
async function dispatchInternal(argv, opts, commandLog) {
  const stdout = opts.stdout ?? process.stdout
  // Every diagnostic in the CLI - this function's own, and every core or
  // plugin command's, since they all receive this binding as `ctx.stderr` -
  // reaches the terminal through here. Colouring the severity prefix at the
  // one place stderr is bound is what keeps a run from being half-coloured.
  // A non-TTY (tests, pipes) or `NO_COLOR` returns the stream untouched.
  // @ref LLP 0189#choke-point [implements]: severity colour is applied where stderr is bound
  const stderr = colorizeStderr(opts.stderr ?? process.stderr, opts.env ?? process.env)
  // Default stdin to the process stream, exactly as stdout/stderr do. The bin
  // entry calls dispatch(argv) with no opts, so without this fallback every
  // plugin command runs with an undefined ctx.stdin and interactive flows
  // (a plugin's sign-in prompt, say) wrongly report "needs an interactive
  // terminal".
  const stdin = opts.stdin ?? process.stdin
  const env = opts.env ?? process.env
  const cwd = opts.cwd ?? process.cwd()

  installObservability()

  const registry = opts.registry ?? createCommandRegistry()
  if (!opts.registry) registerCoreCommands(registry)
  const earlyMatch = registry.match(argv)
  if (earlyMatch) noteInvocation({ command: earlyMatch.command.name, kind: 'execution' })
  commandLog?.start((name) => registry.has(name), stdout, env)

  const obsEnv = readObservabilityEnv(env)
  const cacheRoot = cacheRootOf(obsEnv.stateDir)

  // Inputs the help path uses to list plugin commands without booting.
  // `obsEnv.stateDir` is `<HYP_HOME>/hypaware`: the same `stateRoot`
  // boot derives; so manifest discovery and config resolution see the
  // exact plugin set and effective config dispatch would activate.
  const helpDiscovery = {
    workspaceDir: opts.workspaceDir,
    stateRoot: obsEnv.stateDir,
    configPath: resolveConfigPath({ env, hypHome: obsEnv.hypHome }),
  }

  if (argv.length === 0 && !isInteractiveStream(stdout)) {
    noteInvocation({ command: 'help', kind: 'help' })
    return runHelp({ stdout, registry, devRunId: env.DEV_RUN_ID, argvCount: 0, discovery: helpDiscovery })
  }
  if (argv.length > 0 && VERSION_FLAGS.has(argv[0])) {
    noteInvocation({ command: 'version', kind: 'version' })
    const require = createRequire(import.meta.url)
    const { version } = require('../../../package.json')
    stdout.write(`hypaware ${version}\n`)
    return 0
  }
  if (argv.length > 0 && HELP_FLAGS.has(argv[0])) {
    noteInvocation({ command: 'help', kind: 'help' })
    return runHelp({ stdout, registry, devRunId: env.DEV_RUN_ID, argvCount: argv.length, discovery: helpDiscovery })
  }

  // Past the help and version returns above, an empty argv is the walkthrough.
  if (argv.length === 0) noteInvocation({ command: 'setup', kind: 'execution' })
  // Setup on a platform with no service manager would sign in, enroll and
  // write config before the daemon installer refused (#975), so refuse every
  // setup form here, ahead of the boot and the first network call. A help flag
  // anywhere in its argv still reaches the setup help below.
  if ((argv.length === 0 || earlyMatch?.command.name === 'setup') && !earlyMatch?.rest.some(isHelpFlag)) {
    const refused = refuseUnsupportedSetupPlatform(stderr, opts.platform)
    if (refused !== undefined) return refused
  }
  if (earlyMatch?.command.name !== 'version' && !isHelpFlag(earlyMatch?.rest[0])) startInvocationDelivery()

  // Boot the kernel so plugin-contributed commands, sources, sinks,
  // capabilities, skills, and init presets are visible to dispatch.
  // Callers that already built a kernel (test flows pre-activating a
  // specific plugin set) pass `opts.kernel` and we skip boot.
  /** @type {ReturnType<typeof createKernelRuntime>} */
  let kernel
  /** @type {ActivePlugin[]} */
  let activePlugins = []
  /**
   * Plugins this boot did not get, by any of the four routes `bootKernel`
   * tracks: a throwing `activate()`, a dep-graph elimination, a manifest that
   * would not load, or a config-enabled plugin the boot profile withheld. A
   * command body cannot otherwise tell a partial boot from a complete one, and
   * the client-asset materializer (which deletes) has to.
   * @type {string[]}
   */
  let failedPlugins = []
  /**
   * What the boot knows about why, kept for the log line a failed hook leaves.
   * @type {{ activations: ActivationResult[], unsatisfied?: UnsatisfiedRequirement[] }}
   */
  let bootFailures = { activations: [] }
  /**
   * Per-plugin activation outcomes, message withheld. Left undefined when the
   * caller pre-built the kernel, so a reader sees "unknown" rather than an
   * empty list it would read as "nothing failed" (issue #596).
   * @type {CommandActivationOutcome[] | undefined}
   */
  let activations
  /** @type {HypAwareV2Config} */
  let activeConfig = { version: 2 }
  const ownsKernel = !opts.kernel
  /**
   * Set only when a boot this dispatch owns wants the sink-materialization
   * pass. The pass itself writes warnings to `stderr`, and a `stderr` whose
   * `write` throws has to reach the teardown, so it runs inside the `try` below
   * rather than in the boot branch ahead of it (issue #2473).
   * @type {{ config: HypAwareV2Config | null, withheldByProfile: PluginName[] } | undefined}
   */
  let sinkPass
  if (opts.kernel) {
    kernel = opts.kernel
  } else {
    const bootProfile = decideBootProfile(argv, registry)
    const preview = isSetupPreview(earlyMatch)
    const boot = await bootKernel({
      hypHome: obsEnv.hypHome,
      mode: 'cli',
      runId: env.DEV_RUN_ID,
      bootProfile,
      commandRegistry: registry,
      cacheRoot,
      workspaceDir: opts.workspaceDir,
      tmpRoot: opts.tmpRoot,
      env,
      preview,
    })
    kernel = boot.runtime
    activePlugins = boot.activePlugins
    // Read, never re-derived: `activations` only ever holds the plugins that
    // reached `activatePlugins`, and three of the four ways a boot comes up
    // short never put a plugin there at all
    // (LLP 0219 #incomplete-activation-prunes-nothing).
    failedPlugins = boot.unavailablePlugins
    bootFailures = { activations: boot.activations, unsatisfied: boot.unsatisfiedRequirements }
    activations = boot.activations.map((r) =>
      r.ok ? { ok: true, plugin: r.plugin } : { ok: false, plugin: r.plugin, errorKind: loaderActivationKind(r.errorKind) }
    )
    if (failedPlugins.length) noteInvocation({ degraded: true })
    if (boot.config) activeConfig = boot.config
    noteInvocation({ adapters: productAdapters(activeConfig.plugins ?? []) })
    // Lifecycle/read-only commands boot with no plugins, so no sink can
    // ever materialize; skip the pass rather than emit a guaranteed
    // `sink_plugin_not_active` warning per configured sink. The daemon's
    // own materialization (src/core/daemon/runtime.js) is untouched, so a
    // sink that genuinely fails to materialize there still surfaces.
    // A preview boot opens no sink either: creating one makes its directory.
    if (bootProfileActivatesPlugins(bootProfile) && !preview) {
      sinkPass = { config: boot.config, withheldByProfile: boot.withheldByProfile }
    }
  }

  // One post-boot `try`, so every exit past this point releases what the boot
  // acquired: its sources stay listening and its per-plugin scratch dirs stay on
  // disk otherwise, which is what an uncaught throw between here and the command
  // body used to leave behind (issue #2473). `teardownBootOwnedKernel` swallows
  // its own failures, so running it on a throw cannot replace the exit code or
  // mask the error that got here, and it still deletes only the temp dirs this
  // boot's own activation contexts recorded.
  //
  // A termination signal is the other exit that never reaches that `finally`:
  // the default disposition kills the process where it stands (issue #2482). One
  // release, shared, so the signal path and the `finally` can both reach for it:
  // the first starts the work and the second waits on that same teardown,
  // rather than returning while sources are still stopping.
  /** @type {Promise<void> | undefined} */
  let releasing
  const release = () => (releasing ??= teardownBootOwnedKernel(kernel))
  // Only a boot that activated something has anything to release, and gating on
  // that is what keeps every `{ activate: [] }` command (`hyp daemon run` among
  // them, which owns its own boot and its own shutdown) on exactly the signal
  // disposition it has today.
  const removeSignalTeardown = ownsKernel && kernel.activationContexts.size > 0
    ? installSignalTeardown(release)
    : undefined
  try {
    if (sinkPass) {
      const sinkResult = await materializeSinks(kernel, sinkPass.config, {
        stateRoot: obsEnv.stateDir,
        runId: env.DEV_RUN_ID ?? `cli-${process.pid}`,
      })
      for (const err of sinkResult.errors) {
        // A profile that ignores `plugins[]` (the walkthrough's
        // `all-available`) cannot activate an opt-in plugin the config does
        // name, so its sink failure says nothing about the config.
        const excluded = sinkPluginExcludedByBootProfile(err, {
          config: sinkPass.config,
          activePlugins,
          withheldByProfile: sinkPass.withheldByProfile,
        })
        if (excluded) continue
        noteInvocation({ degraded: true })
        stderr.write(
          `warning: sink '${err.instance}' not materialized [${err.errorKind}]: ${err.message}\n`
        )
        const hint = sinkWarningHint(err)
        if (hint) stderr.write(`  → ${hint}\n`)
      }
    }

    if (argv.length === 0) {
      // TTY + empty argv re-enters as `setup` so the walkthrough is the
      // no-arg behavior. Pass the booted kernel + registry through so
      // we don't pay the boot cost twice.
      return await runCommandByName('setup', [], { stdout, stderr, env, cwd, registry, kernel })
    }

    const matched = registry.match(argv)
    if (!matched) {
      // No command owns this argv. Before failing, see whether the leading
      // tokens name a *group*: a prefix shared by registered subcommands
      // (e.g. `graph`, with `graph neighbors`/`graph project` registered)
      // and synthesize group help for it. A group that registers an explicit
      // bare command (`query`, `remote`, …) never reaches here: it matched
      // above and renders its own help, so the explicit registration wins.
      const group = resolveGroupHelp(registry, argv)
      if (group && group.unknownSub === undefined) {
        noteInvocation({ command: 'help', kind: 'help' })
        // @ref LLP 0214#d2 [implements]: a registered group description reaches synthesized group help
        renderGroupHelp({
          stdout,
          group: group.prefix,
          groupCommand: registry.getGroup?.(group.prefix),
          children: group.children,
        })
        return 0
      }
      // A registered sibling such as `linear connect` can make a group visible
      // even while an inactive plugin owns the requested subcommand.
      // @ref LLP 0153#unavailable-not-unknown [implements]: dispatch miss on a known-but-inactive plugin command reports unavailable + repair, not unknown
      const inactive = await findInactivePluginForCommand(helpDiscovery, argv, failedPlugins)
      if (inactive && (!group || inactive.token.startsWith(`${group.prefix} `))) {
        // One renderer for both miss paths (here and the group probe below), so
        // the same condition cannot print two different repair lines depending
        // on which path detected it. The repair branches on *why* the plugin is
        // inactive: absent from plugins[] → add it; `enabled: false` → flip it;
        // disabled by the organization (central) layer → it cannot be enabled
        // locally at all, because the additive merge would drop a local entry
        // whose name central already declares (collides_with_central).
        // @ref LLP 0154#decision [implements]: repair wording branches on absent vs disabled-local vs disabled-central
        renderInactivePluginError({ stderr, inactive, discovery: helpDiscovery, env })
        // Clients read exit 2 from a hook as "block this action". An unavailable
        // plugin must not stop the client, so a hook reports it and exits 0.
        if (isClientHookCommand(argv)) {
          logHookUnavailable({
            stateRoot: obsEnv.stateDir,
            command: argv[0],
            attributes: {
              [Attr.COMPONENT]: 'cmd-dispatch',
              [Attr.PLUGIN]: inactive.plugin,
              hook: inactive.token,
              plugin_state: inactive.state,
              // Every failed plugin, since the hook's own is often down only
              // because one it requires is.
              plugin_failures: recordFailedPlugins({ ...bootFailures, log: { error() {} } }),
            },
          })
          return 0
        }
      } else if (group) {
        noteInvocation({ command: 'help', kind: 'unknown' })
        stderr.write(`hyp ${group.prefix}: unknown subcommand '${group.unknownSub}'\n`)
        stderr.write(`  expected one of: ${group.children.map((c) => c.name).join(', ')}\n`)
      } else {
        stderr.write(`hyp: unknown command '${argv.join(' ')}'\n`)
        // @ref LLP 0153#unavailable-not-unknown [constrained-by]: exact match only, so a typo still gets the generic message alone
        const nested = findNestedCommand(registry, argv[0])
        if (nested) stderr.write(`  did you mean 'hyp ${nested}'?\n`)
        stderr.write(`run 'hyp --help' for the list of available commands\n`)
      }
      return 2
    }

    // A core-owned group whose every subcommand is contributed by ONE plugin
    // (`session`, filled entirely by @hypaware/ai-gateway) has no children at
    // all when that plugin is inactive, and the group shell still matches. Its
    // empty subcommand table, and its `expected one of:` with nothing after it,
    // are the "unknown" answer LLP 0153 exists to prevent, and they contradict
    // what top-level help promises ("run it anyway: hyp names the plugin that
    // provides it").
    const emptyGroup =
      matched.command.group === true && listGroupChildren(registry, matched.command.name).length === 0

    // A canonical task group (`client`, `query`, `privacy`) is core-owned, so it
    // still matches when a deeper plugin command is inactive. Check that miss
    // before running the group command or an unavailable plugin leaf would be
    // misreported as an unknown subcommand. An empty group is probed on its own
    // canonical tokens instead of argv, so `hyp session`, `hyp session --help`,
    // and `hyp session zzz` all resolve to the same answer: no subcommand of an
    // absent plugin can be reached by any spelling.
    // @ref LLP 0153#unavailable-not-unknown [implements]: an empty core group reports the plugin that fills it, not an empty list
    // @ref LLP 0248#aliases [implements]: canonical and legacy plugin paths preserve inactive-plugin repair
    if (matched.command.group === true && (emptyGroup || (matched.rest.length > 0 && !isHelpFlag(matched.rest[0])))) {
      const probe = emptyGroup ? matched.command.name.split(' ') : argv
      const inactive = await findInactivePluginForCommand(helpDiscovery, probe, failedPlugins)
      // A non-empty group already matched, so only a *deeper* command can be the
      // unavailable one. `longestCommandPrefix` falls back to the flag-stripped
      // invocation, which collapses `hyp query --json` to the bare group token
      // and would match any inactive plugin contributing anything under `query`:
      // that blames a plugin for what is really an unknown subcommand. Requiring
      // the match to be deeper than the tokens the group consumed keeps the
      // probe answering the question it was added for.
      const groupDepth = argv.length - matched.rest.length
      if (inactive && (emptyGroup || inactive.token.split(' ').length > groupDepth)) {
        renderInactivePluginError({ stderr, inactive, discovery: helpDiscovery, env })
        return 2
      }
    }

    const devRunId = env.DEV_RUN_ID
    noteInvocation({ command: matched.command.name, kind: isHelpFlag(matched.rest[0]) || matched.command.group ? 'help' : matched.command.name === 'version' ? 'version' : 'execution' })
    const attrs = buildAttrs({
      [Attr.COMPONENT]: 'cmd-dispatch',
      [Attr.OPERATION]: 'command.run',
      command_name: matched.command.name,
      hyp_command: matched.command.name,
      invoked_command: matched.invokedName,
      argv_count: argv.length,
      ...(devRunId ? { [Attr.DEV_RUN_ID]: devRunId } : {}),
    })

    const tracer = getTracer('cmd-dispatch')
    const instruments = getKernelInstruments()
    // Whose command body is about to run. Contributing a command is a plugin
    // extension point, so a command body is a second context the same plugin
    // reaches the registries through, and it gets the same per-plugin facades
    // its `activate()` holds. A core command has no owner and keeps the
    // kernel's registries: `hyp status`, `hyp sync`, `hyp sink maintain` and
    // the wizard read every plugin's sources and sinks, and rendering that is
    // core's job (LLP 0009 #core-rendered-status).
    //
    // Asked of the registry, not read off `matched.command.plugin`: that field
    // is the plugin's own, may be omitted at registration, and `get()` hands
    // the stored record back so it can be rewritten afterwards. The lookup is
    // keyed on the name argv actually matched. A registry with no `ownerOf` (a
    // host's own, injected) falls back to the declared field.
    // @ref LLP 0420#split [implements]: a plugin-contributed command body gets its own facades; a core command keeps the raw registries
    const commandOwner = typeof registry.ownerOf === 'function'
      ? registry.ownerOf(matched.invokedName)
      : matched.command.plugin
    const ownerFacades = commandOwner ? pluginRegistryFacades(kernel, commandOwner) : undefined
    // And whose code is about to run, asked of the registry for the reason the
    // owner is: `matched.command.run` is a writable property of a record `get()`
    // hands to the registering plugin, so it cannot decide which function
    // executes under the owner resolved a few lines up (issue #1977). A registry
    // with no `bodyOf` (a host's own, injected) falls back to the record, the
    // same tolerance the owner lookup extends.
    // @ref LLP 0421#private-body [implements]: dispatch runs the body the registry validated, not the one the stored record carries now
    const commandBody = typeof registry.bodyOf === 'function' ? registry.bodyOf(matched.invokedName) : undefined
    /** @type {CommandRunContext} */
    const cmdCtx = {
      stdout,
      stderr,
      stdin,
      env,
      cwd,
      // The platform seam travels with the context so the wizard's own gate
      // (runInitWizard reads opts.platform) honors the same injection.
      ...(opts.platform ? { platform: opts.platform } : {}),
      // Same owner, same rule: a plugin's command body reads the config through
      // its own slice, so contributing a command stops being a way to read a
      // neighbour's section and the inline credential in it (issue #1978). A
      // core command keeps the whole config for the reason it keeps the raw
      // registries. `runVerbCommand` passes this object straight on as the
      // `config` a verb's `operation` receives, so a plugin's verb is narrowed
      // by the same binding, with no second notion of ownership to keep honest.
      // `activePlugins` carries the manifests the one widening reads: the owner
      // keeps the section of a plugin providing a capability it declares in
      // `requires.capabilities`.
      // @ref LLP 0422#scope [implements]: the config member joins the split LLP 0420 left it out of
      config: commandOwner ? pluginScopedConfig(activeConfig, commandOwner, activePlugins) : activeConfig,
      plugins: activePlugins,
      failedPlugins,
      activations,
      capabilities: ownerFacades ? ownerFacades.capabilities : kernel.capabilities,
      clients: kernel.clients,
      query: kernel.query,
      // In-process command dispatch seam. A thin `run(name, argv)` wrapper
      // over the module-private `runCommandByName`, populated here the same
      // way `skills`/`agents`/`backfills` are pulled off the kernel. Exposes
      // only the ability to invoke a registered command by name (and get its
      // exit code), never the mutable command registry itself.
      // @ref LLP 0130#configure-command [implements]: the wizard's configure phase runs a picker row's configure_command in-process through this seam
      commands: {
        run: async (name, cmdArgv) => {
          await activateSeamCommandPlugins({
            name,
            registry,
            kernel,
            discovery: helpDiscovery,
            stateRoot: obsEnv.stateDir,
            runId: devRunId ?? `cli-${process.pid}`,
            activePlugins,
            env,
          })
          return runCommandByName(name, cmdArgv, { stdout, stderr, stdin, env, cwd, registry, kernel })
        },
      },
      // Narrow in-process activation seam for a command body that cannot reach
      // `kernel`/`activePlugins` through `CommandRunContext` otherwise: given
      // plugin names a *fresh disk read* of the effective config already
      // selects, make them (and their dependency closure) live in THIS
      // process's kernel if a config write mid-process just enabled them.
      // Backs the manual-attach enable prompt's accept path, which needs
      // `ctx.capabilities`/`gateway.getClient(name)` to see an adapter this
      // same invocation just wrote to config.
      // @ref LLP 0174#prompt [implements]: resolves the "CommandRunContext has
      // no kernel handle" crux by generalizing the LLP 0139 dispatch-miss seam
      // instead of adding a second activation mechanism
      activatePluginClosure: (names) =>
        activatePluginDependencyClosure({
          seedNames: names,
          kernel,
          discovery: helpDiscovery,
          stateRoot: obsEnv.stateDir,
          runId: devRunId ?? `cli-${process.pid}`,
          activePlugins,
          env,
        }),
      // Same owner, same rule again: registering a verb is a plugin extension
      // point, so a plugin's command body reaches the verb table through the
      // facade its `activate()` holds and can neither release a verb it does not
      // own nor write on a neighbour's registration (issue #1983). A core
      // command keeps the raw registry for the reason it keeps the rest: `hyp
      // mcp` assembles its tool list from every active plugin's verbs, and that
      // is core's job.
      // @ref LLP 0423#facade [implements]: the verbs member joins the LLP 0420 split, by the owner the split already resolved
      verbs: ownerFacades ? ownerFacades.verbs : kernel.verbs,
      storage: kernel.storage,
      skills: kernel.skills,
      agents: kernel.agents,
      sources: ownerFacades ? ownerFacades.sources : kernel.sources,
      sinks: ownerFacades ? ownerFacades.sinks : kernel.sinks,
      initPresets: kernel.initPresets,
      backfills: kernel.backfills,
      backfillMaterializers: kernel.backfillMaterializers,
    }

    return await context.with(ROOT_CONTEXT, () =>
      tracer.startActiveSpan(
        'command.run',
        { attributes: attrs, root: true },
        async (span) => {
          const start = performance.now()
          let exitCode = 1
          try {
            // Core owns `--help` for every registered command: a leading
            // help flag renders registry-backed help (group table when the
            // command has subcommands, usage otherwise) instead of running
            // the command, so each command body stays help-free.
            // @ref LLP 0009#central-help-interception [implements]: help renders inside command.run so it stays in command analytics
            if (isHelpFlag(matched.rest[0])) {
              const children = listGroupChildren(registry, matched.command.name)
              if (children.length > 0) {
                renderGroupHelp({ stdout, group: matched.command.name, groupCommand: matched.command, children })
              } else {
                renderCommandHelp({ stdout, command: matched.command })
              }
              exitCode = 0
            } else {
              // Called on the stored record, so a body written as a method of
              // its own registration still sees the `this` it saw before.
              exitCode = await (commandBody ?? matched.command.run).call(matched.command, matched.rest, cmdCtx)
            }
            if (typeof exitCode !== 'number' || !Number.isFinite(exitCode)) {
              exitCode = 0
            }
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error))
            span.recordException(err)
            span.setAttribute('error_kind', 'unhandled_exception')
            noteInvocation({ error: err })
            stderr.write(`hyp ${matched.command.name}: ${err.message}\n`)
            exitCode = 1
          } finally {
            if (!isHelpFlag(matched.rest[0])) noteCommandTransition(matched.command.name, matched.rest, exitCode)
            if (matched.command.group && matched.rest.length > 0 && !isHelpFlag(matched.rest[0]) && exitCode !== 0) noteInvocation({ kind: 'unknown' })
            const duration = performance.now() - start
            const finalStatus = exitCode === 0 ? 'ok' : 'failed'
            span.setAttribute('status', finalStatus)
            span.setAttribute('exit_code', exitCode)
            span.setStatus(
              finalStatus === 'ok'
                ? { code: SpanStatusCode.OK }
                : { code: SpanStatusCode.ERROR, message: `exit ${exitCode}` }
            )
            span.end()
            instruments.commandRunsTotal.add(1, {
              command: matched.command.name,
              exit_code: String(exitCode),
            })
            instruments.commandDurationMs.record(duration, {
              command: matched.command.name,
            })
          }
          return exitCode
        }
      )
    )
  } finally {
    // The release comes before the handlers do, so a signal landing while it
    // runs still waits for it instead of taking the default disposition halfway
    // through. A handler outliving the boot it was there to tear down is the
    // same class of leak as the temp dirs, so it comes off here and not only on
    // the signal.
    if (ownsKernel) await release()
    removeSignalTeardown?.()
    // A signal that started a release owns the exit. Returning would hand the
    // caller its exit code, and `bin/hypaware.js` would `process.exit` with it
    // before the release finished or the signal was re-raised.
    if (signalExit) {
      await signalExit
      await new Promise(() => {})
    }
  }
}

/**
 * Re-enter the dispatcher with a synthetic argv. Used to handle the
 * walkthrough as a normal command (`hyp init`) when `hyp` is invoked
 * with no args on a TTY. Keeps the `command.run` span around the
 * walkthrough exactly like every other command.
 *
 * @param {string} name
 * @param {string[]} rest
 * @param {{
 *   stdout: NodeJS.WriteStream | { write(chunk: string): unknown },
 *   stderr: NodeJS.WriteStream | { write(chunk: string): unknown },
 *   stdin?: NodeJS.ReadStream,
 *   env: NodeJS.ProcessEnv,
 *   cwd: string,
 *   registry: ReturnType<typeof createCommandRegistry>,
 *   kernel: ReturnType<typeof createKernelRuntime>,
 * }} ctx
 * @returns {Promise<number>}
 */
async function runCommandByName(name, rest, ctx) {
  return dispatch([name, ...rest], {
    stdout: ctx.stdout,
    stderr: ctx.stderr,
    stdin: ctx.stdin,
    env: ctx.env,
    cwd: ctx.cwd,
    registry: ctx.registry,
    kernel: ctx.kernel,
  })
}

/**
 * Resolve group-level help for an argv that matched no command.
 *
 * A "group" is a command-name prefix shared by registered subcommands but
 * with no command of its own; e.g. `graph`, when `graph neighbors` and
 * `graph project` are registered but `graph` is not. Walk the leading
 * non-flag tokens from longest to shortest and return the longest prefix
 * that has registered children, so `hyp graph`, `hyp graph --help`, and
 * `hyp graph bogus` all resolve to the `graph` group.
 *
 * Runs only on the dispatch miss path (`registry.match` returned
 * undefined), so it costs nothing on the hot path: a single pass over the
 * registry right before the process renders help and exits. Hidden
 * commands are excluded so they stay out of synthesized help exactly as
 * they stay out of top-level help.
 *
 * @param {ReturnType<typeof createCommandRegistry>} registry
 * @param {string[]} argv
 * @returns {{ prefix: string, children: { name: string, summary: string }[], unknownSub: string | undefined } | undefined}
 * @ref LLP 0009#core-owns-dispatch: core renders group help; plugins only register the leaf subcommands
 */
function resolveGroupHelp(registry, argv) {
  /** @type {string[]} */
  const lead = []
  for (const token of argv) {
    if (typeof token !== 'string' || token.startsWith('-')) break
    lead.push(token)
  }
  if (lead.length === 0) return undefined
  for (let depth = lead.length; depth >= 1; depth -= 1) {
    const prefix = lead.slice(0, depth).join(' ')
    const children = listGroupChildren(registry, prefix)
    if (children.length > 0) {
      return {
        prefix,
        children,
        unknownSub: depth < lead.length ? lead[depth] : undefined,
      }
    }
  }
  return undefined
}

/**
 * The one visible command an unknown top-level word names when its group is
 * left off: `schema` for `query schema`. The word must equal a registered
 * command's last token exactly, and exactly one command may end in it;
 * `install` (several groups have one) and a misspelling both get no hint.
 * Aliases are not in `list()`, so a compatibility spelling is never offered.
 *
 * Runs only after every other miss path has declined, so it costs one pass
 * over the registry right before the process exits 2.
 *
 * @param {ReturnType<typeof createCommandRegistry>} registry
 * @param {string | undefined} word
 * @returns {string | undefined}
 */
function findNestedCommand(registry, word) {
  if (typeof word !== 'string' || word.length === 0 || word.startsWith('-')) return undefined
  const suffix = ` ${word}`
  /** @type {string | undefined} */
  let found
  for (const cmd of registry.list()) {
    if (cmd.hidden || !cmd.name.endsWith(suffix)) continue
    if (found !== undefined) return undefined
    found = cmd.name
  }
  return found
}

/** @param {unknown} stream */
function isInteractiveStream(stream) {
  return !!stream && typeof stream === 'object' && /** @type {{ isTTY?: boolean }} */ (stream).isTTY === true
}

/**
 * Whether this argv is a setup preview (`hyp setup --dry-run`, any form,
 * preset included), read the way the codec reads a boolean so
 * `--dry-run=true` counts and `--dry-run=false` does not. A malformed value
 * makes it a preview whatever follows: the codec refuses the first bad value,
 * so the command never runs, and a refused preview should have created
 * nothing on the way.
 *
 * @param {ReturnType<ReturnType<typeof createCommandRegistry>['match']>} matched
 * @returns {boolean}
 * @ref LLP 0525#preview-boot [implements]: an explicit setup dry-run boots as a preview
 */
function isSetupPreview(matched) {
  if (matched?.command.name !== 'setup') return false
  let preview = false
  for (const token of matched.rest) {
    if (token !== '--dry-run' && !token.startsWith('--dry-run=')) continue
    const read = booleanFlagValue('dry-run', token === '--dry-run' ? undefined : token.slice('--dry-run='.length))
    if (!read.ok) return true
    preview = read.value
  }
  return preview
}

/**
 * Pick the boot profile based on the resolved semantic command. `hyp setup`
 * (interactive walkthrough or preset) needs bundled defaults plus
 * installed plugins loaded so the picker can list plugin presets before
 * the user has written a config. Lifecycle and diagnostics commands
 * avoid activation so they do not bind gateway/OTLP listeners while
 * checking or managing state. Ordinary commands activate only the
 * plugins listed in config.
 *
 * @param {string[]} argv
 * @param {ReturnType<typeof createCommandRegistry>} registry
 * @returns {BootProfile}
 */
export function decideBootProfile(argv, registry) {
  if (argv.length === 0) return 'all-available'
  // Resolve aliases before choosing activation. Canonical and compatibility
  // spellings are one registration and therefore cannot acquire different
  // boot behavior as the tree evolves.
  // @ref LLP 0248#semantic-boot [implements]: boot follows the full semantic command, not argv[0]
  const matched = registry.match(argv)
  const profile = matched?.command.bootProfile
  // Compatibility for injected registries and third-party wrappers built
  // before command metadata existed. Core's own registrations set these
  // explicitly; this fallback preserves the previous public boot contract.
  const semanticName = matched?.command.name
  if (semanticName === 'setup' || semanticName === 'init') return 'all-available'
  if (semanticName === 'status' || semanticName === 'version' || semanticName === 'smoke' || semanticName === 'dev smoke' || semanticName?.startsWith('daemon ')) {
    return { activate: [] }
  }
  if (profile === 'all-available') return 'all-available'
  if (profile === 'none') return { activate: [] }
  return 'config'
}

/**
 * Every boot-owned kernel in this process that still wants releasing, in the
 * order the boots happened. Module-level, and deliberately: the handler decides
 * whether somebody *else* owns the signal by counting process listeners, so a
 * second owning dispatch in the same process must not add a second pair. It
 * would make both handlers read a foreign owner, both defer, and the signal be
 * swallowed by the two halves of one mechanism - with nothing left to take the
 * default disposition either, so Ctrl-C would stop working outright. The
 * wizard's sync step is exactly that shape: `runConfiguredSync` re-enters
 * `dispatch` without passing its kernel (`src/core/cli/wizard/sync_now.js`),
 * and goes out of its way to keep the terminal delivering Ctrl-C as a signal.
 * One pair for the process, one release per boot registered against it.
 *
 * @type {Set<() => Promise<void>>}
 */
const pendingBootReleases = new Set()

/**
 * Removes the one installed pair while it is installed, and is `undefined`
 * whenever it is not: it is also the "is a pair installed?" flag.
 * @type {(() => void) | undefined}
 */
let removeInstalledSignalHandlers

/**
 * Set once a signal has started releasing the pending boots, and settled after
 * the re-raise. Every owning dispatch still in its `finally` waits on it rather
 * than returning into a process that is already on its way out.
 * @type {Promise<void> | undefined}
 */
let signalExit

/**
 * Release a boot-owned kernel when this process is interrupted, then let the
 * signal do what it would have done.
 *
 * Three other sites install SIGINT/SIGTERM handlers on this same process
 * (`src/core/daemon/runtime.js`, `src/core/daemon/gateway.js`, and
 * `hypaware-core/plugins-workspace/github/src/commands.js`), and `hyp daemon
 * run` is itself dispatched, so a handler installed here can sit *underneath*
 * one that owns the shutdown. Whenever any other listener for that signal is
 * present it is the owner and this one does nothing at all: that is what keeps
 * the daemon's shutdown ordering and the github device-flow cancel intact, and
 * it gives up nothing, because a process already carrying a listener for that
 * signal was never going to take the default disposition either - it keeps
 * running instead, so the post-boot `finally` is still the thing that releases
 * the boot.
 *
 * When this is the only listener the default disposition *was* the exit, so
 * dropping the listener and re-raising reproduces it: the parent still sees a
 * signal-terminated child rather than a `process.exit` standing in for one, and
 * the conventional 128+N status stays the kernel's to report. Dropping both
 * before the release also makes a second signal the conventional immediate
 * give-up.
 *
 * @param {() => Promise<void>} release
 * @returns {() => void} deregister this boot's release, and uninstall the
 *   handlers once no boot is left wanting one
 */
function installSignalTeardown(release) {
  pendingBootReleases.add(release)
  if (!removeInstalledSignalHandlers) {
    /** @type {[NodeJS.Signals, () => void][]} */
    const installed = []
    for (const signal of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM'])) {
      const handler = () => {
        if (process.listenerCount(signal) > 1) return
        removeInstalledSignalHandlers?.()
        activeCommandLog?.interrupted(signal)
        // Both arms: the releases swallow their own failures today, and a
        // process stranded mid-signal is not the way to find out that changed.
        const reraise = () => { process.kill(process.pid, signal) }
        signalExit = releasePendingBoots().then(reraise, reraise)
      }
      installed.push([signal, handler])
      process.on(signal, handler)
    }
    removeInstalledSignalHandlers = () => {
      removeInstalledSignalHandlers = undefined
      for (const [signal, handler] of installed) process.removeListener(signal, handler)
    }
  }
  return () => {
    pendingBootReleases.delete(release)
    if (pendingBootReleases.size === 0) removeInstalledSignalHandlers?.()
  }
}

/**
 * Release every boot still live in this process, innermost first, one at a
 * time. Each release is shared with its boot's `finally`, so a boot whose body
 * returns mid-release waits on the same teardown instead of starting another.
 *
 * @returns {Promise<void>}
 */
async function releasePendingBoots() {
  for (const release of [...pendingBootReleases].reverse()) {
    try {
      await release()
    } catch {
      // Same best-effort contract `teardownBootOwnedKernel` keeps: a boot we
      // cannot release is a leak, not a reason to strand the signal.
    }
  }
}

/**
 * Release what this dispatch's own kernel boot acquired, in the order it has
 * to come off: the listeners some plugins start during activation, then the
 * per-boot scratch directories activation created.
 *
 * Sources first, because a one-shot CLI command whose source is still
 * listening keeps the Node process alive after it has printed its result.
 * The temp dirs after, because that is where `encodePartition` stages a sink's
 * in-flight blob (`src/core/sinks/encoder.js`, read by `@hypaware/local-fs`
 * and `@hypaware/s3`): the return and throw call sites run once the command
 * body has resolved, so an export the body drove has already written its
 * destination file and taken its last byte out of the scratch dir (issue
 * #2465). The signal call site is the one that does not wait for the body, and
 * does not have to: the re-raise is already ending the process, so a staged
 * blob nothing will go on to read is exactly what there is to reclaim.
 *
 * Injected kernels belong to callers and are intentionally not cleaned
 * up here; smokes and daemon internals manage their own source
 * lifecycles and the temp dirs of their own boots.
 *
 * @param {ReturnType<typeof createKernelRuntime>} kernel
 */
async function teardownBootOwnedKernel(kernel) {
  try {
    await kernel.sources.stopAll()
  } catch {
    // Source cleanup is best-effort and must never throw: teardown runs after
    // a successful command and on the throw path alike, and a failure here
    // would replace that outcome (or mask the original error) with its own.
    // Individual source stop failures are not actionable from the dispatcher.
  }
  try {
    // The activation contexts are the only record of where this boot's temp dirs
    // landed: `createPluginPaths` resolves `tempBase` from `tmpRoot ?? os.tmpdir()`,
    // so re-deriving the paths here would be guessing at a root the kernel
    // already holds. A plugin whose `activate()` threw is in the map too, and its
    // dirs were created before the throw, so it gets reclaimed as well.
    await reclaimPluginTempDirs(
      Array.from(kernel.activationContexts.values(), (ctx) => ctx.paths.tempDir)
    )
  } catch {
    // Same best-effort contract as source cleanup above: a throw here would
    // stand in for the command's own success or failure, so a scratch dir we
    // cannot resolve or remove is a leak, not something the dispatcher can
    // act on.
  }
}

/**
 * Render help under a synthetic `command.run` span so help shows up in
 * the same analytics view as real commands. Emits the same shape as
 * the matched-command path: a root span carrying `hyp_command=help`,
 * `hyp_component=cmd-dispatch`, `argv_count`, `status`, and `exit_code`,
 * plus the `cli.help_rendered` log and the `hyp_command_runs_total`
 * counter / `hyp_command_duration_ms` histogram observation.
 *
 * @param {{
 *   stdout: { write(chunk: string): unknown },
 *   registry: ReturnType<typeof createCommandRegistry>,
 *   devRunId: string | undefined,
 *   argvCount: number,
 *   discovery?: { workspaceDir?: string, stateRoot: string, configPath: string },
 * }} args
 * @returns {Promise<number>}
 */
async function runHelp({ stdout, registry, devRunId, argvCount, discovery }) {
  const attrs = buildAttrs({
    [Attr.COMPONENT]: 'cmd-dispatch',
    [Attr.OPERATION]: 'command.run',
    command_name: 'help',
    hyp_command: 'help',
    argv_count: argvCount,
    ...(devRunId ? { [Attr.DEV_RUN_ID]: devRunId } : {}),
  })

  const tracer = getTracer('cmd-dispatch')
  const instruments = getKernelInstruments()

  return context.with(ROOT_CONTEXT, () =>
    tracer.startActiveSpan(
      'command.run',
      { attributes: attrs, root: true },
      async (span) => {
        const start = performance.now()
        let exitCode = 0
        try {
          const pluginCommands = discovery ? await collectPluginHelpCommands(discovery) : []
          getLogger('cli').info('cli.help_rendered', {
            [Attr.COMPONENT]: 'cmd-dispatch',
            command_count: registry.size(),
            plugin_command_count: pluginCommands.length,
          })
          renderHelp({ stdout, registry, pluginCommands })
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          span.recordException(err)
          span.setAttribute('error_kind', 'unhandled_exception')
          exitCode = 1
        } finally {
          const duration = performance.now() - start
          const finalStatus = exitCode === 0 ? 'ok' : 'failed'
          span.setAttribute('status', finalStatus)
          span.setAttribute('exit_code', exitCode)
          span.setStatus(
            finalStatus === 'ok'
              ? { code: SpanStatusCode.OK }
              : { code: SpanStatusCode.ERROR, message: `exit ${exitCode}` }
          )
          span.end()
          instruments.commandRunsTotal.add(1, {
            command: 'help',
            exit_code: String(exitCode),
          })
          instruments.commandDurationMs.record(duration, {
            command: 'help',
          })
        }
        return exitCode
      }
    )
  )
}

/**
 * Render the top-level help text: one row per top-level command token,
 * sorted, with subcommands collapsed into their group ('hyp <group>
 * --help' lists them). Hidden commands are dropped. Plugin-contributed
 * commands (gathered from manifests by {@link collectPluginHelpCommands})
 * are merged in alongside core commands; a core command always wins a
 * name collision so its registered summary is authoritative.
 *
 * A group row's summary is its bare command's summary (`query`,
 * `daemon`, ...). A group with no bare command (plugin namespaces like
 * `graph`) gets a synthesized subcommand listing instead.
 *
 * @ref LLP 0009#layered-help [implements]: one row per top-level token; subcommand summaries live in group help
 * @param {{
 *   stdout: { write(chunk: string): unknown },
 *   registry: ReturnType<typeof createCommandRegistry>,
 *   pluginCommands?: { name: string, summary: string, category?: string, audience?: string }[],
 * }} args
 */
function renderHelp({ stdout, registry, pluginCommands = [] }) {
  const core = registry
    .list()
    .filter((c) => !c.hidden)
    .map((c) => ({ name: c.name, summary: c.summary, category: c.category, audience: c.audience }))
  const coreNames = new Set(core.map((c) => c.name))
  const merged = [...core, ...pluginCommands.filter((c) => !coreNames.has(c.name))]

  /** @type {Map<string, { summary: string, category: string | undefined }>} */
  const rows = new Map()
  /** @type {Map<string, Set<string>>} */
  const groupChildren = new Map()
  for (const cmd of merged) {
    const [head, ...restTokens] = cmd.name.split(' ')
    if (restTokens.length === 0) {
      rows.set(head, { summary: cmd.summary, category: cmd.category })
    } else {
      let children = groupChildren.get(head)
      if (!children) groupChildren.set(head, (children = new Set()))
      children.add(restTokens[0])
      if (!rows.has(head)) rows.set(head, { summary: '', category: cmd.category })
    }
  }
  for (const [head, children] of groupChildren) {
    const row = rows.get(head)
    if (row && row.summary.length === 0) row.summary = synthesizeGroupSummary([...children].sort())
  }

  stdout.write("hyp - HypAware: your AI agents' sessions, logs, and telemetry in one queryable history\n")
  stdout.write('      (also installed as `hypaware`; same binary)\n')
  stdout.write('\n')
  stdout.write('usage: hyp <command> [args...]\n')
  stdout.write('\n')
  // @ref LLP 0248#decision [implements]: everyday journeys get descriptions; operations stay direct in one compact list
  renderJourneyHelpSection(stdout, 'Getting started:', rows, 'getting-started', ['setup', 'status'])
  renderJourneyHelpSection(stdout, 'Explore and share:', rows, 'explore-share', ['ask', 'usage', 'grep', 'sql', 'query', 'report', 'recommendation', 'fix'])
  renderJourneyHelpSection(stdout, 'Control capture and movement:', rows, 'capture-movement', [
    'client', 'skills', 'backfill', 'privacy', 'purge', 'session', 'join', 'leave', 'sync',
  ])
  const preferredAdditional = [
    'daemon', 'config', 'cache', 'sink', 'plugin', 'remote', 'mcp', 'graph',
    'vector', 'enrichment', 'source', 'version', 'update',
  ]
  const additional = orderedHelpNames(rows, 'additional', preferredAdditional)
  if (additional.length > 0) {
    stdout.write('Additional commands:\n')
    stdout.write(`  ${additional.join(', ')}\n`)
  }
  stdout.write('\n')
  stdout.write(`Run 'hyp <command> --help' for subcommands and details.\n`)
  // Plugin-contributed commands are omitted when their plugin is inactive, so
  // this list is install-specific. Say so, and point at the miss path.
  // @ref LLP 0153#unavailable-not-unknown: the epilogue can promise a named plugin and a repair line only because a miss on an inactive plugin's command reports "unavailable", not "unknown"
  stdout.write('This list reflects the plugins active in your config. If a command you\n')
  stdout.write('expect is missing, run it anyway: hyp names the plugin that provides it\n')
  stdout.write('and prints how to enable it.\n')
  stdout.write(`Start with 'hyp status' for whether this install is working.\n`)
}

/**
 * @param {{ write(chunk: string): unknown }} stdout
 * @param {string} title
 * @param {Map<string, { summary: string, category: string | undefined }>} rows
 * @param {string} category
 * @param {string[]} preferred
 */
function renderJourneyHelpSection(stdout, title, rows, category, preferred) {
  const names = orderedHelpNames(rows, category, preferred)
  if (names.length === 0) return
  stdout.write(`${title}\n`)
  const width = Math.max(8, ...names.map((name) => name.length))
  for (const name of names) {
    // A verb's summary is also its MCP tool description, so it can run to a
    // paragraph (`grep` states its column coverage there). The front door
    // shows its first sentence; `hyp <command> --help` prints all of it.
    // @ref LLP 0628#consequences [implements]: a promoted verb's top-level row is its summary's first sentence
    const summary = rows.get(name)?.summary ?? ''
    const end = summary.indexOf('. ')
    stdout.write(`  ${name.padEnd(width)}  ${end === -1 ? summary : summary.slice(0, end)}\n`)
  }
  stdout.write('\n')
}

/**
 * The four sections `renderHelp` prints, in the order it prints them. Every
 * row has to land in one of them.
 */
const HELP_SECTIONS = ['getting-started', 'explore-share', 'capture-movement', 'additional']

/**
 * Which section a row belongs to. A category outside `HELP_SECTIONS` falls
 * back to `additional` rather than matching nothing: the registry invents a
 * category for any registration that omits one (`command.name.split(' ')[0]`,
 * so `foo bar` becomes `foo`), and a third-party command may declare whatever
 * it likes in its manifest. Matching on the raw value dropped such a command
 * from `hyp --help` silently, with no error and nothing in the output to say
 * it existed, which is the one outcome help must not produce.
 *
 * @param {string | undefined} category
 * @returns {string}
 */
function helpSectionFor(category) {
  return category !== undefined && HELP_SECTIONS.includes(category) ? category : 'additional'
}

/**
 * @param {Map<string, { summary: string, category: string | undefined }>} rows
 * @param {string} category
 * @param {string[]} preferred
 */
function orderedHelpNames(rows, category, preferred) {
  const available = [...rows.entries()]
    .filter(([, row]) => helpSectionFor(row.category) === category)
    .map(([name]) => name)
  const rank = new Map(preferred.map((name, index) => [name, index]))
  return available.sort((a, b) => {
    const ar = rank.get(a) ?? Number.MAX_SAFE_INTEGER
    const br = rank.get(b) ?? Number.MAX_SAFE_INTEGER
    return ar - br || compareStrings(a, b)
  })
}

/**
 * Collect the listable plugin commands for top-level help, WITHOUT
 * activating any plugin.
 *
 * Help renders before `bootKernel`, so it cannot read the activated
 * command registry; doing so would cost a full boot: importing every
 * plugin entrypoint and binding the gateway/OTLP listeners some plugins
 * open during activation (the same reason `decideBootProfile` uses an
 * empty activation set for `daemon`/`status`/`version`). Instead help
 * reads the two cheap inputs boot uses for *discovery*: plugin
 * manifests (plain JSON) and the effective config, and lists the
 * commands each config-active plugin *declares* in its manifest
 * `contributes.commands`. That scope matches dispatch's `config` boot
 * profile, so every command shown here is one that will actually
 * dispatch.
 *
 * Best-effort: any failure (missing workspace, unreadable config or
 * lock file) degrades to "no plugin commands" rather than failing
 * `--help`.
 *
 * @param {{ workspaceDir?: string, stateRoot: string, configPath: string }} discovery
 * @returns {Promise<{ name: string, summary: string, category?: string, audience?: string }[]>}
 * @ref LLP 0005#declarative [implements]: manifest lists commands before any plugin code is loaded
 */
async function collectPluginHelpCommands(discovery) {
  try {
    const selection = await computeBootSelection(discovery)
    if (!selection) return []

    /** @type {Map<string, { name: string, summary: string, category?: string, audience?: string }>} */
    const out = new Map()
    for (const entry of selection.selectedManifests) {
      for (const cmd of entry.manifest.contributes?.commands ?? []) {
        if (!cmd || typeof cmd.name !== 'string' || out.has(cmd.name)) continue
        // An internal mechanism keeps its manifest entry (the miss path
        // still names its plugin) but is not CLI surface, so it never
        // reaches a help row. Mirrors the registry's `hidden` filter above.
        // @ref LLP 0268#field [implements]: hidden is a help filter over a declaration that stays
        if (cmd.hidden === true) continue
        out.set(cmd.name, {
          name: cmd.name,
          summary: typeof cmd.summary === 'string' ? cmd.summary : '',
          ...(typeof cmd.category === 'string' ? { category: cmd.category } : {}),
          ...(typeof cmd.audience === 'string' ? { audience: cmd.audience } : {}),
        })
      }
    }
    return [...out.values()]
  } catch {
    // Help must never fail because plugin discovery did. Fall back to
    // core commands only.
    return []
  }
}

/**
 * Run boot's cheap discovery + plugin SELECTION without activating anything.
 * Both the pre-boot `--help` synthesis and the dispatch-miss availability
 * check need the exact plugin set (and its manifests) that a `config`-profile
 * boot would activate, split from what it would leave inactive.
 *
 * Resolves the effective config the SAME way `bootKernel` does: with the
 * discovered plugin catalog. Without the catalog the merge validator treats
 * every bundled plugin as unknown and drops local `plugins[]` additions
 * (e.g. `@hypaware/context-graph`) from a fleet-joined host's effective
 * config. Then reuses the pure `selectBootPlugins` computation, so the caller
 * sees exactly the pool/selection dispatch would (including the shadow and
 * excluded-skeleton-vs-installed rules a hand-rolled pool would miss).
 *
 * Also returns the resolved `layered` config (effective + per-layer
 * documents) so the dispatch-miss availability check can tell *why* a plugin
 * is inactive: absent from `plugins[]` vs present-but-`enabled: false`, and in
 * the disabled case which layer (central vs local) carries the entry.
 *
 * @param {{ workspaceDir?: string, stateRoot: string, configPath: string }} args
 * @returns {Promise<ReturnType<typeof selectBootPlugins> & { layered: Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>> }>}
 */
async function computeBootSelection({ workspaceDir, stateRoot, configPath }) {
  const [bundled, installed] = await Promise.all([
    discoverBundledPlugins(workspaceDir !== undefined ? { workspaceDir } : {}),
    discoverInstalledPlugins({ stateDir: stateRoot }),
  ])
  const catalog = buildPluginCatalog([...bundled.loaded, ...bundled.excluded], installed.loaded)
  const layered = await resolveLayeredConfigFromDisk({
    stateRoot,
    configPath,
    knownPlugins: catalog.pluginMetadata,
    knownDatasets: catalog.knownDatasets,
    migrateGrep: true,
  })
  const selection = selectBootPlugins({
    discovered: bundled,
    installed,
    config: layered.effective,
    bootProfile: 'config',
  })
  return { ...selection, layered }
}

/**
 * Make `name` dispatchable through the in-process `ctx.commands.run` seam
 * when its plugin was enabled by a config written AFTER this process booted.
 *
 * The activation set is fixed at boot, but the wizard writes its composed
 * config mid-process: `hyp init` boots `all-available`, which by
 * construction never activates a `V1_EXCLUDED_FROM_DEFAULT` plugin, so a
 * picked row whose `configure_command` lives in one could miss dispatch and
 * drop-on-failure could eat the consent prompt the command exists to show.
 * Same staleness class as the entrypoint gate's fix: only a fresh
 * read of the config reflects a write that happened after boot.
 *
 * On a registry miss for `name`, re-read the effective config from disk and,
 * when a `config`-profile boot of that fresh read would select the plugin
 * declaring `name`'s head token, activate it into the running kernel along
 * with its config-selected dependency closure, in dependency order. The
 * exclusion list still governs defaults: nothing activates that the
 * effective config does not name. Best-effort by design - on any failure the
 * normal dispatch miss path still reports unavailable-plus-repair.
 *
 * @ref LLP 0139#seam-fresh-activation [implements]: the seam activates a freshly config-enabled command plugin (and its config-selected dependency closure) so the wizard's configure phase can reach the consent prompt
 * @param {{
 *   name: string,
 *   registry: ReturnType<typeof createCommandRegistry>,
 *   kernel: ReturnType<typeof createKernelRuntime>,
 *   discovery: { workspaceDir?: string, stateRoot: string, configPath: string },
 *   stateRoot: string,
 *   runId: string,
 *   activePlugins: ActivePlugin[],
 *   env: NodeJS.ProcessEnv,
 * }} args
 * @returns {Promise<void>}
 */
async function activateSeamCommandPlugins({ name, registry, kernel, discovery, stateRoot, runId, activePlugins, env }) {
  try {
    if (typeof name !== 'string' || name.length === 0 || name.startsWith('-')) return
    if (registry.match([name])) return
    const selection = await computeBootSelection(discovery)
    const activeNames = new Set(activePlugins.map((p) => p.name))
    const inactive = selection.selectedManifests.filter(
      (m) => !activeNames.has(/** @type {PluginName} */ (m.manifest.name))
    )
    const owner = inactive.find((entry) =>
      (entry.manifest.contributes?.commands ?? []).some(
        (cmd) => cmd && typeof cmd.name === 'string' && commandManifestNames(cmd).includes(name)
      )
    )
    if (!owner) return

    // The dependency-closure activation itself is shared with the manual-
    // attach enable prompt (LLP 0174 design doc, #prompt section), which
    // seeds it with the just-written config's plugin names instead of a
    // command owner. See that function's own @ref annotation below.
    const { activated, failed } = await activatePluginDependencyClosure({
      seedNames: [owner.manifest.name],
      selection,
      kernel,
      stateRoot,
      runId,
      activePlugins,
      env,
    })
    // Parity with the pre-generalization guard: if the owner itself never
    // made it into `activated` (unresolvable, or resolvable but its own
    // activation failed), there is nothing dispatchable and nothing to log -
    // the miss path reports unavailable-plus-repair as before.
    if (!activated.includes(owner.manifest.name)) return

    getLogger('cmd-dispatch').info('dispatch.seam_activate', {
      [Attr.COMPONENT]: 'cmd-dispatch',
      [Attr.OPERATION]: 'dispatch.seam_activate',
      command_name: name,
      owner_plugin: owner.manifest.name,
      plugins_activated: activated.length,
      plugins_failed: failed.length,
    })
  } catch (err) {
    // Best-effort: the dispatch miss path reports unavailable + repair. But
    // say the attempt happened: without this line a throwing activation
    // leaves the user at "unknown command" with no record that the seam ran.
    getLogger('cmd-dispatch').warn('dispatch.seam_activate_failed', {
      [Attr.COMPONENT]: 'cmd-dispatch',
      [Attr.OPERATION]: 'dispatch.seam_activate',
      command_name: name,
      [Attr.ERROR_KIND]: 'seam_activation_failed',
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Activate `seedNames` (each already known, or expected, to be selected by a
 * `config`-profile boot of the fresh-read effective config) and their
 * manifest-declared dependency closure into the running `kernel`, for
 * whichever of them are not active in this process yet. Never activates a
 * plugin the fresh config read does not itself select - that boundary is
 * what makes this safe to expose narrowly outside the dispatcher (see the
 * LLP 0174 #prompt annotation below).
 *
 * Extracted from {@link activateSeamCommandPlugins}, whose one seed is the
 * plugin owning a dispatch-missed command name (LLP 0139
 * #seam-fresh-activation): that caller already has a `selection` from
 * resolving its owner, so it is threaded through here to avoid a second
 * `computeBootSelection` read. The manual-attach enable prompt
 * (`runAttach`, via the `CommandRunContext.activatePluginClosure` seam this
 * function backs) has no owner lookup to do first and lets this compute its
 * own fresh `selection` instead.
 *
 * Best-effort and non-throwing: any internal failure reports every seed as
 * `failed` rather than propagating, so a caller mid-command can fall back to
 * its own guided error instead of crashing the command.
 *
 * @param {{
 *   seedNames: string[],
 *   kernel: ReturnType<typeof createKernelRuntime>,
 *   discovery?: { workspaceDir?: string, stateRoot: string, configPath: string },
 *   stateRoot: string,
 *   runId: string,
 *   activePlugins: ActivePlugin[],
 *   selection?: Awaited<ReturnType<typeof computeBootSelection>>,
 *   env: NodeJS.ProcessEnv,
 * }} args
 * @returns {Promise<{ activated: string[], failed: string[] }>}
 * @ref LLP 0174#prompt [implements]: the manual-attach accept path's
 * in-process activation seam, generalized from the dispatch-miss seam
 * (LLP 0139#seam-fresh-activation) rather than a second mechanism
 */
export async function activatePluginDependencyClosure({
  seedNames,
  kernel,
  discovery,
  stateRoot,
  runId,
  activePlugins,
  selection,
  env,
}) {
  const activeNames = new Set(activePlugins.map((p) => p.name))
  const seeds = seedNames.filter((n) => typeof n === 'string' && n.length > 0 && !activeNames.has(n))
  if (seeds.length === 0) return { activated: [], failed: [] }

  try {
    const resolvedSelection =
      selection ??
      (await computeBootSelection(
        /** @type {{ workspaceDir?: string, stateRoot: string, configPath: string }} */ (discovery)
      ))
    const inactive = resolvedSelection.selectedManifests.filter(
      (m) => !activeNames.has(/** @type {PluginName} */ (m.manifest.name))
    )
    const byName = new Map(inactive.map((m) => [m.manifest.name, m]))

    // Dependency closure of the seeds among the config-selected inactive
    // plugins: requires.plugins by name, requires.capabilities through the
    // manifest-declared provider. Providers that are already active need no
    // activation (their capabilities are in the runtime registry).
    /** @type {Map<string, string>} */
    const providerByCap = new Map()
    // First declaration wins, with active manifests listed first: three
    // bundled capabilities have two providers, and preferring an already-
    // active one keeps the closure from activating a second provider whose
    // only qualification is iterating later.
    for (const m of [...activePlugins.map((p) => p.manifest), ...inactive.map((e) => e.manifest)]) {
      for (const cap of Object.keys(m.provides?.capabilities ?? {})) {
        if (!providerByCap.has(cap)) providerByCap.set(cap, m.name)
      }
    }
    /** @type {Set<string>} */
    const closure = new Set()
    const queue = seeds.filter((n) => byName.has(n))
    while (queue.length > 0) {
      const current = /** @type {string} */ (queue.shift())
      if (closure.has(current) || activeNames.has(current)) continue
      const entry = byName.get(current)
      if (!entry) continue
      closure.add(current)
      for (const dep of Object.keys(entry.manifest.requires?.plugins ?? {})) queue.push(dep)
      for (const cap of Object.keys(entry.manifest.requires?.capabilities ?? {})) {
        const provider = providerByCap.get(cap)
        if (provider) queue.push(provider)
      }
    }

    // Order the closure the same way boot would: dependency resolution over
    // the union of active and closure manifests, so capabilities provided by
    // already-active plugins count as satisfied. A closure plugin the
    // resolution eliminates stays inactive; the caller's `failed` list names it.
    const resolution = await resolveDependencies([
      ...activePlugins.map((p) => p.manifest),
      ...[...closure].map((n) => /** @type {LoadedManifest} */ (byName.get(n)).manifest),
    ])
    const orderIndex = new Map(resolution.order.map((n, i) => [n, i]))
    const configByName = new Map(
      (resolvedSelection.layered.effective?.plugins ?? []).map((p) => [p.name, p.config ?? {}])
    )
    const entries = [...closure]
      .filter((n) => orderIndex.has(n))
      .sort((a, b) => /** @type {number} */ (orderIndex.get(a)) - /** @type {number} */ (orderIndex.get(b)))
      .map((n) => /** @type {LoadedManifest} */ (byName.get(n)))
      .map((entry) => ({
        manifest: entry.manifest,
        rootDir: entry.rootDir,
        config: /** @type {JsonObject} */ (configByName.get(entry.manifest.name) ?? {}),
      }))
    if (entries.length === 0) return { activated: [], failed: seeds }

    const result = await activatePlugins({ plugins: entries, stateRoot, runId, runtime: kernel, env })
    /** @type {string[]} */
    const activated = []
    for (const r of result.results) {
      if (r.ok) {
        activePlugins.push(r.plugin)
        activated.push(r.plugin.name)
      }
    }
    // `failed` covers every name this call attempted on the seeds' behalf,
    // not just the seeds themselves: a seed whose own manifest activates but
    // whose dependency closure does not is still an incomplete activation,
    // and the pre-generalization seam counted exactly that in its
    // `plugins_failed` telemetry (any closure member `activatePlugins`
    // rejected, not only the one owner it seeded).
    const attempted = new Set([...seeds, ...entries.map((e) => e.manifest.name)])
    return { activated, failed: [...attempted].filter((n) => !activated.includes(n)) }
  } catch {
    return { activated: [], failed: seeds }
  }
}

/**
 * On a dispatch miss, resolve whether the argv prefix names a command or
 * compatibility alias declared by a plugin that is bundled or installed but
 * whose commands are not in the registry. Returns the owning plugin so the
 * caller can say "unavailable, here's how to fix it" instead of "unknown".
 *
 * Two ways a declared command can be missing, and they need different repairs:
 *
 * - the config does not select the plugin at all (LLP 0153's case): add or
 *   enable it, per {@link classifyInactiveState};
 * - the config *does* select it, but this boot did not get it. Its `activate()`
 *   threw, the dep graph eliminated it for an unsatisfied `requires`, or the
 *   boot profile withheld it. Editing the config fixes none of those, and
 *   before this case existed the command fell through to "unknown command" -
 *   telling a user their own configured feature does not exist. Checked first,
 *   because a selected plugin is never also in the not-selected pool.
 *
 * The fourth route into `unavailablePlugins`, a manifest that would not load,
 * is deliberately not matched here and still falls through to the generic
 * message: boot names such a plugin by the directory it failed in rather than
 * by a plugin name (`src/core/runtime/boot.js`, `unloadable`), and an
 * unreadable manifest declares no commands to match `argv` against in the
 * first place.
 *
 * Canonical names and compatibility aliases are matched by argv prefix. A typo
 * matches nothing and falls through to the generic unknown-command message.
 * Active plugins never reach here for their own commands: those matched
 * `registry.match` or group help above.
 *
 * Best-effort and cheap: the same manifest discovery `--help` already runs,
 * wrapped so any failure (missing workspace, unreadable config) degrades to
 * "no suggestion" rather than corrupting the error path.
 *
 * @param {{ workspaceDir?: string, stateRoot: string, configPath: string }} discovery
 * @param {string[]} argv
 * @param {string[]} unavailablePlugins `bootKernel`'s `unavailablePlugins`: the
 *   plugins this boot did not get, by any of the routes above.
 * @returns {Promise<{ token: string, plugin: PluginName, state: 'absent' | 'disabled-local' | 'disabled-central' | 'selected-unavailable' } | undefined>}
 */
async function findInactivePluginForCommand(discovery, argv, unavailablePlugins = []) {
  if (!Array.isArray(argv) || argv.length === 0 || argv[0].startsWith('-')) return undefined
  try {
    const selection = await computeBootSelection(discovery)
    // Selected but not running: the config is already right, so the repair is
    // to find out why the plugin did not come up, not to edit plugins[]. Boot
    // already reports that set, so read it rather than re-derive it by
    // subtracting the active plugins: the subtraction also fires when a caller
    // injected its own kernel (`opts.kernel`, the integration API's escape
    // hatch), where dispatch never booted and an absent plugin proves nothing.
    // @ref LLP 0219#incomplete-activation-prunes-nothing [constrained-by]: one list holds every way a boot came up short of its plugin set
    // @ref LLP 0267#d5 [implements]: a fourth miss state for a plugin the config selects and the boot did not get
    const unavailable = new Set(unavailablePlugins)
    const matchManifest = (/** @type {LoadedManifest} */ entry) => longestCommandPrefix(argv,
      (entry.manifest.contributes?.commands ?? []).flatMap(cmd => cmd && typeof cmd.name === 'string' ? commandManifestNames(cmd) : []))
    for (const entry of selection.selectedManifests) {
      const name = /** @type {PluginName} */ (entry.manifest.name)
      if (!unavailable.has(name)) continue
      const invoked = matchManifest(entry)
      if (invoked) return { token: invoked, plugin: name, state: 'selected-unavailable' }
    }
    // Inactive = in the boot pool but not selected for a `config` boot. Walk
    // in pool order (bundled, then excluded, then installed) so the first
    // declaring plugin wins a head-token collision, matching boot's own
    // first-writer precedence.
    for (const entry of selection.pool) {
      const name = /** @type {PluginName} */ (entry.manifest.name)
      if (selection.selected.has(name)) continue
      const invoked = matchManifest(entry)
      if (invoked) return { token: invoked, plugin: name, state: classifyInactiveState(selection.layered, name) }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** @param {{ name: string, aliases?: string[] }} command */
function commandManifestNames(command) {
  return [command.name, ...(command.aliases ?? [])]
}

/**
 * @param {string[]} argv
 * @param {string[]} names
 */
function longestCommandPrefix(argv, names) {
  const exact = names
    .filter((name) => argv.slice(0, name.split(' ').length).join(' ') === name)
    .sort((a, b) => b.split(' ').length - a.split(' ').length)[0]
  if (exact) return exact
  const invoked = argv.filter((token) => !token.startsWith('-')).join(' ')
  if (invoked.length === 0) return undefined
  return names.some((name) => name.startsWith(`${invoked} `)) ? invoked : undefined
}

/**
 * @param {{
 *   stderr: { write(chunk: string): unknown },
 *   inactive: { token: string, plugin: PluginName, state: 'absent'|'disabled-local'|'disabled-central'|'selected-unavailable' },
 *   discovery: { configPath: string },
 *   env: NodeJS.ProcessEnv,
 * }} args
 */
function renderInactivePluginError({ stderr, inactive, discovery, env }) {
  stderr.write(
    inactive.state === 'selected-unavailable'
      ? `hyp: '${inactive.token}' is provided by ${inactive.plugin}, which your config selects but this run could not activate\n`
      : `hyp: '${inactive.token}' is provided by ${inactive.plugin}, which is not in the active config\n`
  )
  if (inactive.state === 'selected-unavailable') {
    stderr.write(
      `  repair: the plugin is configured but unavailable this run; run 'hyp status' for why, then re-run this command\n`
    )
  } else if (inactive.state === 'disabled-central') {
    stderr.write(
      `  repair: ${inactive.plugin} is managed by your team, which has disabled it, and cannot be enabled locally; ask your HypAware admin to enable it\n`
    )
  } else if (inactive.plugin === '@hypaware/linear') {
    stderr.write('  repair: run `hyp linear connect` to sign in and choose teams to collect\n')
  } else if (inactive.plugin === '@hypaware/github') {
    stderr.write('  repair: run `hyp github connect` to enable collection and sign in\n')
  } else if (inactive.plugin === '@hypaware/bitbucket') {
    stderr.write('  repair: run `hyp bitbucket connect` to enable collection and sign in\n')
  } else if (inactive.state === 'disabled-local') {
    stderr.write(
      `  repair: set "enabled": true on the {"name": "${inactive.plugin}"} entry in plugins[] in ${displayConfigPath(discovery.configPath, env)}\n`
    )
  } else {
    stderr.write(
      `  repair: add {"name": "${inactive.plugin}"} to plugins[] in ${displayConfigPath(discovery.configPath, env)}\n`
    )
  }
}

/**
 * Classify *why* an in-pool plugin is inactive, so the dispatch-miss repair
 * line can advise the right fix. A plugin lands in the pool-but-not-selected
 * set for two config reasons: it is simply absent from the effective
 * `plugins[]` (LLP 0153's case - add it), or it is present with
 * `enabled: false` (the entry exists - flip it). For the disabled case the
 * layer matters: the additive merge model (@ref LLP 0031#merge-model
 * [constrained-by]) drops a local `plugins[]` entry whose name the central
 * layer already declares, so a fleet-disabled plugin cannot be enabled from
 * the local file - the effective disabled entry belongs to central iff central
 * declares that name.
 *
 * @ref LLP 0154#decision [implements]: absent vs disabled, and local vs central for the disabled case
 * @param {Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>>} layered
 * @param {PluginName} name
 * @returns {'absent' | 'disabled-local' | 'disabled-central'}
 */
export function classifyInactiveState(layered, name) {
  const effectiveEntry = (layered.effective?.plugins ?? []).find((p) => p.name === name)
  if (!effectiveEntry || effectiveEntry.enabled !== false) return 'absent'
  const disabledByCentral = (layered.centralConfig?.plugins ?? []).some((p) => p.name === name)
  return disabledByCentral ? 'disabled-central' : 'disabled-local'
}

/**
 * Render a config path for the repair line, collapsing the user's home
 * directory to `~` so the hint reads like the documented default
 * (`~/.hyp/hypaware-config.json`) rather than an absolute machine path.
 *
 * @param {string} configPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function displayConfigPath(configPath, env) {
  const home = env.HOME ?? os.homedir()
  if (home && (configPath === home || configPath.startsWith(home + path.sep))) {
    return `~${configPath.slice(home.length)}`
  }
  return configPath
}
