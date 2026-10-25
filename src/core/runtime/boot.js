// @ts-check

import path from 'node:path'

import {
  Attr,
  getLogger,
  runRoot,
} from '../observability/index.js'
import { defaultConfigPath } from '../config/schema.js'
import { loadClientConfigLayers } from '../config/grep_migration.js'
import { resolveCentralLayerPath } from '../config/apply.js'
import { resolveLayeredConfig } from '../config/merge.js'
import { collectConfigErrors } from '../config/validate.js'
import { buildPluginCatalog } from '../plugin_catalog.js'
import { readObservabilityEnv } from '../observability/env.js'
import { resolveDependencies } from '../dep_graph.js'
import { activatePlugins } from './loader.js'
import { createKernelRuntime } from './activation.js'
import { cacheRootOf, settleStateLayout, stateRootOf } from './paths.js'
import { secureStorageRoots } from './owner_only.js'
import { buildSourceWithholdResolver, ensureClientSyncMigration } from './source_withhold.js'
import { createCommandRegistry } from '../registry/commands.js'
import {
  V1_BUNDLED_PLUGIN_ALLOWLIST,
  V1_EXCLUDED_FROM_DEFAULT,
  discoverBundledPlugins,
} from './bundled.js'
import { discoverInstalledPlugins } from './installed.js'

/**
 * @import { ActivePlugin, HypAwareV2Config, JsonObject, PluginName } from '../../../hypaware-plugin-kernel-types.js'
 * @import { LoadedManifest, UnsatisfiedRequirement } from '../../../src/core/types.js'
 * @import { ActivationResult } from '../../../src/core/runtime/types.js'
 * @import { BootKernelOptions, BootKernelResult, BootProfile } from '../../../src/core/runtime/types.js'
 * @import { ConfigLayerDrop, LoadConfigResult, PluginMetadata } from '../../../src/core/config/types.js'
 */

/**
 * Boot the kernel: load config, discover bundled plugin manifests,
 * resolve dependencies, and activate the selected plugins. All work
 * runs inside a `kernel.boot` root span; each plugin activation lands
 * as a `plugin.activate` child of that span.
 *
 * The boot path is deliberately the **only** way the kernel becomes
 * usable: the CLI dispatcher, the daemon, the walkthrough, and the V1
 * smokes all call `bootKernel(...)` so plugin contributions are
 * available before any command runs.
 *
 * Bundled plugins are *available* (their manifests are discovered) but
 * not implicitly *active*: activation is driven by the config or by
 * an explicit `bootProfile`. Plugins in the V1 allowlist that the
 * caller did not select are logged as `plugin.skipped` with
 * `status=skipped` and `hyp_reason=not_configured`.
 *
 * `bootKernel` never throws on a missing config file. It activates
 * nothing and returns `config=null` so help/init paths keep working.
 *
 * @param {BootKernelOptions} [opts]
 * @returns {Promise<BootKernelResult>}
 */
export async function bootKernel(opts = {}) {
  const env = opts.env ?? process.env
  const obsEnv = readObservabilityEnv(env)
  const hypHome = opts.hypHome ?? obsEnv.hypHome
  const stateRoot = stateRootOf(hypHome)
  const cacheRoot = opts.cacheRoot ?? cacheRootOf(stateRoot)
  const mode = opts.mode ?? 'cli'
  // Before any reader opens a cold state file. The daemon settled its root
  // when it claimed the pid file; here the call is for the CLI, and for the
  // daemon it is a cached lookup.
  // @ref LLP 0557#phase-2-cold-state-into-state [implements]: the move runs once per process before the first cold read
  settleStateLayout(stateRoot, { daemon: mode === 'daemon', log: getLogger('kernel') })
  const runId = opts.runId ?? obsEnv.devRunId ?? `boot-${process.pid}-${Date.now()}`
  const bootProfile = opts.bootProfile ?? 'config'

  const configPath = resolveConfigPath({ explicit: opts.configPath, env, hypHome })

  return runRoot(
    'kernel.boot',
    {
      [Attr.COMPONENT]: 'kernel',
      [Attr.OPERATION]: 'kernel.boot',
      mode,
      [Attr.DEV_RUN_ID]: runId,
      hyp_home: hypHome,
      ...(configPath ? { config_path: configPath } : {}),
      status: 'ok',
    },
    async (span) => {
      // A preview boot leaves the state root as it found it (LLP 0525).
      // @ref LLP 0569#roots [implements]: every process boots here, so the roots are tightened once per process before anything writes
      if (!opts.preview) {
        const roots = await secureStorageRoots({ hypHome, stateRoot, cacheRoot })
        for (const [kind, outcome] of Object.entries(roots)) span.setAttribute(`owner_only_${kind}`, outcome)
      }
      const discovered = await discoverBundledPlugins({ workspaceDir: opts.workspaceDir })
      span.setAttribute('bundled_available', discovered.loaded.length)
      if (discovered.failed.length > 0) {
        span.setAttribute('bundled_failed', discovered.failed.length)
      }
      if (discovered.excluded.length > 0) {
        span.setAttribute('bundled_excluded_from_default', discovered.excluded.length)
      }

      const installed = await discoverInstalledPlugins({ stateDir: stateRoot })
      span.setAttribute('installed_available', installed.loaded.length)
      if (installed.failed.length > 0) {
        span.setAttribute('installed_failed', installed.failed.length)
      }

      // An installed plugin never runs in a bundled first-party plugin's
      // name: the bundled copy is activated and the installed one sits
      // idle in the lock. Boot used to reject here instead, and the reject
      // was the hazard: dispatch boots before every command, `hyp plugin
      // remove` included, so the operator could not run the repair the error
      // named, and under launchd/systemd `KeepAlive` the daemon respawned
      // into the same throw every few seconds, appending to a log that never
      // rotates. One warning per name per boot; `hyp status` carries the
      // repair and `hyp plugin list` marks the shadowed entry.
      // @ref LLP 0380#bundled-copy-wins [implements]: the bundled copy activates, the installed shadow is logged and skipped, boot never rejects
      const shadowing = detectShadowedPlugins({ discovered, installed })
      if (shadowing.length > 0) {
        span.setAttribute('installed_shadow_collisions', shadowing.length)
        const log = getLogger('kernel')
        for (const name of shadowing) {
          log.warn('plugin.shadow_collision', {
            [Attr.PLUGIN]: name,
            [Attr.COMPONENT]: 'kernel',
            status: 'skipped',
            hyp_reason: 'installed_plugin_name_collides_with_bundled',
            hyp_repair: `hyp plugin remove ${name}`,
          })
        }
      }

      // Two-layer config resolution (LLP 0031): the effective config is
      // the merge of a server-owned **central** layer (authoritative,
      // locked) and the user-owned **local** layer (`hypaware-config.json`,
      // additive-only). Only the daemon's apply engine writes the central
      // layer; the client may migrate its local grep entry. A host that never
      // joined has no central layer, so `effective = local` after migration.
      // The catalog is built from the very manifests this boot discovered
      // so the merge validates local additions against the same plugin set
      // it will activate.
      // @ref LLP 0031#two-layers-merged-at-boot [implements]: effective = merge(central, local), computed at boot
      const catalog = buildPluginCatalog([...discovered.loaded, ...discovered.excluded], installed.loaded)
      const merged = await resolveLayeredConfigFromDisk({
        stateRoot,
        configPath,
        knownPlugins: catalog.pluginMetadata,
        knownDatasets: catalog.knownDatasets,
        migrateGrep: bootProfile === 'config',
      })
      const centralConfig = merged.centralConfig
      const centralConfigPath = merged.centralConfigPath
      const config = merged.effective

      // The central layer is sacrosanct: a local entry that collides with a
      // locked central key, or that invalidates the merge, is dropped
      // (loudly): never failing boot. A garbage local edit can never take
      // down a centrally-managed gateway.
      // @ref LLP 0031#central-layer-is-sacrosanct [implements]: collisions / invalid additions drop the local entry with a loud log; central always boots
      if (centralConfig) {
        const cfgLog = getLogger('config')
        for (const drop of merged.drops) {
          cfgLog.warn('config.local_entry_dropped', {
            [Attr.COMPONENT]: 'config',
            [Attr.ERROR_KIND]: drop.reason,
            section: drop.section,
            key: drop.key,
            hyp_reason: drop.reason,
            ...(drop.detail ? { detail: drop.detail } : {}),
          })
        }
        if (merged.centralQueryIgnored) {
          cfgLog.warn('config.central_query_ignored', {
            [Attr.COMPONENT]: 'config',
            hyp_reason: 'query_is_local_only',
          })
        }
        span.setAttribute('config_layers', 'central+local')
        if (merged.drops.length > 0) span.setAttribute('local_entries_dropped', merged.drops.length)
      }

      // The kernel runtime (and its storage service) is built here, after
      // the catalog and layered config are known, rather than at the top of
      // this function: `sourceWithholdResolver` needs both to classify each
      // picker source's provenance (LLP 0188), and nothing before this
      // point reads `runtime`. The migration runs first: both the daemon
      // and the CLI boot through here, so the first invocation after the
      // default-sync upgrade materializes the pre-0188 withheld set before
      // any export can read the store.
      // @ref LLP 0188#migration [implements]: boot materializes the pre-0188 derived withheld set before building the resolver
      // @ref LLP 0188#opt-out [implements]: boot builds the resolver from the very catalog + merged config this boot just resolved, over the live opt-out store
      await ensureClientSyncMigration({ catalog, layered: merged, stateDir: stateRoot })
      const commandRegistry = opts.commandRegistry ?? createCommandRegistry()
      const runtime = createKernelRuntime({
        commandRegistry,
        cacheRoot,
        redaction: config?.redaction,
        ...(opts.storage ? { storage: opts.storage } : {}),
        ...(opts.configControl ? { configControl: opts.configControl } : {}),
        sourceWithholdResolver: buildSourceWithholdResolver({ catalog, layered: merged, stateDir: stateRoot }),
      })

      // Full plugin pool + selection (shared with help so `hyp --help`
      // advertises exactly the command set this boot would activate and
      // dispatch): V1 allowlist + excluded-from-default set + installed
      // plugins (an installed copy of a bundled name, excluded or not, is
      // dropped from the pool: the warning above named it). Excluded plugins
      // are in the pool so they activate when named in config or an init
      // preset, the allowlist only governs default activation, not
      // discoverability.
      const { installedNames, pool, selected, selectedManifests } = selectBootPlugins({
        discovered,
        installed,
        config,
        bootProfile,
      })

      // Plugins this boot found a manifest for but whose profile did not
      // select: the profile never gave them a chance to activate. `skipped`
      // below cannot answer that question for callers, since it only walks
      // `discovered.loaded` and so omits the V1-excluded bundled plugins
      // (`@hypaware/central`, …) that `all-bundled`/`all-available` drop even
      // when the config names them. Dispatch reads this to tell a profile
      // artifact apart from a config defect when a sink fails to materialize.
      const withheldByProfile = pool
        .map((m) => /** @type {PluginName} */ (m.manifest.name))
        .filter((name) => !selected.has(name))

      // The plugins the user asked for. The profile term of `unavailablePlugins`
      // below is intersected with this set, and the intersection is what keeps
      // the field usable: every `config`-profile boot withholds the whole
      // non-config pool, so an unintersected profile term would report a hole on
      // every ordinary boot and stand the client-asset prune down forever.
      // Intersected, `config` yields nothing (a plugin the user genuinely
      // removed from the config still prunes) and `all-available` yields exactly
      // the config-enabled names that profile dropped.
      const configEnabled = new Set(
        (config?.plugins ?? [])
          .filter((entry) => entry.enabled !== false)
          .map((entry) => /** @type {PluginName} */ (entry.name))
      )
      const wantedButWithheld = withheldByProfile.filter((name) => configEnabled.has(name))

      // A manifest that would not load contributes nothing and has no plugin
      // name to be known by, so it is named by the directory it failed in. Both
      // pools count: an installed plugin whose manifest is unreadable leaves the
      // same hole a bundled one does.
      //
      // Kept whole here, for the reason `unsatisfiedRequirements` is kept
      // beside `unavailablePlugins`: the flat list is all the client-asset
      // prune needs, but a caller that has to *say* why a directory
      // contributed nothing needs the rejection reason too, and `loadManifest`
      // already recorded it (issue #1576). The flat term is derived from this
      // one so the two cannot disagree.
      const unloadableManifests = [...discovered.failed, ...installed.failed]
      // The flat term carries one thing the reasoned list above cannot: a lock
      // entry with no usable `install_dir`, which discovery could not even
      // attempt a manifest for, so it has no `rootDir` to be a `FailedManifest`
      // by and is named by its lock key instead. It leaves the same hole in
      // this boot's plan as a manifest that would not load, and the prune
      // stands down on the hole rather than on how the hole was made; omitting
      // it would read that plugin's client assets as retired and delete them
      // out of the user's home on the first boot after the lock was hand-edited
      // (issue #1958).
      const unloadable = [...unloadableManifests.map((f) => f.rootDir), ...installed.malformed]

      const log = getLogger('kernel')
      /** @type {PluginName[]} */
      const skipped = []
      for (const entry of discovered.loaded) {
        const name = /** @type {PluginName} */ (entry.manifest.name)
        if (!selected.has(name)) {
          skipped.push(name)
          log.info('plugin.skipped', {
            [Attr.PLUGIN]: name,
            [Attr.COMPONENT]: 'kernel',
            status: 'skipped',
            hyp_reason: 'not_configured',
          })
        }
      }
      for (const name of installedNames) {
        if (selected.has(name)) {
          log.info('plugin.installed_active', {
            [Attr.PLUGIN]: name,
            [Attr.COMPONENT]: 'kernel',
            status: 'selected',
            hyp_source: 'installed',
          })
        }
      }

      span.setAttribute('plugins_selected', selected.size)
      span.setAttribute('plugins_skipped', skipped.length)
      const installedSelectedCount = [...installedNames].filter((n) => selected.has(n)).length
      if (installedSelectedCount > 0) {
        span.setAttribute('installed_selected', installedSelectedCount)
      }
      span.setAttribute('boot_profile', describeBootProfile(bootProfile))

      if (selected.size === 0) {
        return {
          runtime,
          activePlugins: /** @type {ActivePlugin[]} */ ([]),
          activations: /** @type {ActivationResult[]} */ ([]),
          config: config ?? null,
          configPath,
          centralConfigPath,
          configDrops: merged.drops,
          centralQueryIgnored: merged.centralQueryIgnored,
          mode,
          runId,
          skipped,
          withheldByProfile,
          unsatisfiedRequirements: /** @type {UnsatisfiedRequirement[]} */ ([]),
          unloadableManifests,
          unavailablePlugins: [...new Set([...unloadable, ...wantedButWithheld])],
          clientDescriptors: catalog.clientDescriptors,
        }
      }

      const resolution = await resolveDependencies(selectedManifests.map((m) => m.manifest))
      span.setAttribute('resolve_order_hash', resolution.resolveOrderHash)
      span.setAttribute('plugins_resolved', resolution.order.length)
      if (resolution.unsatisfied.length > 0) {
        span.setAttribute('unsatisfied_count', resolution.unsatisfied.length)
      }

      const configByName = new Map(
        (config?.plugins ?? []).map((p) => /** @type {[PluginName, JsonObject]} */ ([p.name, p.config ?? {}]))
      )
      const byName = new Map(selectedManifests.map((m) => [m.manifest.name, m]))
      const activationEntries = resolution.order
        .map((name) => byName.get(name))
        .filter((entry) => entry !== undefined)
        .map((entry) => ({
          manifest: /** @type {LoadedManifest} */ (entry).manifest,
          rootDir: /** @type {LoadedManifest} */ (entry).rootDir,
          config: configByName.get(/** @type {PluginName} */ (/** @type {LoadedManifest} */ (entry).manifest.name)) ?? /** @type {JsonObject} */ ({}),
        }))

      // The env this boot resolved, not `process.env`: plugins read `ctx.env`
      // at activation time to place state, so a caller booting with an injected
      // env (tests, smokes, the daemon) only gets its HYP_HOME honored if the
      // env reaches activation from here. `HYP_HOME` is forced to the home this
      // boot resolved, not forwarded, the way every other site threading an env
      // alongside a resolved home already does (`daemon/runtime.js`,
      // `daemon/gateway.js`, `cli/integration.js`): `stateRoot`/`cacheRoot` are
      // rooted under it, so a plugin re-deriving a home from the raw env would
      // place its state where the kernel is not looking.
      // @ref LLP 0300#home-resolution [constrained-by]: a plugin re-derives the
      //   home via `readObservabilityEnv`, the shape 0300 declined because it
      //   ignores `env.HOME`, so setting `HYP_HOME` is the only way to steer it
      const result = await activatePlugins({
        plugins: activationEntries,
        stateRoot,
        runId,
        runtime,
        tmpRoot: opts.tmpRoot,
        env: { ...env, HYP_HOME: hypHome },
        preview: opts.preview,
      })

      const activePlugins = result.results
        .filter((r) => r.ok === true)
        .map((r) => r.plugin)
      span.setAttribute('plugins_activated', activePlugins.length)
      const failed = result.results.filter((r) => r.ok === false)
      if (failed.length > 0) span.setAttribute('plugins_failed', failed.length)

      return {
        runtime,
        activePlugins,
        activations: result.results,
        config: config ?? null,
        configPath,
        centralConfigPath,
        configDrops: merged.drops,
        centralQueryIgnored: merged.centralQueryIgnored,
        mode,
        runId,
        skipped,
        withheldByProfile,
        // Which door `unavailablePlugins` below took, and why, for the caller
        // that has to *say* why a plugin is missing rather than only that it
        // is: the flat list underneath keeps names alone (issue #1580).
        unsatisfiedRequirements: resolution.unsatisfied,
        unloadableManifests,
        // The one list of "this boot did not get its whole plugin set", for
        // callers that must not read a missing contribution as a withdrawn one.
        // Four doors, and only the first ever reaches an activation record: a
        // plugin whose `activate()` threw, one the dep graph eliminated for an
        // unsatisfied `requires`, one whose manifest would not load, and one the
        // boot profile withheld although the config enabled it.
        // @ref LLP 0219#incomplete-activation-prunes-nothing [implements]: every
        //   way a boot comes up short of its plugin set lands in one list, so
        //   the delete path stands down on all of them and not just on throws
        unavailablePlugins: [...new Set([
          ...failed.map((r) => /** @type {string} */ (r.plugin.name)),
          ...resolution.unsatisfied.map((u) => /** @type {string} */ (u.plugin)),
          ...unloadable,
          ...wantedButWithheld,
        ])],
        clientDescriptors: catalog.clientDescriptors,
      }
    },
    { component: 'kernel' }
  )
}

/**
 * Resolve the effective two-layer config from disk (LLP 0031): load the
 * user-owned **local** layer (`configPath`) and the server-owned
 * **central** layer (active slot / join seed under `stateRoot`), then
 * merge + prune via {@link resolveLayeredConfig}. Client boot can opt into
 * the local grep migration. Only the daemon's apply engine writes the central
 * layer. The single place `bootKernel` and the SIGHUP reload agree on
 * what "effective" means, so a reload can never silently drop the central
 * layer.
 *
 * `centralConfig` is `null` for **two different** states: no central layer on
 * disk, and a central layer that is there but does not load. Boot itself is
 * right to collapse them (either way there is nothing to merge), but a caller
 * deciding a *permission* on "is this machine enrolled" is not: it must be
 * able to tell "not enrolled" from "cannot tell". `centralLoaded` is returned
 * raw alongside for exactly that. `localLoaded` includes the compatibility
 * entry when migration cannot persist to a read-only local file.
 *
 * @param {{ stateRoot: string, configPath: string | null, knownPlugins?: Map<PluginName, PluginMetadata>, knownDatasets?: Set<string>, migrateGrep?: boolean }} args
 * @returns {Promise<{
 *   centralConfig: HypAwareV2Config | null,
 *   localConfig: HypAwareV2Config | null,
 *   centralConfigPath: string | null,
 *   localLoaded: LoadConfigResult | null,
 *   centralLoaded: LoadConfigResult | null,
 *   effective: HypAwareV2Config | null,
 *   drops: ConfigLayerDrop[],
 *   centralQueryIgnored: boolean,
 * }>}
 */
export async function resolveLayeredConfigFromDisk({ stateRoot, configPath, knownPlugins, knownDatasets, migrateGrep = false }) {
  const centralConfigPath = resolveCentralLayerPath({ stateRoot })
  const { local: localLoaded, central: centralLoaded } = await loadClientConfigLayers({
    configPath, centralConfigPath,
    migrateGrep: migrateGrep && knownPlugins?.has('@hypaware/grep') === true,
  })
  const localConfig = localLoaded?.ok ? localLoaded.config : null
  const centralConfig = centralLoaded?.ok ? centralLoaded.config : null

  const merged = resolveLayeredConfig({
    central: centralConfig,
    local: localConfig,
    // No `configRegistry` here on purpose. This merge-time validation runs
    // during config *resolution* (before `activatePlugins`), which is when
    // each plugin registers its `config_sections` validator. At this point in
    // boot the runtime's `configRegistry` exists but is *empty*, so threading
    // it would dispatch `runPerPluginSectionValidators` against zero
    // registered sections: a no-op that gives false confidence. Per-plugin
    // section validation is enforced where the registry is actually populated
    // in the daemon's apply path (`buildConfigApplyDeps`), which also discovers
    // validators for plugins a document introduces but that aren't active yet.
    // Boot's merge stays limited to the cross-plugin/structural checks.
    validate: (cfg) => collectConfigErrors(cfg, {
      ...(knownPlugins ? { knownPlugins } : {}),
      ...(knownDatasets ? { knownDatasets } : {}),
    }),
  })

  return {
    centralConfig,
    localConfig,
    centralConfigPath,
    localLoaded,
    centralLoaded,
    effective: (centralConfig || localConfig) ? merged.effective : null,
    drops: merged.drops,
    centralQueryIgnored: merged.centralQueryIgnored,
  }
}

/**
 * Like {@link resolveLayeredConfigFromDisk}, but discovers the plugin
 * catalog itself (for callers outside `bootKernel` that don't already
 * hold the discovered manifest set (the daemon's SIGHUP reload). The
 * catalog drives the validation pass, so it must reflect the same
 * bundled + installed plugin set the kernel runs.
 *
 * @param {{ stateRoot: string, configPath: string | null, workspaceDir?: string, migrateGrep?: boolean }} args
 */
export async function resolveLayeredConfigForDaemon({ stateRoot, configPath, workspaceDir, migrateGrep = true }) {
  const discovered = await discoverBundledPlugins(workspaceDir !== undefined ? { workspaceDir } : {})
  const installed = await discoverInstalledPlugins({ stateDir: stateRoot })
  const catalog = buildPluginCatalog([...discovered.loaded, ...discovered.excluded], installed.loaded)
  return resolveLayeredConfigFromDisk({
    stateRoot,
    configPath,
    knownPlugins: catalog.pluginMetadata,
    knownDatasets: catalog.knownDatasets,
    migrateGrep,
  })
}

/**
 * Resolve which config path the boot should probe. Precedence:
 *  1. Explicit `opts.configPath`
 *  2. `env.HYP_CONFIG`
 *  3. `<HYP_HOME>/hypaware-config.json`
 *
 * Exported so the daemon can resolve the same operative path for the
 * config apply engine before `bootKernel` runs.
 *
 * @param {{ explicit?: string, env: NodeJS.ProcessEnv, hypHome: string }} args
 * @returns {string}
 */
export function resolveConfigPath({ explicit, env, hypHome }) {
  if (explicit) return path.resolve(explicit)
  if (env.HYP_CONFIG) return path.resolve(env.HYP_CONFIG)
  return defaultConfigPath(hypHome)
}

/**
 * Detect installed plugins that shadow a bundled first-party plugin by
 * name. Pure (manifests only: no I/O, telemetry, or throw). Shared
 * between `bootKernel`'s warning, `selectBootPlugins`' pool (which drops
 * the shadows so the bundled copy is what activates), and the `hyp status`
 * diagnostic, so the shadow rule has a single definition.
 *
 * Both bundled buckets count. The V1-excluded set once held only developer
 * skeletons (`@hypaware/central`, `@hypaware/gascity`) that an installed
 * copy was allowed to replace; it now holds complete first-party plugins
 * whose only difference from the allowlist is that activation is an explicit
 * config choice (`@hypaware/github`, `@hypaware/claude-desktop`). An
 * installed copy of one of those activated silently in place of the bundled
 * code, with `hyp plugin list` still saying "(bundled)", so a pre-bundling
 * install kept running stale code across every release that shipped a fix
 * to the bundled copy.
 *
 * `excluded` is required, not optional: an allowlist-only comparison is
 * exactly the bug this fixes, and a caller that omitted the bucket would
 * reintroduce it silently. `discoverBundledPlugins` always returns both.
 *
 * @param {{ discovered: { loaded: LoadedManifest[], excluded: LoadedManifest[] }, installed: { loaded: LoadedManifest[] } }} args
 * @returns {PluginName[]}
 */
export function detectShadowedPlugins({ discovered, installed }) {
  const bundledNames = new Set(
    [...discovered.loaded, ...discovered.excluded].map((m) => m.manifest.name)
  )
  /** @type {PluginName[]} */
  const shadowing = []
  for (const m of installed.loaded) {
    if (bundledNames.has(m.manifest.name)) {
      shadowing.push(/** @type {PluginName} */ (m.manifest.name))
    }
  }
  return shadowing
}

/**
 * Compute the boot-equivalent plugin selection from the cheap discovery
 * inputs boot already reads (bundled + installed plugin manifests) and
 * the effective config. Pure: no I/O, no activation, no telemetry, no
 * throw.
 *
 * This is the single source of truth for *which* plugins boot would
 * activate, *from which manifest pool*. Both `bootKernel` (which then
 * activates `selectedManifests`) and `collectPluginHelpCommands` (which
 * lists the commands those manifests declare) call it, so `hyp --help`
 * advertises exactly the command set dispatch would run. In particular it
 * encodes the two selection rules help must not skip:
 *
 *  - `shadowing`: installed plugins whose name collides with a bundled
 *    first-party plugin, allowlisted or V1-excluded alike. They are dropped
 *    from the pool and from `installedNames`, so the bundled manifest is
 *    the one selected and its commands are the ones help advertises. (An
 *    installed copy used to replace a same-named excluded bundled skeleton
 *    in the pool; see `detectShadowedPlugins` for why that carve-out is
 *    gone.) The list is returned so surfaces can name the idle copy.
 *
 * @param {{
 *   discovered: { loaded: LoadedManifest[], excluded: LoadedManifest[] },
 *   installed: { loaded: LoadedManifest[] },
 *   config: HypAwareV2Config | null,
 *   bootProfile?: BootProfile,
 * }} args
 * @returns {{
 *   shadowing: PluginName[],
 *   installedNames: Set<PluginName>,
 *   pool: LoadedManifest[],
 *   selected: Set<PluginName>,
 *   selectedManifests: LoadedManifest[],
 * }}
 */
export function selectBootPlugins({ discovered, installed, config, bootProfile = 'config' }) {
  const shadowing = detectShadowedPlugins({ discovered, installed })
  const shadowed = new Set(shadowing)
  // A shadowed installed copy is invisible to selection: it leaves the pool,
  // so no name appears twice, and it leaves `installedNames`, so the
  // `all-bundled` / `all-available` profiles keep treating the bundled
  // plugin as bundled instead of dropping it as "installed".
  // @ref LLP 0380#bundled-copy-wins [implements]: selection never sees the installed shadow
  const installedUnshadowed = installed.loaded.filter(
    (m) => !shadowed.has(/** @type {PluginName} */ (m.manifest.name))
  )
  const installedNames = new Set(
    installedUnshadowed.map((m) => /** @type {PluginName} */ (m.manifest.name))
  )
  const pool = [...discovered.loaded, ...discovered.excluded, ...installedUnshadowed]
  const selected = computeSelectedPlugins({
    bootProfile,
    config,
    discovered: pool,
    installedNames,
  })
  const selectedManifests = pool.filter((m) =>
    selected.has(/** @type {PluginName} */ (m.manifest.name))
  )
  return { shadowing, installedNames, pool, selected, selectedManifests }
}

/**
 * Resolve the active plugin set from the boot profile.
 *
 * - `all-bundled`: only the V1 default surface. Excluded plugins
 *   (`@hypaware/central`, `@hypaware/gascity`) and installed third-party
 *   plugins are intentionally dropped so the walkthrough picker
 *   doesn't surface them. Instead, naming an installed plugin in the config is
 *   the only way to activate one.
 *
 * - `all-available`: the default bundled surface plus every installed
 *   plugin. Excluded bundled developer fixtures stay out of this profile
 *   unless they are installed externally, which lets `hyp init <preset>`
 *   see installed plugin presets without surfacing V1-excluded skeletons.
 *
 * - `{ activate: [...] }`: explicit plugin set, intersected with what
 *   the workspace can resolve. Excluded plugins MAY appear here when
 *   a developer-built profile names them; this is the documented
 *   "loadable for developers" escape hatch. Installed plugins may
 *   appear here too, as the daemon path uses this profile and shares
 *   the merged pool.
 *
 * - `config` (default): activate the plugins listed in the user's
 *   config (`enabled !== false`). Excluded and installed plugins are
 *   honoured when they appear in the config: typing the name is the
 *   explicit opt-in. The installed plugin is never preferred over a
 *   bundled one: `selectBootPlugins` dropped the shadow from this pool
 *   before it got here (LLP 0380).
 *
 * Plugins in the config that aren't bundled (or aren't installed)
 * are skipped silently here. The cross-plugin validator surfaces
 * `plugin_unknown` diagnostics for those, separate from boot.
 *
 * @param {{
 *   bootProfile: BootProfile,
 *   config: HypAwareV2Config|null,
 *   discovered: LoadedManifest[],
 *   installedNames: Set<PluginName>,
 * }} args
 * @returns {Set<PluginName>}
 */
function computeSelectedPlugins({ bootProfile, config, discovered, installedNames }) {
  const available = new Set(discovered.map((m) => /** @type {PluginName} */ (m.manifest.name)))

  if (bootProfile === 'all-bundled') {
    return new Set(
      [...available].filter((name) =>
        V1_BUNDLED_PLUGIN_ALLOWLIST.has(name) &&
        !V1_EXCLUDED_FROM_DEFAULT.has(name) &&
        !installedNames.has(name)
      )
    )
  }

  if (bootProfile === 'all-available') {
    return new Set(
      [...available].filter((name) =>
        (
          V1_BUNDLED_PLUGIN_ALLOWLIST.has(name) &&
          !V1_EXCLUDED_FROM_DEFAULT.has(name) &&
          !installedNames.has(name)
        ) ||
        installedNames.has(name)
      )
    )
  }

  if (typeof bootProfile === 'object' && bootProfile !== null && Array.isArray(bootProfile.activate)) {
    /** @type {Set<PluginName>} */
    const out = new Set()
    for (const name of bootProfile.activate) {
      if (available.has(name)) out.add(name)
    }
    return out
  }

  // 'config' (default): activate what the config asked for.
  if (!config?.plugins) return new Set()
  /** @type {Set<PluginName>} */
  const out = new Set()
  for (const entry of config.plugins) {
    if (entry.enabled === false) continue
    const name = /** @type {PluginName} */ (entry.name)
    if (available.has(name)) out.add(name)
  }
  if (bootProfile === 'gateway') {
    // Adapter routing registrations stay in the forwarding process. No source
    // other than ai-gateway is started there, and its storage rejects access.
    // @ref LLP 0038#implemented-boundary [implements]: activate gateway contributors without background sources or sinks
    const selected = new Set(discovered.filter(({ manifest }) => out.has(manifest.name) && (
      manifest.name === '@hypaware/ai-gateway' ||
      manifest.requires?.capabilities?.['hypaware.ai-gateway'] !== undefined
    )).map(({ manifest }) => manifest.name))
    // Include configured dependencies of routing contributors. The ordinary
    // dependency resolver still diagnoses a missing/unconfigured dependency.
    let changed = true
    while (changed) {
      changed = false
      for (const { manifest } of discovered) {
        if (!selected.has(manifest.name)) continue
        for (const { manifest: candidate } of discovered) {
          if (!out.has(candidate.name) || selected.has(candidate.name)) continue
          if (manifest.requires?.plugins?.[candidate.name] !== undefined || Object.keys(manifest.requires?.capabilities ?? {}).some(cap => candidate.provides?.capabilities?.[cap] !== undefined)) {
            selected.add(candidate.name)
            changed = true
          }
        }
      }
    }
    return selected
  }
  return out
}

/**
 * @param {BootProfile} profile
 * @returns {string}
 */
function describeBootProfile(profile) {
  if (profile === 'config') return 'config'
  if (profile === 'all-bundled') return 'all-bundled'
  if (profile === 'all-available') return 'all-available'
  if (typeof profile === 'object' && profile !== null) return `explicit:${profile.activate.length}`
  return String(profile)
}
