// @ts-check

import fs from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { NOTICE_CLIENTS, parseCoreCommandArgv } from '../cli/command_args.js'
import { parseCommandArgv, STRICT_SHORT_FLAGS } from '../cli/verb_codec.js'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { Attr, getLogger, withSpan } from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import { discoverInstalledPlugins } from '../runtime/installed.js'
import { discoverBundledPlugins } from '../runtime/bundled.js'
import { CLAUDE_SKILL_RELOAD_HINT, copiedClaudeSkills, materializeClientAssets } from '../runtime/client_assets.js'
import { clientAssetStateRoot } from '../runtime/client_asset_ledger.js'
import { buildPluginCatalog } from '../plugin_catalog.js'
import { detachClientFromDisk } from '../config/client_detach_disk.js'
import { createClientRecordingPolicyReader, writeClientRecording } from '../config/client_recording.js'
import { confirmOllamaRecording } from '../control/client_recording.js'
import { removeLaunchdEnv } from '../daemon/launchd_env.js'
import { defaultStateRoot, deleteLocalCa } from '../tls/ca.js'
import { removeCaTrust } from '../tls/darwin_trust.js'
import { clientAssetBaseDirs, removeClientAssets, removeOwnedClientAssets } from '../runtime/client_assets.js'
import {
  clearClientActionMarker,
  readClientActionStatus,
  readInstalledAssets,
  rearmRefusedActionMarker,
  withClientActionLock,
} from '../config/action_reconciler.js'
import { configuredGatewayEndpoint, portFromEndpoint } from '../config/gateway_endpoint.js'
import { defaultConfigPath, loadConfigFile } from '../config/schema.js'
import { enableClientAdapter } from '../config/client_enable.js'
import { enableGatewayProxyMode } from '../config/gateway_proxy_enable.js'
import { updateLocalPluginSelection } from '../config/local_plugin_selection.js'
import { SESSION_NOTICE_KEY } from '../config/session_notice.js'
import { resolveConfigPath, resolveLayeredConfigFromDisk } from '../runtime/boot.js'
import { loaderActivationKind } from '../runtime/loader.js'
import { resolveClientSettingsPath } from '../daemon/client_settings_path.js'
import { probeAttachedClients, probeClientAttachFromDescriptor, resolveLiveGatewayEndpointFromStatus } from '../daemon/status.js'
import { askYesNo } from '../cli/confirm.js'
import { isTty } from '../cli/stdio.js'
import { defaultBackfillConsentPromptFactory, describeBackfillResult, resolveSingleSourceEnablement } from '../cli/walkthrough.js'
import { resolveRetentionDays, runBackfillProvider, startFolderImport as defaultStartFolderImport } from './backfill.js'
import {
  askFolder,
  CLASS_RANK,
  createFolderMemory,
  createUsagePolicyResolver,
  findRepoRoot,
  folderMemoryPath,
  forgetFolder,
  goneFolderOf,
  governingListEntry,
  isUnanswered,
  localOnlyListPath,
  sameDirectory,
  scopeGoverns,
  readLocalOnlyEntries,
  writeLocalOnlyEntries,
} from '../usage-policy/index.js'
import { pluginStateDir } from './plugin.js'
import { escapeForDisplay } from '../util/json_util.js'

/**
 * @import { AiGatewayCapability, ClientRegistry, CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../src/core/cache/types.js'
 * @import { ClientDescriptor, LoadedManifest, PluginCatalog } from '../../../src/core/types.js'
 * @import { classifyInactiveState } from '../../../src/core/cli/dispatch.js'
 * @import { PolicyHumanVocabulary } from '../../../src/core/commands/types.js'
 * @import { FolderMemoryState, ResolveResult, UsageClass } from '../../../src/core/usage-policy/types.js'
 * @import { ClientEnableResult, ClientRecordingWriteResult, DetachFromDiskResult } from '../../../src/core/config/types.js'
 */

/**
 * `hyp attach [client] [--dry-run] [--json]`
 *
 * Resolves the `hypaware.ai-gateway` capability, looks up the named
 * client adapter, and dispatches to the adapter's `attach()`. Each
 * adapter emits its own `client.attach` span; this router only
 * threads stdout/stderr and the gateway's `localEndpoint()` into the
 * adapter context.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runAttach(argv, ctx) {
  return runClientLifecycle('attach', argv, ctx)
}

/**
 * @ref LLP 0649#key [implements]: edit existing entries only, never enable a collector to show a notice
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runClientNotice(argv, ctx) {
  const parsed = parseCoreCommandArgv('client notice', argv, ctx)
  if (!parsed.ok) return parsed.code
  const { client, mode } = parsed.params
  const { stateDir, hypHome } = readObservabilityEnv(ctx.env)
  const configPath = resolveConfigPath({ env: ctx.env, hypHome })
  return withSpan('client.notice', { component: 'clients', operation: 'notice' }, async span => {
    /** @type {string[]} */
    const selected = []
    /** @type {string[]} */
    const required = []
    try {
      const changed = await updateLocalPluginSelection({
        stateRoot: stateDir, configPath,
        select(config, { centralConfig }) {
          for (const name of NOTICE_CLIENTS) {
            if (client !== undefined && client !== name) continue
            const plugin = '@hypaware/' + name
            const entry = config.plugins?.find(item => item.name === plugin)
            if (!entry) continue
            const central = centralConfig?.plugins?.find(item => item.name === plugin)
            if (central?.config?.[SESSION_NOTICE_KEY] === 'on') required.push(name)
            entry.config = { ...entry.config, [SESSION_NOTICE_KEY]: String(mode) }
            selected.push(name)
          }
          if (!selected.length) throw new Error(client ? `${client} is not configured locally.` : 'No supported client is configured locally.')
        },
      })
      span.setAttribute('config_changed', changed)
      ctx.stdout.write(`Local recording notices ${mode} for ${selected.join(', ')}. Recording and sync are unchanged.\n`)
      if (mode === 'off' && required.length) ctx.stdout.write(`Your organization still requires notices for ${required.join(', ')}.\n`)
      span.setAttribute('status', 'ok')
      return 0
    } catch (err) {
      span.setAttribute('status', 'error')
      ctx.stderr.write(`hyp client notice: ${err instanceof Error ? err.message : String(err)}\n`)
      return 1
    }
  })
}

/**
 * Read-only discovery for an adapter whose setup needs an installation root.
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0554#nanoclaw-discovery: explicit or bounded ancestor candidates, never a home crawl
 */
export async function runNanoclawDiscover(argv, ctx) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: { root: { type: 'string' }, json: { type: 'boolean' } },
    positional: ['root'],
  }, STRICT_SHORT_FLAGS)
  if (!('help' in parsed) && !parsed.ok) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  if ('help' in parsed) {
    ctx.stderr.write('Usage: hyp nanoclaw discover [root] [--json]\n')
    return 2
  }
  const candidates = []
  if (typeof parsed.params.root === 'string') candidates.push(path.resolve(ctx.cwd, parsed.params.root))
  else {
    const configured = ctx.config.plugins?.find(plugin => plugin.name === '@hypaware/nanoclaw')?.config?.root
    if (typeof configured === 'string' && path.isAbsolute(configured)) candidates.push(configured)
    let dir = path.resolve(ctx.cwd)
    while (candidates.length < 8) {
      candidates.push(dir)
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return withSpan('client.discover', { component: 'clients', operation: 'discover', client_name: 'nanoclaw' }, async span => {
    const { discoverNanoclawRoots } = await import(new URL('../../../hypaware-core/plugins-workspace/nanoclaw/src/transcripts.js', import.meta.url).href)
    /** @type {string[]} */
    const roots = await discoverNanoclawRoots(candidates)
    span.setAttribute('candidate_count', candidates.length)
    span.setAttribute('root_count', roots.length)
    span.setAttribute('status', roots.length ? 'ok' : 'not_found')
    getLogger('clients').info('client.discover', { component: 'clients', operation: 'discover', client_name: 'nanoclaw', candidate_count: candidates.length, root_count: roots.length, status: roots.length ? 'ok' : 'not_found' })
    if (parsed.params.json) ctx.stdout.write(JSON.stringify({ client: 'nanoclaw', roots, changed: false }) + '\n')
    else {
      ctx.stdout.write(roots.length ? roots.map(root => `NanoClaw installation: ${escapeForDisplay(root)}\n`).join('') : 'No supported NanoClaw v2 Claude installation found in the checked locations.\n')
      ctx.stdout.write('Discovery changes no settings. To record, explicitly add @hypaware/nanoclaw with config.root set to the chosen absolute root, validate config, and restart the daemon.\n')
    }
    return 0
  })
}

/**
 * `hyp detach [client]`
 *
 * Reverses a client's attach. Unlike `attach`, detach does **not**
 * dispatch to a per-adapter hook: it routes through the single core,
 * disk-driven undo (`detachClientFromDisk`), resolved per client via its
 * `clientDescriptor`. That one undo is shared with the daemon
 * reconciler's `reverse()`, so the two can never drift.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0045#part-3-reverse-runs-from-disk-the-marker-is-a-self-describing-undo-record [implements]: manual detach routes through the one core undo via the clientDescriptor, not a per-adapter detach()
 */
export async function runDetach(argv, ctx) {
  return runClientLifecycle('detach', argv, ctx)
}

/**
 * @param {'attach'|'detach'} action
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
async function runClientLifecycle(action, argv, ctx) {
  const parsed = parseClientArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }

  // Detach is the single core, disk-driven undo (LLP 0045 §Part 3): it reverses
  // an on-disk attach from the static client descriptor map (owning plugin +
  // attach_probe), never the live gateway registry. So it must keep working
  // with the @hypaware/ai-gateway capability absent/unloaded: resolve and
  // reverse here, AHEAD of the gateway gate. Attach genuinely needs the live
  // adapter, so it stays gated below.
  if (action === 'detach') {
    const clientDescriptors = await buildClientDescriptorMap(ctx)
    const clientNames = expandDetachClientNames(parsed.client, clientDescriptors)
    if (clientNames.length === 0) {
      const known = [...clientDescriptors.keys()]
      ctx.stderr.write(
        `error: unknown client '${parsed.client}'. Known clients: ${known.join(', ') || '(none)'}\n`
      )
      return 1
    }
    let exitCode = 0
    let refused = false
    for (const name of clientNames) {
      try {
        const descriptor = clientDescriptors.get(name)
        if (!descriptor) {
          ctx.stderr.write(`error: unknown client '${name}'\n`)
          exitCode = 1
          continue
        }
        // The switch is flipped first, and a refusal stops here with the
        // client's settings untouched: org policy that requires the
        // integration leaves nothing half-detached.
        // @ref LLP 0466#central-refuses [implements]: detach refuses whole when the central layer owns the client's plugin
        const recording = await writeClientRecording({
          env: ctx.env,
          plugin: descriptor.plugin,
          recording: false,
          dryRun: parsed.dryRun,
        })
        if (recording.status === 'central_managed' || recording.status === 'failed') {
          const message = recording.status === 'central_managed'
            ? `${name} is managed by your team, which requires it (${descriptor.plugin} is enabled), so it cannot be detached on this machine; ask your HypAware admin, or run 'hyp leave' to leave your team`
            : `could not switch off recording in ${recording.configPath}: ${recording.message ?? 'unknown error'}`
          getLogger('cmd-detach').warn('client.detach.refused', {
            [Attr.COMPONENT]: 'cmd-detach',
            [Attr.OPERATION]: 'client.detach',
            hyp_client: name,
            hyp_plugin: descriptor.plugin,
            status: 'failed',
            error_kind: recording.status === 'central_managed' ? 'central_managed' : 'config_write_failed',
          })
          if (parsed.json) {
            ctx.stdout.write(JSON.stringify({
              status: 'failed',
              action: 'detach',
              client: name,
              dry_run: parsed.dryRun === true,
              error_kind: recording.status === 'central_managed' ? 'central_managed' : 'config_write_failed',
              error: message,
            }) + '\n')
          } else {
            ctx.stderr.write(`error: ${message}\n`)
          }
          refused = true
          exitCode = 1
          continue
        }
        if (name === 'ollama' && !parsed.dryRun) {
          const confirmed = await confirmOllamaRecording({ env: ctx.env, recording: false })
          if (!confirmed.confirmed) {
            const message = 'Recording disabled in configuration; live stop not confirmed. Retry hyp client detach ollama or run hyp daemon stop. Use the preserved direct Ollama host for your next client.'
            if (parsed.json) ctx.stdout.write(JSON.stringify({ status: 'failed', action: 'detach', client: name, recording: false, error_kind: 'recording_barrier_unconfirmed', error: message }) + '\n')
            else ctx.stderr.write(message + '\n')
            if (!parsed.json) await writeOllamaDirectRecovery(ctx)
            exitCode = 1
            continue
          }
        }
        const detached = await detachClientViaCore({
          name,
          descriptor,
          dryRun: parsed.dryRun,
          json: parsed.json,
          recordingSwitch: recording.status,
          ctx,
        })
        if (!parsed.json && detached?.changed === true && detached.settingsPath !== undefined) {
          writeSharedSettingsSiblings({ ctx, name, settingsPath: detached.settingsPath, clientNames, clientDescriptors })
        }
        if (name === 'ollama' && !parsed.json && !parsed.dryRun) await writeOllamaDirectRecovery(ctx)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        ctx.stderr.write(`error: detach client '${name}' failed: ${message}\n`)
        exitCode = 1
      }
    }
    // Zero-residue exit for a user who wants it without uninstalling: routine
    // detach deliberately keeps the CA and its keychain trust so the password
    // dialog stays once-per-machine; `--purge` is the explicit opt-out.
    // @ref LLP 0238#ca-survives-detach [implements]: purge is the explicit removal path, never the default
    // A refused client is still attached and may still route through the
    // proxy, so the CA and its trust stay with it.
    if (parsed.purge && !parsed.dryRun && refused) {
      ctx.stderr.write('Skipped --purge: a client that could not be detached may still use the local CA.\n')
    } else if (parsed.purge && !parsed.dryRun) {
      const purged = await purgeProxyTrustResidue({ ctx })
      // Under --json, stdout is the per-client NDJSON, so the purge lines
      // (diagnostics, not data) go to stderr rather than being dropped.
      const out = parsed.json ? ctx.stderr : ctx.stdout
      for (const line of purged.lines) out.write(`${line}\n`)
    }
    return exitCode
  }

  // A client with no settings to write (Claude Desktop: its lane is the
  // Claude transcript import) registers no adapter, so attach for it is the
  // recording switch alone.
  // `attach all` resumes them here too, since `detach all` switched them off
  // and the adapter loop below never reaches them.
  // @ref LLP 0466#switch [implements]: attach turns recording back on, adapter or not
  let switchOnlyFailed = false
  if (parsed.client === 'all') {
    const descriptorMap = await buildClientDescriptorMap(ctx)
    for (const [name, descriptor] of descriptorMap) {
      if (descriptor.attachProbe || ctx.clients?.getClient(name)) continue
      const resumed = await resumeRecording({ name, descriptor, ctx, parsed })
      if (resumed === 'central_managed') switchOnlyFailed = true
      if (resumed === 'changed' || resumed === 'unchanged') {
        await materializeAttachAssets({ name, descriptorMap, ctx, dryRun: parsed.dryRun, json: parsed.json })
      }
      if (parsed.json && (resumed === 'changed' || resumed === 'central_managed')) {
        ctx.stdout.write(JSON.stringify(resumed === 'changed'
          ? { status: 'ok', action: 'attach', client: name, dry_run: parsed.dryRun === true, changed: true, recording: true }
          : { status: 'failed', action: 'attach', client: name, dry_run: parsed.dryRun === true, error_kind: 'central_managed' }) + '\n')
      }
    }
  } else {
    const descriptorMap = await buildClientDescriptorMap(ctx)
    const descriptor = descriptorMap.get(parsed.client)
    if (descriptor && !descriptor.attachProbe && !(ctx.clients?.getClient(parsed.client))) {
      const resumed = await resumeRecording({ name: parsed.client, descriptor, ctx, parsed })
      if (resumed === 'central_managed') {
        if (parsed.json) {
          ctx.stdout.write(JSON.stringify({
            status: 'failed',
            action: 'attach',
            client: parsed.client,
            dry_run: parsed.dryRun === true,
            error_kind: 'central_managed',
          }) + '\n')
        }
        return 1
      }
      if (resumed === 'changed' || resumed === 'unchanged') {
        // No settings to write, but the client's skills still land: a
        // switch-only client with a skill directory (Hermes) gets them from
        // the one materializer, exactly as an adapter attach does.
        // @ref LLP 0494#skills [implements]: attach writes the marker-owned skill directories
        await materializeAttachAssets({ name: parsed.client, descriptorMap, ctx, dryRun: parsed.dryRun, json: parsed.json })
        if (parsed.json) {
          ctx.stdout.write(JSON.stringify({
            status: 'ok',
            action: 'attach',
            client: parsed.client,
            dry_run: parsed.dryRun === true,
            changed: resumed === 'changed',
            recording: true,
          }) + '\n')
        } else if (resumed === 'unchanged') {
          ctx.stdout.write(`HypAware is already recording ${parsed.client}.\n`)
        }
        return 0
      }
    }
  }

  // Attach dispatches to the per-adapter attach() hook. Gateway-backed
  // clients also receive localEndpoint(); endpoint-free clients do not need
  // the gateway capability.
  // Tracks which single client name (if any) this invocation just enabled
  // through T9's accept path at THIS gate, so the loop below knows to offer
  // T10's backfill consent for it once its attach() actually succeeds.
  // `maybeInteractiveEnableAttach` already refuses `all`, so at
  // most one name can ever be set here.
  let capMissingActivatedName
  /** @type {AiGatewayCapability | undefined} */
  const initialGateway = ctx.capabilities.has('hypaware.ai-gateway', '^2.0.0')
    ? ctx.capabilities.require('hyp-core', 'hypaware.ai-gateway', '^2.0.0')
    : undefined
  const initialClients = mergeClientRegistries(
    ctx.clients,
    /** @type {ClientRegistry | undefined} */ (initialGateway)
  )
  const hasRequestedClient = parsed.client === 'all'
    ? (initialClients?.listClients().length ?? 0) > 0
    : initialClients?.getClient(parsed.client) !== undefined
  if (!hasRequestedClient && !ctx.capabilities.has('hypaware.ai-gateway')) {
    // The capability is absent exactly when no *enabled* plugin pulls the
    // gateway in, which for a catalog-known client means its adapter is not
    // enabled - not that the capability is missing from the install. Ask the
    // static catalog which of the two it is before choosing the wording.
    // @ref LLP 0174#detection [implements]: the capability gate is one of the
    // two failure sites that must report the enablement layer
    const enablement = await resolveAttachEnablementState({ name: parsed.client, ctx })
    // @ref LLP 0174#prompt [implements]: on `not_enabled` with a TTY and no
    // `--json`, offer to enable the adapter instead of failing outright; on
    // acceptance this falls through to the capability now being live
    const promptResult = await maybeInteractiveEnableAttach({ name: parsed.client, ctx, parsed, enablement })
    if (!promptResult.activated) {
      const errorKind = enablement.state === 'unknown' ? 'cap_missing' : enablement.errorKind
      await withSpan(
        `client.${action}`,
        {
          [Attr.COMPONENT]: `cmd-${action}`,
          [Attr.OPERATION]: `client.${action}`,
          client_name: parsed.client,
          hyp_client: parsed.client,
          dry_run: parsed.dryRun === true,
          status: 'failed',
          error_kind: errorKind,
        },
        async () => {
          const message = enablement.state === 'unknown'
            ? `${action} requires the @hypaware/ai-gateway plugin to be installed and activated`
            : enablement.message
          if (parsed.json) {
            ctx.stdout.write(
              JSON.stringify({
                status: 'failed',
                action,
                client: parsed.client,
                dry_run: parsed.dryRun === true,
                error_kind: errorKind,
                error: message,
              }) + '\n'
            )
          } else if (!promptResult.reported) {
            // The prompt already said what happened, in terms of the state it
            // left behind ("the config change already persists ... re-running
            // resumes from the new state"). `enablement.message` was computed
            // before that write and reads "not enabled ... add <plugin> to
            // <config>": printing it under the first line contradicts it and
            // instructs an edit that has already been made. The guided message
            // is for the paths that never wrote anything, which includes a
            // write that itself failed: there the guided remedy is still true
            // and is the only line naming the config path.
            // @ref LLP 0174#prompt [implements]: each step reports its own
            //   failure, so a step that reported one is not re-reported as the
            //   pre-write refusal
            ctx.stderr.write(`error: ${message}\n`)
          }
        },
        { component: `cmd-${action}` }
      )
      return 1
    }
    capMissingActivatedName = parsed.client
  }
  /** @type {AiGatewayCapability | undefined} */
  const gateway = ctx.capabilities.has('hypaware.ai-gateway', '^2.0.0')
    ? ctx.capabilities.require('hyp-core', 'hypaware.ai-gateway', '^2.0.0')
    : undefined
  const clients = mergeClientRegistries(
    ctx.clients,
    /** @type {ClientRegistry | undefined} */ (gateway)
  )

  const clientNames = clients ? expandClientName(parsed.client, clients) : []
  if (parsed.client === 'all' && !parsed.json) {
    // `hyp attach all` never prompts mid-run (a gauntlet of enable questions
    // inside a bulk command is the picker's job, badly reinvented); instead it
    // names every catalog-known client the live registry silently dropped, so
    // the fix is one `hyp attach <name>` away instead of a quiet no-op. The
    // diff is catalog keys minus live keys, so every name here is
    // catalog-known by construction: no `unknown` id can appear, so this
    // needs none of resolveAttachEnablementState's central-vs-local split.
    // Skipped under --json: every other attach path keeps stdout to the
    // single-line machine payload per client, and a bare `note:` line is not
    // that shape (see materializeAttachAssets's own --json stdout suppression
    // for the same convention).
    // @ref LLP 0174#detection [implements]: `hyp attach all` reports known-
    //   but-not-enabled clients as notes instead of dispatching only the
    //   live subset with no explanation
    const catalog = await buildAttachPluginCatalog(ctx)
    const liveNames = new Set(clientNames)
    for (const name of catalog.clientDescriptors.keys()) {
      if (!liveNames.has(name)) {
        ctx.stdout.write(
          `note: ${name} is a known client but its adapter is not enabled; run 'hyp client attach ${name}' to enable it\n`
        )
      }
    }
  }
  if (clientNames.length === 0) {
    const enablement = await resolveAttachEnablementState({ name: parsed.client, ctx })
    if (enablement.state !== 'unknown') {
      reportAttachEnablement({ name: parsed.client, enablement, parsed, ctx })
      return 1
    }
    const known = clients?.listClients().map((c) => c.name) ?? []
    ctx.stderr.write(
      `error: unknown client '${parsed.client}'. Registered clients: ${known.join(', ') || '(none)'}\n`
    )
    return 1
  }

  let exitCode = switchOnlyFailed ? 1 : 0
  /** @type {Map<string, ClientDescriptor> | undefined} */
  let descriptorMap
  for (const name of clientNames) {
    // Set true only when THIS name was activated via T9's accept path in
    // THIS invocation (either gate below), never for a client whose adapter
    // was already enabled coming into this command - that is what confines
    // T10's backfill offer to the accept branch, per its own scope.
    let activatedViaPrompt = name === capMissingActivatedName
    try {
      let client = clients?.getClient(name)
      if (!client) {
        // The gateway is live but this client never registered. That is the
        // second failure site the design names: some other gateway-using
        // plugin is enabled, this client's adapter is not, and reporting it as
        // "unknown" hides the enablement layer that actually explains it.
        // @ref LLP 0174#detection [implements]: a catalog-known but
        // unregistered client reports not_enabled / disabled_central, not unknown
        const enablement = await resolveAttachEnablementState({ name, ctx })
        // @ref LLP 0174#prompt [implements]: the same enable prompt as the
        // capability gate above, reached from the registry-miss site instead
        const promptResult = await maybeInteractiveEnableAttach({ name, ctx, parsed, enablement })
        if (promptResult.activated) {
          // The adapter's own activate() registers it with the SAME `gateway`
          // api object this closure already holds (it is `ctx.capabilities`'
          // live registration, not a snapshot), so re-reading it here sees
          // the just-activated client with no extra capability lookup.
          client = clients?.getClient(name)
          activatedViaPrompt = true
        }
        if (!client) {
          if (enablement.state !== 'unknown') {
            // Same rule as the capability gate above: a prompt that already
            // reported its own step's failure owns the *human* message. Only
            // that line is suppressed, exactly as the capability gate
            // suppresses only its `stderr.write`: the structured warn and the
            // `--json` payload are the machine record of a failed attach and
            // no prompt writes either, so dropping them here would lose the
            // failure from the log and from a scripted caller's output.
            reportAttachEnablement({ name, enablement, parsed, ctx, quiet: promptResult.reported })
            exitCode = 1
            continue
          }
          ctx.stderr.write(`error: unknown client '${name}'\n`)
          exitCode = 1
          continue
        }
      }
      // Before the endpoint is resolved, because an accepted migration
      // restarts the daemon and may move the bound port; the resolution
      // below then discovers the fresh one. A migration failure never fails
      // the attach: base-URL attach is exactly what this install already
      // does, so it stays the fallback.
      // @ref LLP 0244#attach-offers [implements]: attach is the migration verb for a base-URL install whose client attaches by proxy
      if (action === 'attach' && client.requiresEndpoint !== false) {
        try {
          await maybeOfferProxyModeMigration({ name, ctx, parsed })
        } catch (migrationErr) {
          ctx.stderr.write(
            `warning: proxy-mode migration failed (${migrationErr instanceof Error ? migrationErr.message : String(migrationErr)}); ` +
            `attaching by base URL instead\n`
          )
        }
      }
      // In dry-run mode the gateway source may not be started yet,
      // so `localEndpoint()` could throw. Fall back to a placeholder
      // endpoint: adapters are expected to short-circuit before
      // touching it.
      let endpoint
      if (client.requiresEndpoint === false) {
        endpoint = undefined
      } else if (!gateway) {
        throw new Error(`attach client '${name}' requires the @hypaware/ai-gateway plugin`)
      } else if (parsed.dryRun) {
        try {
          endpoint = gateway.localEndpoint()
        } catch {
          endpoint = configuredGatewayEndpoint(ctx.config) ?? 'http://127.0.0.1:0'
        }
      } else {
        try {
          endpoint = gateway.localEndpoint()
        } catch {
          endpoint = configuredGatewayEndpoint(ctx.config)
          if (!endpoint) {
            // No gateway bound in this process and no configured `listen` to
            // fall back on: the default daemon-managed install (an unpinned
            // gateway binds the well-known default port, or its ephemeral
            // fallback when that port was taken - LLP 0114 - so only the
            // running daemon knows the proven port).
            // The daemon persists that bound port to status.json, so discover
            // it - guarded by a daemon-liveness check - instead of guessing or
            // reporting the internal endpoint error.
            // @ref LLP 0045#part-1-the-client-seam-in-the-reconcile-context: manual attach without a configured listen defers to the daemon; probe disk, don't guess a port
            // @ref LLP 0086#manual-attach-reads-the-live-port [implements]: hyp attach falls back to status.json sources[].details.port before giving up
            const stateRoot = readObservabilityEnv(ctx.env).stateDir
            const liveEndpoint = resolveLiveGatewayEndpointFromStatus({ stateRoot })
            descriptorMap ??= await buildClientDescriptorMap(ctx)
            const descriptor = descriptorMap.get(name)
            const homeDir = ctx.env.HOME ?? os.homedir()
            const probe = descriptor
              ? await probeClientAttachFromDescriptor({ descriptor, homeDir, env: ctx.env })
              : { attached: false, settingsPath: undefined, port: undefined }

            // "Already attached" means attached at the live port, in a marker
            // format the client still accepts, and for Claude in the adapter's
            // current OTEL mode. A proxy marker at the same gateway port must
            // still reach client.attach(), which owns the proxy-to-OTEL
            // migration. When no live endpoint is discoverable (daemon not
            // running) keep the pre-#277 behavior for every mode: a present
            // marker is a no-op success, an absent one the actionable error.
            //
            // The marker format is the same shape of drift as the mode. A
            // pre-schema marker can carry a reserved `hooks` key in managed
            // entries or malformed-value backups, and a marker written under
            // `npx hypaware` records a hook command that runs the CLI from a
            // cache npm prunes (issue #1607), all while still sitting at the
            // live port with the right mode and assets, so nothing else here
            // can see it. Re-attach rewrites the marker, which is the whole
            // migration, and it is gated on a live endpoint for the same reason
            // the mode check is: with no endpoint to attach at, failing is worse
            // than the no-op this branch already gives.
            // @ref LLP 0086#already-attached-validates-the-live-port [implements]: the already-attached branch compares recorded vs live port; a stale-port marker re-attaches
            // @ref LLP 0262#migration [implements]: a proxy-attached Claude is stale even when its gateway port is current
            const livePort = portFromEndpoint(liveEndpoint)
            /** @param {typeof probe} p */
            const isCurrent = (p) =>
              p.attached === true &&
              (name !== 'claude' || liveEndpoint === undefined || p.mode === 'otel') &&
              (liveEndpoint === undefined || p.markerFormatStale !== true) &&
              (liveEndpoint === undefined ||
                (p.port !== undefined && p.port === livePort))
            let alreadyCurrent = isCurrent(probe)
            // The probe above ran without the key lock, so a detach or a
            // reconcile reverse may have undone the settings while this
            // process waited for it. Re-probe under the lock, and re-arm only
            // if the client is still current; otherwise fall through to a real
            // attach (or the no-endpoint give-up) instead of reporting an
            // attach that is no longer on disk (#224).
            // @ref LLP 0295#both-success-exits [implements]: the re-arm runs at whichever success exit the explicit re-run takes, ahead of the asset tail so an asset failure cannot swallow it
            // @ref LLP 0523#two-locks [implements]: the already-current exit decides and re-arms under the key lock
            if (alreadyCurrent && descriptor) {
              alreadyCurrent = await withAttachKeyLock({ name, ctx }, async () => {
                const recheck = await probeClientAttachFromDescriptor({ descriptor, homeDir, env: ctx.env })
                if (!isCurrent(recheck)) return false
                await rearmRefusedAttachMarker({ name, ctx, dryRun: false })
                return true
              })
            }
            if (alreadyCurrent) {
              getLogger('cmd-attach').info('client.attach.daemon_managed', {
                [Attr.COMPONENT]: 'cmd-attach',
                [Attr.OPERATION]: 'client.attach',
                hyp_client: name,
                status: 'ok',
                changed: false,
                attached: true,
              })
              if (parsed.json) {
                ctx.stdout.write(
                  JSON.stringify({
                    status: 'ok',
                    action: 'attach',
                    client: name,
                    dry_run: false,
                    changed: false,
                    attached: true,
                    ...(probe.settingsPath !== undefined ? { settings_path: probe.settingsPath } : {}),
                  }) + '\n'
                )
              } else {
                ctx.stdout.write(
                  `${name} is already attached${probe.settingsPath !== undefined ? ` (${probe.settingsPath})` : ''}; ` +
                  `the daemon manages attach for this install, so only its assets are refreshed.\n`
                )
              }
              // The three tails below `client.attach()` are reached from here
              // too, because this branch is a successful attach: it is the
              // exit an explicit `hyp client attach <client>` takes on a
              // daemon-managed install, the shape an operator most often runs
              // it on. Skipping them made this the one path where the re-arm
              // LLP 0186 specifies never happens and where LLP 0174's step-4
              // offer, the whole point of the accept path that just ran, is
              // never made.
              //
              // Reached with the settings already in place rather than freshly
              // written, which changes nothing any tail depends on: the
              // re-arm's precondition is an explicit `hyp client attach` that
              // succeeded (LLP 0295 scopes it to the manual re-run, not to a
              // write having happened), and the offer's is that this
              // invocation enabled the adapter. With a live endpoint the
              // marker was validated against it, so "already correct" is the
              // same fact as "just written"; with no live endpoint to compare
              // against, a present marker is a no-op success by the pre-#277
              // rule above, and this is still the explicit re-run the re-arm
              // is scoped to.
              //
              // Ordered re-arm before materialize, the same order the
              // freshly-wired exit below uses. `materializeAttachAssets`
              // swallows a per-copy failure, but not everything it does is
              // guarded (the plan read, the prune pass, the digest of an
              // installed asset), and a throw there lands in the loop's outer
              // catch: with the re-arm second, an asset-tail failure would
              // leave the `refused` marker short-circuiting the reconciler
              // after exactly the explicit re-run the user reached for, until
              // some later release bumps the re-arm generation past it (LLP
              // 0364). The re-arm cannot fail the other way round, since it
              // logs and swallows its own marker error (only a key lock it
              // cannot get within the bounded wait fails it, before any write).
              // (The re-arm itself ran above, under the key lock that decided
              // this exit.)
              if (await resumeRecording({ name, ctx, parsed }) === 'central_managed') exitCode = 1
              // The settings are already wired, but attach means settings *and*
              // assets, and this branch is the one an operator on a
              // daemon-managed install actually reaches. Short-circuiting past
              // the materialization would make `hyp client attach` install nothing on
              // exactly the install shape it is most often run on,
              // reintroducing the split this change removes. Idempotent and
              // cheap, so running it on a no-op attach costs a stat pass.
              // @ref LLP 0107#every-attach [implements]: every attach path
              //   materializes, including the one with nothing left to wire
              await materializeAttachAssets({ name, descriptorMap, ctx, dryRun: false, json: parsed.json })
              // @ref LLP 0174#prompt [implements]: step 4's backfill consent
              //   follows the accept path to whichever attach exit it reaches
              if (activatedViaPrompt) {
                await maybeBackfillAfterEnable({ name, ctx })
              }
              continue
            }
            if (liveEndpoint) {
              // A live daemon endpoint we can (re)attach at: either not attached,
              // or attached at a now-stale port. Fall through to client.attach,
              // which is idempotent and re-points the client at the live port.
              endpoint = liveEndpoint
            } else {
              // Which give-up message to show hinges on whether a daemon
              // service is installed at all: an install-but-unstarted daemon
              // just needs `hyp daemon start`, but with no service installed
              // that command has nothing to start, so the message must also
              // point at `hyp daemon install`.
              // @ref LLP 0174#bootstrap-floor [implements]: "config exists but no daemon is installed" extends the endpoint give-up message instead of attach gaining daemon orchestration
              const { serviceDaemonStatus } = await import('../daemon/install.js')
              const daemonStatus = await serviceDaemonStatus({ homeDir })
              const message = daemonStatus.installed
                ? `cannot resolve the gateway endpoint: the gateway is not running in this ` +
                  `process and no ai-gateway 'listen' address is configured. Start the daemon ` +
                  `(hyp daemon start) so it can attach clients, or set 'listen' in the ai-gateway config.`
                : `cannot resolve the gateway endpoint: the gateway is not running in this ` +
                  `process and no ai-gateway 'listen' address is configured, and no daemon ` +
                  `service is installed on this machine. Run 'hyp daemon install' then ` +
                  `'hyp daemon start' so it can attach clients, or set 'listen' in the ` +
                  `ai-gateway config.`
              getLogger('cmd-attach').warn('client.attach.no_endpoint', {
                [Attr.COMPONENT]: 'cmd-attach',
                [Attr.OPERATION]: 'client.attach',
                hyp_client: name,
                status: 'failed',
                error_kind: 'no_endpoint',
              })
              if (parsed.json) {
                ctx.stdout.write(
                  JSON.stringify({
                    status: 'failed',
                    action: 'attach',
                    client: name,
                    dry_run: false,
                    error_kind: 'no_endpoint',
                    error: message,
                  }) + '\n'
                )
                exitCode = 1
                continue
              }
              throw new Error(message)
            }
          }
        }
      }
      const attachAndRearm = async () => {
        await client.attach({
          endpoint,
          config: {},
          stdout: ctx.stdout,
          stderr: ctx.stderr,
          dryRun: parsed.dryRun,
          json: parsed.json,
        })
        await rearmRefusedAttachMarker({ name, ctx, dryRun: parsed.dryRun === true })
      }
      // The settings write and the re-arm run under the client's key lock, so
      // a reconcile reversing this key waits for them rather than interleaving
      // with them. A dry run writes nothing, so it takes no lock.
      // @ref LLP 0523#two-locks [implements]: an explicit attach holds the key lock across its settings write and re-arm
      if (parsed.dryRun === true) await attachAndRearm()
      else await withAttachKeyLock({ name, ctx }, attachAndRearm)
      if (await resumeRecording({ name, ctx, parsed }) === 'central_managed') exitCode = 1
      // Attach wires a client into HypAware, and its registered skills and
      // subagents are part of that wiring: manual attach skipping them was the
      // inconsistency, not the norm (the wizard has always treated
      // attach-plus-skills as one unit). No marker is recorded, so these copies
      // are the user's own and `hyp detach` leaves them in place.
      // @ref LLP 0107#every-attach [implements]: manual attach materializes the
      //   client's assets, the same set the reconciler's attach installs
      descriptorMap ??= await buildClientDescriptorMap(ctx)
      await materializeAttachAssets({
        name,
        descriptorMap,
        ctx,
        dryRun: parsed.dryRun === true,
        json: parsed.json,
      })
      // @ref LLP 0174#prompt [implements]: step 4, backfill consent, only for
      // a client T9's accept branch just enabled in this same invocation -
      // the registered-state attach path above (activatedViaPrompt false)
      // is completely unchanged
      if (activatedViaPrompt) {
        await maybeBackfillAfterEnable({ name, ctx })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`error: ${action} client '${name}' failed: ${message}\n`)
      // The class and code only: the message can quote a settings file.
      const code = /** @type {{ code?: unknown }} */ (err ?? {}).code
      getLogger(`cmd-${action}`).warn(`client.${action}.failed`, {
        [Attr.COMPONENT]: `cmd-${action}`,
        [Attr.OPERATION]: `client.${action}`,
        [Attr.STATUS]: 'failed',
        [Attr.ERROR_KIND]: typeof code === 'string' ? code : err instanceof Error ? err.name : 'unknown',
        hyp_client: name,
        dry_run: parsed.dryRun === true,
      })
      exitCode = 1
    }
  }
  return exitCode
}

/**
 * Re-arm a `refused` attach marker after a successful manual attach, the only
 * re-arm one gets in this pass: after it, the next reconcile pass must stop
 * short-circuiting on the marker and re-`perform()` the request key.
 *
 * Scoped to a `refused` marker, and skipped on `--dry-run`, on purpose. A
 * `done` marker is the only record naming the files an org-driven attach
 * installed, so clearing it would strand them past any later `hyp client detach`,
 * which reads exactly this marker to know what to remove (LLP 0138#marker-undo).
 * A `failed` marker needs no help: nothing short-circuits it, so the next pass
 * already retries it. And a dry run must leave the marker store exactly as it
 * found it, the same way the detach path returns before its own clear under
 * `--dry-run`.
 *
 * The re-arm itself is a drop only when the marker records no
 * `installed_assets`. One that carries them is the same undo record a `done`
 * marker is (a refusal on a re-`perform()` carries the earlier successful
 * attach's copies forward), so it is rewritten to `failed` rather than
 * dropped: same re-arm, record intact. That branch lives in
 * `rearmRefusedActionMarker` beside the store it rewrites.
 *
 * Best-effort: a marker-store I/O failure must never fail the attach that just
 * succeeded. The caller holds the key's {@link withAttachKeyLock}.
 *
 * A function rather than an inline block because attach has two success
 * exits, the freshly-wired one and the daemon-managed already-current one, and
 * the second silently had no re-arm at all while this lived in the first.
 *
 * @ref LLP 0186#re-arm-explicit-hyp-attach-re-run-only [implements]: an explicit hyp client attach re-arms a refused marker, and only that; the reconciler never re-arms one on its own
 * @param {{ name: string, ctx: CommandRunContext, dryRun: boolean }} args
 * @returns {Promise<void>}
 */
async function rearmRefusedAttachMarker({ name, ctx, dryRun }) {
  if (dryRun) return
  try {
    await rearmRefusedActionMarker({
      stateRoot: readObservabilityEnv(ctx.env).stateDir,
      kind: 'attach',
      requestKey: name,
    })
  } catch (markerErr) {
    getLogger('cmd-attach').warn('client.attach.marker_retract_failed', {
      hyp_client: name,
      error_kind: 'marker_retract_failed',
      detail: markerErr instanceof Error ? markerErr.message : String(markerErr),
    })
  }
}

/**
 * Run `fn` holding the attach key lock for client `name`, the lock the daemon's
 * reconciler holds around its own attach and reverse of the same key. A wait
 * is said out loud on stderr (stdout may be a `--json` payload), and is
 * bounded: a lock left by a killed `hyp` breaks once it ages past the stale
 * age, and a live holder past twice that fails the command with the lock path.
 *
 * @template T
 * @param {{ name: string, ctx: CommandRunContext }} args
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @ref LLP 0523#bounded-wait [implements]: the CLI says it is waiting, and a dead holder costs a bounded wait
 */
export async function withAttachKeyLock({ name, ctx }, fn) {
  return withClientActionLock(
    {
      stateRoot: readObservabilityEnv(ctx.env).stateDir,
      kind: 'attach',
      requestKey: name,
      onWait: () => {
        ctx.stderr.write(`waiting for another hyp process working on client '${name}'...\n`)
        getLogger('cmd-attach').warn('client.action_lock.wait', {
          [Attr.COMPONENT]: 'cmd-attach',
          [Attr.OPERATION]: 'client_action.lock',
          hyp_client: name,
          status: 'waiting',
        })
      },
    },
    fn
  )
}

/**
 * Resolve *why* `name` cannot be attached right now, so the failure names the
 * enablement layer instead of dead-ending on "unknown client".
 *
 * Three states, per design LLP 0174 #detection:
 * `unknown` (no bundled or installed plugin contributes this client at all -
 * keep whichever "unknown client" wording the calling gate already prints),
 * `not_enabled` (the static catalog knows the client but the effective config
 * never enabled its owning plugin, or disabled it in the *local* layer, which
 * the user can fix), and `disabled_central` (a fleet-managed central entry
 * names the plugin disabled, and LLP 0031's additive merge drops any local
 * entry with that name, so telling the user to edit their config would be a
 * lie).
 *
 * The message names one blocking plugin from the adapter's dependency closure
 * (LLP 0531): a disabled, unresolved, or absent dependency, a plugin that
 * failed to activate, or a config that could not be read, each with its own
 * repair. The codes stay the two above.
 *
 * Reads the static bundled+installed catalog, never the live gateway registry:
 * this runs precisely when the registry cannot answer, either because the
 * `hypaware.ai-gateway` capability is absent or because the adapter that would
 * have registered the client never activated.
 *
 * `../cli/dispatch.js` is imported dynamically because it re-enters this module
 * through `./core_commands.js`; a static edge here would close that cycle for
 * every `hyp` invocation to serve one cold error path.
 *
 * @ref LLP 0174#detection [implements]: attach's failure paths distinguish
 * unknown client / known-but-not-enabled / registered, instead of reporting
 * every non-registered name as unknown
 * @param {{ name: string, ctx: CommandRunContext }} args
 * @returns {Promise<
 *   { state: 'unknown' } |
 *   { state: 'not_enabled' | 'disabled_central', errorKind: string, message: string }
 * >}
 */
async function resolveAttachEnablementState({ name, ctx }) {
  /** @type {PluginCatalog} */
  let catalog
  try {
    catalog = await buildAttachPluginCatalog(ctx)
  } catch {
    return { state: 'unknown' }
  }
  const descriptor = catalog.clientDescriptors.get(name)
  if (!descriptor) return { state: 'unknown' }

  const obsEnv = readObservabilityEnv(ctx.env)
  const configPath = ctx.env.HYP_CONFIG
    ? path.resolve(ctx.env.HYP_CONFIG)
    : defaultConfigPath(obsEnv.hypHome)
  const rerun = `then re-run 'hyp client attach ${name}'`
  /** @type {Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>> | undefined} */
  let layered
  /** @type {typeof classifyInactiveState | undefined} */
  let classify
  try {
    classify = (await import('../cli/dispatch.js')).classifyInactiveState
    layered = await resolveLayeredConfigFromDisk({
      stateRoot: obsEnv.stateDir,
      configPath,
      knownPlugins: catalog.pluginMetadata,
      knownDatasets: catalog.knownDatasets,
    })
  } catch { /* classified as unreadable below */ }
  // A missing file is a real state (nothing enabled there); a layer that
  // exists but cannot be read cannot prove what it enables or disables.
  const unreadable = [layered?.localLoaded, layered?.centralLoaded]
    .find((loaded) => loaded && !loaded.ok && loaded.errorKind !== 'config_missing')
  if (!layered || !classify || unreadable) {
    // @ref LLP 0531#unreadable [implements]: no owner is invented for a
    // config that could not be read
    const unreadablePath = unreadable && !unreadable.ok ? unreadable.configPath : configPath
    return {
      state: 'not_enabled',
      errorKind: 'adapter_not_enabled',
      message:
        `the ${name} adapter is not active, and its enablement cannot be classified because ` +
        `${unreadablePath} could not be read; run 'hyp config validate' for why, ${rerun}`,
    }
  }

  const picker = catalog.pickerDescriptors.get(name)
  const seeds = [descriptor.plugin, ...(picker ? resolveSingleSourceEnablement(picker).pluginNames : [])]
  const effectivePlugins = layered.effective?.plugins ?? []
  const enabled = new Set(effectivePlugins.filter((p) => p.enabled !== false).map((p) => p.name))
  const { closure, unresolved } = attachDependencyClosure({ seeds, catalog, enabled })
  const classifyState = classify
  const layeredConfig = layered
  /** @param {string} plugin */
  const stateOf = (plugin) =>
    enabled.has(plugin) ? 'enabled' : classifyState(layeredConfig, plugin)

  // @ref LLP 0531#one-blocker [implements]: exactly one blocking plugin,
  // the most binding state first, then closure order (the adapter leads)
  const central = closure.find((plugin) => stateOf(plugin) === 'disabled-central')
  if (central) {
    return {
      state: 'disabled_central',
      errorKind: 'adapter_disabled_central',
      message: central === descriptor.plugin
        ? `the ${name} adapter is managed by your team, which has disabled it; ` +
          `a local config cannot override that`
        : `the ${name} adapter needs ${central}, which is managed by your team and disabled; ` +
          `a local config cannot override that`,
    }
  }
  const local = closure.find((plugin) => stateOf(plugin) === 'disabled-local')
  if (local) {
    const subject = local === descriptor.plugin
      ? `the ${name} adapter's plugin ${local} is disabled`
      : `the ${name} adapter needs ${local}, which is disabled`
    return {
      state: 'not_enabled',
      errorKind: 'adapter_not_enabled',
      message:
        `${subject} in ${configPath}; set "enabled": true on its plugins[] entry ` +
        `and run 'hyp daemon restart', ${rerun}`,
    }
  }
  const missing = unresolved[0]
  if (missing) {
    return {
      state: 'not_enabled',
      errorKind: 'adapter_not_enabled',
      message: missing.kind === 'plugin'
        ? `the ${name} adapter needs ${missing.name}, which is not installed on this machine; ` +
          `install it with 'hyp plugin install ${missing.name}', ${rerun}`
        : `the ${name} adapter needs the ${missing.name} capability, which no installed plugin ` +
          `provides; install a plugin that provides it (see 'hyp plugin list'), ${rerun}`,
    }
  }
  const absent = closure.find((plugin) => stateOf(plugin) === 'absent')
  if (absent) {
    const subject = absent === descriptor.plugin
      ? `the ${name} adapter is not enabled on this install`
      : `the ${name} adapter needs ${absent}, which is not enabled on this install`
    return {
      state: 'not_enabled',
      errorKind: 'adapter_not_enabled',
      message:
        `${subject}; enable it with 'hyp setup', ` +
        `or add ${absent} to ${configPath} and run 'hyp daemon restart', ${rerun}`,
    }
  }

  // Every plugin the adapter needs is configured and enabled, so the config
  // is not the problem: this run could not activate one of them.
  // @ref LLP 0531#not-live [implements]: name the plugin that failed and the
  // loader's safe kind, never its thrown message
  const failed = (ctx.activations ?? []).find((outcome) => !outcome.ok && closure.includes(outcome.plugin.name))
  if (failed) {
    return {
      state: 'not_enabled',
      errorKind: 'adapter_not_enabled',
      message:
        `the ${name} adapter is enabled, but ${failed.plugin.name} failed to activate this run ` +
        `(${loaderActivationKind(failed.errorKind)}); run 'hyp status' for why, ${rerun}`,
    }
  }
  const live = new Set((ctx.plugins ?? []).map((plugin) => plugin.name))
  const inactive = closure.find((plugin) => ctx.failedPlugins?.includes(plugin)) ??
    closure.find((plugin) => !live.has(plugin)) ??
    descriptor.plugin
  return {
    state: 'not_enabled',
    errorKind: 'adapter_not_enabled',
    message:
      `the ${name} adapter is enabled, but ${inactive} is not active this run; ` +
      `run 'hyp status' for why, ${rerun}`,
  }
}

/**
 * The plugins `seeds` need, in breadth-first order from the seeds:
 * `requires.plugins` by name, and `requires` capabilities through a catalog
 * provider, preferring one the effective config already enables (the same
 * two edges the boot closure in `../cli/dispatch.js` follows). The catalog is finite and every name is
 * visited once, so a dependency cycle terminates; a name the catalog does not
 * know, or a capability nothing provides, is returned in `unresolved` instead
 * of being walked.
 *
 * @param {{ seeds: string[], catalog: PluginCatalog, enabled: Set<string> }} args
 * @returns {{ closure: string[], unresolved: { kind: 'plugin' | 'capability', name: string }[] }}
 */
function attachDependencyClosure({ seeds, catalog, enabled }) {
  /** @type {Map<string, string[]>} */
  const providers = new Map()
  for (const [plugin, meta] of catalog.pluginMetadata) {
    for (const cap of Object.keys(meta.provides ?? {})) {
      const list = providers.get(cap)
      if (list) list.push(plugin)
      else providers.set(cap, [plugin])
    }
  }
  /** @type {string[]} */
  const closure = []
  /** @type {{ kind: 'plugin' | 'capability', name: string }[]} */
  const unresolved = []
  const seen = new Set()
  const missingCaps = new Set()
  const queue = [...seeds]
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]
    if (seen.has(current)) continue
    seen.add(current)
    const meta = catalog.pluginMetadata.get(current)
    if (!meta) {
      unresolved.push({ kind: 'plugin', name: current })
      continue
    }
    closure.push(current)
    queue.push(...(catalog.plugins.get(current)?.requiresPlugins ?? []))
    for (const cap of Object.keys(meta.requires ?? {})) {
      const candidates = providers.get(cap)
      if (candidates) {
        queue.push(candidates.find((plugin) => enabled.has(plugin)) ?? candidates[0])
      } else if (!missingCaps.has(cap)) {
        missingCaps.add(cap)
        unresolved.push({ kind: 'capability', name: cap })
      }
    }
  }
  return { closure, unresolved }
}

/**
 * Report a resolved `not_enabled` / `disabled_central` attach refusal on the
 * two registry-miss sites, in the same `--json` payload shape every other
 * attach failure in this file uses (the capability gate renders its own
 * because it also owns the failure span).
 *
 * `quiet` drops only the human stderr line, for the caller whose enable
 * prompt already printed a truer one; the structured warn and the `--json`
 * payload always run, because no prompt writes either and they are the only
 * machine-readable record that this attach failed.
 *
 * @param {{
 *   name: string,
 *   enablement: { state: 'not_enabled' | 'disabled_central', errorKind: string, message: string },
 *   parsed: { dryRun: boolean, json: boolean },
 *   ctx: CommandRunContext,
 *   quiet?: boolean,
 * }} args
 * @returns {void}
 */
function reportAttachEnablement({ name, enablement, parsed, ctx, quiet = false }) {
  getLogger('cmd-attach').warn('client.attach.adapter_inactive', {
    [Attr.COMPONENT]: 'cmd-attach',
    [Attr.OPERATION]: 'client.attach',
    hyp_client: name,
    status: 'failed',
    [Attr.ERROR_KIND]: enablement.errorKind,
  })
  if (parsed.json) {
    ctx.stdout.write(
      JSON.stringify({
        status: 'failed',
        action: 'attach',
        client: name,
        dry_run: parsed.dryRun === true,
        error_kind: enablement.errorKind,
        error: enablement.message,
      }) + '\n'
    )
    return
  }
  if (quiet) return
  ctx.stderr.write(`error: ${enablement.message}\n`)
}

/**
 * The `not_enabled` accept/decline gate, reached from both registry-miss
 * sites in `runClientLifecycle`'s attach branch. Interactive-only: every
 * other caller (scripts, `--json`, `hyp attach all`'s bulk loop, a
 * `disabled_central` refusal) must see the SAME failure it saw before this
 * task existed, so this returns `{ activated: false }` immediately for
 * anything that is not a bare, interactive, single-client `not_enabled` ask.
 *
 * Decline and every early return are zero-side-effect by construction: none
 * of them reach {@link enableClientAdapter}, so there is no write, no backup,
 * and no restart to undo.
 *
 * `reported` distinguishes the two ways this can answer "not activated".
 * Every early return, the decline, and a failed config write leave the disk
 * exactly as the caller's pre-write guided error describes it, so that error
 * is still the right thing to print: `reported` stays false. The failures
 * *after* the write landed (a failed `restart`/`wait` step, and an
 * incomplete in-process activation) have already described the state they
 * left on disk, which that same guided error would deny: `reported` is true
 * there, and the caller prints nothing more.
 *
 * @ref LLP 0174#bootstrap-floor [implements]: no local config file at all
 * skips the prompt outright and falls through to the caller's existing
 * `not_enabled` refusal (which already names `hyp init`) rather than asking
 * a question with nothing on disk to add an entry to
 * @ref LLP 0174#prompt [implements]: the enable/attach accept path - guarded
 * write (T8), then this same process's own kernel picks up the newly written
 * plugin(s) through the activation seam so `attach()` still runs in one
 * invocation
 * @param {{
 *   name: string,
 *   ctx: CommandRunContext,
 *   parsed: { client: string, json: boolean, dryRun: boolean },
 *   enablement: { state: 'unknown' } | { state: 'not_enabled' | 'disabled_central', errorKind: string, message: string },
 * }} args
 * @returns {Promise<{ activated: boolean, reported?: boolean }>}
 */
async function maybeInteractiveEnableAttach({ name, ctx, parsed, enablement }) {
  // `disabled_central` never reaches this prompt (LLP 0174 #detection): a
  // fleet-managed disable has no local remedy, so asking would offer a fix
  // that cannot work. `unknown` means the catalog does not know this client
  // at all, which this prompt has nothing to enable either.
  if (enablement.state !== 'not_enabled') return { activated: false }
  // `hyp attach all` never prompts mid-run (see the call site's own comment);
  // a bare `all` reaching here would ask once per missing client
  // with no way to say "no" to the rest.
  if (parsed.client === 'all') return { activated: false }
  if (parsed.json || !isTty(ctx.stdin)) return { activated: false }
  // `--dry-run` is this command's "tell me, change nothing" mode (the same
  // promise `detachClientViaCore`'s own dry-run branch keeps), and the accept
  // path is the least dry thing in the file: a config write, a daemon
  // restart, and a real backfill import. Refuse the question rather than
  // offer one whose yes would break the flag - a dry run reports the guided
  // error, and the user re-runs without the flag to act on it.
  if (parsed.dryRun) return { activated: false }

  const obsEnv = readObservabilityEnv(ctx.env)
  const configPath = ctx.env.HYP_CONFIG
    ? path.resolve(ctx.env.HYP_CONFIG)
    : defaultConfigPath(obsEnv.hypHome)
  if (!(await configFileExists(configPath))) return { activated: false }

  const catalog = await buildAttachPluginCatalog(ctx)
  const descriptor = catalog.pickerDescriptors.get(name)
  if (!descriptor) return { activated: false }

  const { pluginNames, entries } = resolveSingleSourceEnablement(descriptor)
  if (entries.length === 0) return { activated: false }
  // The same "never prompt when there is nothing to add" floor the missing
  // config file establishes, applied to the two other shapes it takes on a
  // config that does exist. `enableClientAdapter`'s write is additive by
  // contract, so it appends nothing for a name already known to the config,
  // and neither shape below is repairable by an append - the question would
  // promise an enable the write cannot deliver, and land a no-op rewrite plus
  // a stray backup and an untrue "enabled the <name> adapter" line on the way
  // to the same refusal. Fall through to the caller's guided error instead,
  // which names `hyp init` (the flow that does rewrite an existing entry).
  // @ref LLP 0174#bootstrap-floor [constrained-by]: the prompt is only ever
  // offered where the additive write can actually change the outcome
  if (await enableWriteCannotDeliver({ ctx, configPath, catalog, pluginNames })) {
    return { activated: false }
  }
  const primary = descriptor.compose?.plugin?.name ?? descriptor.plugin
  const rest = pluginNames.filter((pluginName) => pluginName !== primary)
  const depSuffix = rest.length > 0 ? ` (and ${rest.join(', ')})` : ''

  // @ref LLP 0174#openclaw [implements]: OpenClaw's enable question names the
  // periodic sweep import up front instead of reusing the generic wording,
  // because enabling it is not attach-shaped like every other adapter here -
  // it also starts a background backfill the user has not consented to yet
  const question =
    name === 'openclaw'
      ? `The OpenClaw adapter is not enabled on this install. Enabling it starts a periodic sweep ` +
        `that will import existing OpenClaw session history within about 5 minutes. ` +
        `Enable ${primary}${depSuffix} now? [Y/n] `
      : `The ${capitalizeClientLabel(name)} adapter is not enabled on this install. Attaching requires ` +
        `it. Enable ${primary}${depSuffix} now? [Y/n] `

  const accepted = await askYesNo(ctx, question, { defaultYes: true })
  if (!accepted) {
    getLogger('cmd-attach').info('client.attach.enable_prompt', {
      [Attr.COMPONENT]: 'cmd-attach',
      [Attr.OPERATION]: 'client.attach',
      hyp_client: name,
      status: 'ok',
      accepted: false,
    })
    return { activated: false }
  }

  const result = await enableClientAdapter({
    name,
    entries,
    ctx,
    knownPlugins: catalog.pluginMetadata,
    knownDatasets: catalog.knownDatasets,
  })
  if (!result.ok) {
    reportEnableFailure({ name, result, ctx })
    // Only a failure *below* the write owns the caller's message. Its report
    // describes state that now exists on disk ("the config change already
    // persists"), which the caller's pre-write guided error would deny. A
    // failed write is the other shape {@link reportEnableFailure} documents:
    // it changed nothing, so that guided error is still true, and it is the
    // only line that names the config path and the manual remedy. Suppressing
    // it there would leave "the config write failed; nothing changed" with no
    // next step.
    return { activated: false, reported: (result.failedStep ?? 'write') !== 'write' }
  }

  // The write and (if a daemon is installed) the restart already landed; what
  // remains is making THIS process's own kernel see the plugin(s) the config
  // now names, so `client.attach()` below runs in the same invocation instead
  // of asking the user to re-run the command.
  // @ref LLP 0139#seam-fresh-activation [constrained-by]: reuses the
  // dispatch-miss seam's activation primitive rather than adding a second one
  await ctx.activatePluginClosure(pluginNames)
  const allLive = pluginNames.every((pluginName) => ctx.plugins.some((p) => p.name === pluginName))
  if (!allLive) {
    ctx.stderr.write(
      `error: enabled the ${name} adapter (config updated${result.daemonInstalled ? ' and daemon restarted' : ''}), ` +
      `but could not activate it in this process; re-run 'hyp client attach ${name}' to finish\n`
    )
    getLogger('cmd-attach').warn('client.attach.enable_activate_failed', {
      [Attr.COMPONENT]: 'cmd-attach',
      [Attr.OPERATION]: 'client.attach',
      hyp_client: name,
      status: 'failed',
      [Attr.ERROR_KIND]: 'activation_incomplete',
    })
    return { activated: false, reported: true }
  }

  getLogger('cmd-attach').info('client.attach.enable_prompt', {
    [Attr.COMPONENT]: 'cmd-attach',
    [Attr.OPERATION]: 'client.attach',
    hyp_client: name,
    status: 'ok',
    accepted: true,
    added_plugins: result.addedPlugins.join(','),
  })
  return { activated: true }
}

/**
 * The LLP 0244 migration offer: a base-URL install whose client attaches by
 * proxy gets one yes/no question, and a yes switches the install before the
 * attach proceeds (config write, daemon restart, bind wait, CA wait, via
 * `enableGatewayProxyMode`). Everything that is not an interactive,
 * single-client, wet-run attach gets today's behavior, with one stderr note
 * naming the interactive command when the switch would have applied:
 * migration is a one-time human decision, not something automation acquires
 * (LLP 0233's "never by inference, by upgrade, or as a side effect").
 *
 * The offer is keyed on the *config*, not the CA: a stale CA with
 * `proxy_mode` off means an earlier proxy install was half-unwound, and the
 * config write is still the repair the gateway's own stale-CA warning asks
 * for.
 *
 * No bundled picker row declares `gateway_proxy_mode` since LLP 0262: the
 * `claude` row was the only one, and dropped it when its attach became
 * otel-only. The rule stays generic for any client still captured by the
 * proxy (LLP 0243's composition rule is unchanged); what it must never do is
 * fire for a client whose attach repoints no base URL, because every clause
 * of the question below would then be false.
 *
 * Never throws into the attach: the caller downgrades any escape to a
 * warning, because base-URL attach is what this install already does and
 * remains the working fallback.
 *
 * The question names the config write and the restart, and says where the CA
 * is trusted. It no longer promises a macOS trust dialog: no production path
 * calls the trust-store writer since the claude attach went otel-only, so a
 * yes mints the CA and stops there.
 *
 * @ref LLP 0244#attach-offers [implements]: one consented question, default no, naming the config write and the restart
 * @ref LLP 0244#central-managed [implements]: a fleet-owned gateway block reports instead of prompting
 * @ref LLP 0244#non-interactive [implements]: non-TTY and --json attaches never migrate; they emit the one-line pointer
 * @param {{ name: string, ctx: CommandRunContext, parsed: { client: string, dryRun: boolean, json: boolean } }} args
 * @returns {Promise<void>}
 */
async function maybeOfferProxyModeMigration({ name, ctx, parsed }) {
  // A dry run changes nothing and promises nothing, so it says nothing.
  // `hyp client attach all` never prompts mid-run either (same posture as
  // maybeInteractiveEnableAttach above), but it does not return here: it
  // falls through to the one-line pointer below, because LLP 0244
  // #non-interactive owes every non-migrating attach shape the line naming
  // what was skipped and the command that migrates.
  if (parsed.dryRun) return

  const catalog = await buildAttachPluginCatalog(ctx)
  const descriptor = catalog.pickerDescriptors.get(name)
  if (descriptor?.compose?.gateway_proxy_mode !== true) return

  // The effective config this process booted with decides whether there is
  // anything to offer. An entry the LLP 0174 enable path appended seconds ago
  // is not in `ctx.config`, but it is also a bare entry with no `proxy_mode`,
  // so the answer is the same either way and the enable function re-reads
  // disk before writing.
  const effectiveGateway = (ctx.config?.plugins ?? []).find(
    (entry) => entry.name === '@hypaware/ai-gateway'
  )
  if (effectiveGateway?.config?.proxy_mode === true) return

  const log = getLogger('cmd-attach')

  // A fleet-owned gateway block has no local remedy, so report instead of
  // asking a question whose yes cannot land (the same reason
  // `disabled_central` never reaches the enable prompt). Ownership is
  // decided by the central layer NAMING the gateway plugin: a local entry
  // can exist beside it and still be dropped by the LLP 0031 merge, so its
  // presence proves nothing. This note replaces the interactive-terminal
  // pointer too - pointing a fleet host at a terminal would promise a
  // migration the local CLI cannot deliver.
  // @ref LLP 0244#central-managed [implements]: a fleet-owned gateway block reports, never prompts, in every attach shape
  const obsEnv = readObservabilityEnv(ctx.env)
  const configPath = ctx.env.HYP_CONFIG
    ? path.resolve(ctx.env.HYP_CONFIG)
    : defaultConfigPath(obsEnv.hypHome)
  /** @type {Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>> | undefined} */
  let layered
  try {
    // Same metadata the accept path hands `enableGatewayProxyMode`, so the
    // two resolutions of the same layers can never disagree about validity.
    // (Central *detection* reads the loaded central document, which needs no
    // metadata; the metadata keeps the merged `effective` view honest.)
    layered = await resolveLayeredConfigFromDisk({
      stateRoot: obsEnv.stateDir,
      configPath,
      knownPlugins: catalog.pluginMetadata,
      knownDatasets: catalog.knownDatasets,
    })
  } catch {
    // Unresolvable layers prove nothing; fall through to the local file view.
  }
  const centralGateway = (layered?.centralConfig?.plugins ?? []).find(
    (entry) => entry.name === '@hypaware/ai-gateway'
  )
  if (centralGateway) {
    ctx.stderr.write(
      `note: this install attaches ${name} by base URL, and its gateway config is ` +
      `managed by your team; ask your HypAware admin to enable proxy_mode to switch it\n`
    )
    return
  }

  if (parsed.client === 'all' || parsed.json || !isTty(ctx.stdin)) {
    ctx.stderr.write(
      `note: this install attaches ${name} by base URL; run 'hyp client attach ${name}' in an ` +
      `interactive terminal to switch it to proxy mode\n`
    )
    return
  }

  const localLoaded = await loadConfigFile(configPath)
  const localGateway = localLoaded.ok
    ? (localLoaded.config.plugins ?? []).find((entry) => entry.name === '@hypaware/ai-gateway')
    : undefined
  if (!localGateway) {
    // No gateway in any layer: the attach ladder below owns that error.
    return
  }

  const accepted = await askYesNo(
    ctx,
    `${capitalizeClientLabel(name)} can attach through HypAware's local HTTPS proxy instead of a ` +
    `repointed base URL, which keeps Remote Control working. Switching writes proxy_mode ` +
    `into the local config and restarts the daemon, which mints the HypAware Local CA; ` +
    `nothing adds that CA to a system trust store, so the client trusts it through its own ` +
    `settings. Switch this install to proxy mode now? [Y/n] `,
    { defaultYes: true }
  )
  if (!accepted) {
    ctx.stderr.write(
      `keeping the base-URL attach; re-run 'hyp client attach ${name}' to switch later\n`
    )
    log.info('client.attach.proxy_migration', {
      [Attr.COMPONENT]: 'cmd-attach',
      [Attr.OPERATION]: 'client.attach',
      hyp_client: name,
      status: 'ok',
      accepted: false,
    })
    return
  }

  const result = await enableGatewayProxyMode({
    ctx,
    knownPlugins: catalog.pluginMetadata,
    knownDatasets: catalog.knownDatasets,
  })
  log.info('client.attach.proxy_migration', {
    [Attr.COMPONENT]: 'cmd-attach',
    [Attr.OPERATION]: 'client.attach',
    hyp_client: name,
    status: result.ok ? 'ok' : 'failed',
    accepted: true,
    outcome: result.outcome,
    ...(result.failedStep ? { failed_step: result.failedStep } : {}),
  })
  if (result.ok && result.outcome === 'enabled') {
    if (result.daemonInstalled) {
      ctx.stdout.write(`✓ proxy mode enabled (config updated, daemon restarted)\n`)
    } else {
      ctx.stdout.write(
        `✓ proxy_mode written to ${result.configPath}; no daemon service is installed, so ` +
        `start one (hyp daemon install, hyp daemon start) and re-run 'hyp client attach ${name}'\n`
      )
    }
    return
  }
  if (result.outcome === 'already') return
  ctx.stderr.write(
    `warning: could not switch to proxy mode` +
    `${result.message ? ` (${result.message})` : ''}` +
    `${result.backupPath ? `; the previous config was backed up at ${result.backupPath}` : ''}; ` +
    `attaching by base URL instead\n`
  )
}

/**
 * Step 4 of design LLP 0174 #prompt: after T9's accept path enables and
 * attaches a client in this same invocation, offer to import its local
 * history too, with the identical question the init finale asks (T5's
 * exported `defaultBackfillConsentPromptFactory`), so accepting "enable"
 * does not also silently skip "backfill". Only ever called for a client
 * `activatedViaPrompt` marked true - a client whose adapter was already
 * enabled coming into this command takes the unchanged registered-state
 * attach path and never reaches this function at all.
 *
 * No question is asked at all when there is nothing to run: OpenClaw is
 * excluded outright (its own enable question, LLP 0174 #openclaw, already
 * disclosed and started the periodic sweep that imports its history within
 * about 5 minutes - asking again here would contradict that disclosure
 * rather than reuse it), and any other client with no provider registered
 * in `ctx.backfills` has nothing this step could import. Declining, like
 * the finale's own decline, leaves history unimported with no further
 * action; a prompt failure (including a TUI cancel) degrades to the same
 * "leave it unimported" outcome rather than turning an attach that already
 * succeeded into a failed exit code. A run failure is reported to stderr
 * and swallowed for the same reason.
 *
 * @ref LLP 0174#prompt [implements]: step 4, "backfill consent", reusing
 * the finale's own question and `runBackfillProvider` path instead of a
 * second bespoke one
 * @ref LLP 0174#openclaw [constrained-by]: OpenClaw's step 4 is a
 * disclosure, not a question, so it never reaches this prompt
 * @param {{ name: string, ctx: CommandRunContext }} args
 * @returns {Promise<void>}
 */
async function maybeBackfillAfterEnable({ name, ctx }) {
  if (name === 'openclaw') return
  const provider = ctx.backfills?.get?.(name)
  if (!provider) return

  const retentionDays = resolveRetentionDays({ flag: undefined, config: ctx.config })
  const until = new Date().toISOString()
  const ask = defaultBackfillConsentPromptFactory({
    ...(ctx.stdin ? { stdin: ctx.stdin } : {}),
    stdout: ctx.stdout,
    env: ctx.env,
  })

  let consent = false
  try {
    consent = await ask({ providers: [name], retentionDays })
  } catch {
    consent = false
  }

  getLogger('cmd-attach').info('client.attach.backfill_prompt', {
    [Attr.COMPONENT]: 'cmd-attach',
    [Attr.OPERATION]: 'client.attach',
    hyp_client: name,
    status: 'ok',
    accepted: consent,
  })
  if (!consent) {
    ctx.stdout.write(`backfill ${name}: skipped (declined)\n`)
    return
  }

  try {
    ctx.stdout.write(`backfill ${name}: importing local history…\n`)
    const result = await runBackfillProvider({ ctx, provider: name, dryRun: false, retentionDays, until })
    ctx.stdout.write(`backfill ${name}: ${describeBackfillResult(result)}\n`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`backfill ${name} failed: ${message}\n`)
  }
}

/**
 * Same existence probe {@link prepareLocalConfigWrite} uses internally, so
 * the bootstrap floor (LLP 0174 #bootstrap-floor) and the guarded write agree
 * on what "no local config file" means.
 *
 * @param {string} configPath
 * @returns {Promise<boolean>}
 */
async function configFileExists(configPath) {
  try {
    await fs.access(configPath)
    return true
  } catch {
    return false
  }
}

/**
 * Whether the additive enable write would leave the config exactly as
 * inactive as it found it, in which case the prompt has nothing to offer.
 *
 * Two shapes, both of them "known but not enabled" states an *append* cannot
 * repair, and both judged against the same name set `enableClientAdapter`
 * skips on (the **effective** merge union the local file, so an entry the
 * merge dropped still counts as physically present):
 *
 * - **Present but `enabled: false`.** The entry exists, so nothing is
 *   appended and the flag keeping the plugin out of the boot selection
 *   survives untouched. Both layers count deliberately: a locally disabled
 *   entry and a centrally-disabled one alike. So does every requested name,
 *   not just the adapter - a disabled `@hypaware/ai-gateway` starves the
 *   adapter just as effectively.
 * - **Every requested name already present.** `toAppend` is empty, so the
 *   write is a byte-identical rewrite. The config already says what the
 *   prompt would make it say, and whatever is keeping the plugin from
 *   activating is not something attach can write its way out of.
 *
 * An unresolvable config layer answers `false`: it cannot prove either shape,
 * and `enableClientAdapter`'s own read is what refuses a write it cannot make
 * safely.
 *
 * @param {{
 *   ctx: CommandRunContext,
 *   configPath: string,
 *   catalog: PluginCatalog,
 *   pluginNames: string[],
 * }} args
 * @returns {Promise<boolean>}
 */
async function enableWriteCannotDeliver({ ctx, configPath, catalog, pluginNames }) {
  try {
    const layered = await resolveLayeredConfigFromDisk({
      stateRoot: readObservabilityEnv(ctx.env).stateDir,
      configPath,
      knownPlugins: catalog.pluginMetadata,
      knownDatasets: catalog.knownDatasets,
    })
    const wanted = new Set(pluginNames)
    const effectiveEntries = layered.effective?.plugins ?? []
    if (effectiveEntries.some((entry) => wanted.has(entry.name) && entry.enabled === false)) {
      return true
    }
    const localLoaded = await loadConfigFile(configPath)
    const present = new Set([
      ...effectiveEntries.map((entry) => entry.name),
      ...(localLoaded.ok ? (localLoaded.config.plugins ?? []).map((entry) => entry.name) : []),
    ])
    return pluginNames.every((pluginName) => present.has(pluginName))
  } catch {
    return false
  }
}

/**
 * @param {string} name
 * @returns {string}
 */
function capitalizeClientLabel(name) {
  return name.length > 0 ? name.charAt(0).toUpperCase() + name.slice(1) : name
}

/**
 * Report `enableClientAdapter`'s failure in the same `--json` / stderr shape
 * as the rest of this file's attach failures.
 *
 * Per design `#prompt`'s "each step reports its own failure" paragraph, the
 * two shapes are deliberately different:
 *
 * - **The write itself failed** (`failedStep === 'write'`, the default when
 *   `enableClientAdapter` returns no `failedStep` at all): nothing else was
 *   attempted, so the message says only that the write failed and that
 *   nothing changed. There is no `backupPath` to name here - a write that
 *   never landed never had anything worth backing up.
 * - **The write landed but a later step (`restart` / `wait`) did not**: the
 *   message names the failed step by name, states that the config change
 *   already persists, and names the `.bak-<ts>` backup path
 *   `enableClientAdapter` returned, so a re-run of `hyp attach <name>` knows
 *   it is resuming from real on-disk state, not repeating a no-op.
 *
 * @ref LLP 0174#prompt [implements]: per-step failure reporting and the
 * resumability instruction on a partial (write-succeeded) failure
 * @param {{ name: string, result: ClientEnableResult, ctx: CommandRunContext }} args
 * @returns {void}
 */
function reportEnableFailure({ name, result, ctx }) {
  const failedStep = result.failedStep ?? 'write'
  getLogger('cmd-attach').warn('client.attach.enable_failed', {
    [Attr.COMPONENT]: 'cmd-attach',
    [Attr.OPERATION]: 'client.attach',
    hyp_client: name,
    status: 'failed',
    [Attr.ERROR_KIND]: `enable_${failedStep}_failed`,
  })
  const detail = result.message ?? 'unknown error'
  const message = failedStep === 'write'
    ? `could not enable the ${name} adapter: the config write failed (${detail}); nothing changed`
    : `could not enable the ${name} adapter: the ${failedStep} step failed (${detail}). ` +
      `The config change already persists` +
      (result.backupPath ? ` (config backed up to ${result.backupPath})` : '') +
      `; re-running 'hyp client attach ${name}' resumes from the new state.`
  ctx.stderr.write(`error: ${message}\n`)
}

/**
 * Materialize one manually attached client's skills and subagents. A thin wrap
 * of {@link materializeClientAssets} with `hyp attach`'s stream conventions,
 * called from both attach exits - the one that wired the settings and the
 * daemon-managed one that found nothing left to wire - so neither can quietly
 * become the path that installs no assets.
 *
 * @param {{
 *   name: string,
 *   descriptorMap: Map<string, ClientDescriptor>,
 *   ctx: CommandRunContext,
 *   dryRun: boolean,
 *   json: boolean,
 * }} args
 * @returns {Promise<void>}
 */
async function materializeAttachAssets({ name, descriptorMap, ctx, dryRun, json }) {
  const homeDir = ctx.env.HOME ?? os.homedir()
  await materializeClientAssets({
    clients: [name],
    descriptors: descriptorMap,
    homeDir,
    stateRoot: clientAssetStateRoot(ctx.env, homeDir),
    skills: ctx.skills,
    agents: ctx.agents,
    ...(ctx.failedPlugins?.length ? { failedPlugins: ctx.failedPlugins } : {}),
    dryRun,
    // Under --json the adapter's one-line machine payload stays the only thing
    // on stdout, so the per-copy progress lines are suppressed.
    ...(json ? {} : { stdout: ctx.stdout }),
    stderr: ctx.stderr,
  })
}

/**
 * Reverse a client's attach from disk: the single core undo
 * (`detachClientFromDisk`). The manual `hyp detach` command and the
 * daemon reconciler's `reverse()` both route through this one
 * implementation, resolved per client via its `descriptor` (owning
 * plugin + `attach_probe`), so there is no per-adapter detach for the
 * one undo to drift from. Emits a `client.detach` span and the same
 * `done`/`no-op` output shape callers grep.
 *
 * Reversing an attach is settings *and* assets: this routine drops the attach
 * marker, and that marker is the only record of the skills and subagents an
 * org-driven attach copied, so it removes them before it clears it. Every
 * caller gets that - the manual `hyp detach` and `hyp leave`'s per-client
 * reversal alike - because the read-then-remove lives here, next to the clear,
 * rather than in one caller (LLP 0138 #marker-undo).
 *
 * `quiet` suppresses this routine's own stdout prose, warnings included, and
 * hands the full result back instead: a quiet caller takes on the duty of
 * rendering `result.warning` and `result.restoredPaths` itself, because those
 * lines can be the only surviving copy of what the undo left behind. The
 * asset-refusal stderr writes stay unconditional either way.
 *
 * `quietNoop` is the narrower cut, for a caller that still wants the prose:
 * it suppresses only the human "nothing to do" line, for the callers that
 * reverse a whole set of markers rather than the one client a user named.
 * `hyp leave` runs this over every attach marker on disk, and a client with
 * nothing left to reverse must not narrate a settings file the user may never
 * have had (#627). It changes nothing else, and never the `--json` payload,
 * which carries `changed` for exactly this distinction. It is moot under
 * `quiet`, which already withholds every stdout line this routine writes.
 *
 * @param {{
 *   name: string,
 *   descriptor: ClientDescriptor | undefined,
 *   dryRun: boolean,
 *   json: boolean,
 *   quiet?: boolean,
 *   quietNoop?: boolean,
 *   recordingSwitch?: ClientRecordingWriteResult['status'],
 *   ctx: CommandRunContext,
 * }} args
 * @returns {Promise<DetachFromDiskResult | undefined>}
 * @ref LLP 0045#part-3-reverse-runs-from-disk-the-marker-is-a-self-describing-undo-record [implements]: manual detach is the disk-driven core undo, resolved via the clientDescriptor; one undo, shared with the reconciler reverse()
 */
export async function detachClientViaCore({ name, descriptor, dryRun, json, quiet, quietNoop, recordingSwitch, ctx }) {
  if (!descriptor) {
    throw new Error(`no client descriptor for '${name}'; cannot reverse its attach from disk`)
  }
  const homeDir = ctx.env.HOME ?? os.homedir()
  return withSpan(
    'client.detach',
    {
      [Attr.PLUGIN]: descriptor.plugin,
      [Attr.OPERATION]: 'client.detach',
      client_name: name,
      hyp_client: name,
      dry_run: dryRun === true,
    },
    async (span) => {
      if (dryRun) {
        span.setAttribute('status', 'ok')
        span.setAttribute('restored', false)
        const settingsPath = descriptor.attachProbe
          ? resolveClientSettingsPath(name, descriptor.attachProbe.settings_file, ctx.env, homeDir)
          : undefined
        if (json) {
          ctx.stdout.write(
            JSON.stringify({
              status: 'ok',
              action: 'detach',
              client: name,
              dry_run: true,
              ...(settingsPath !== undefined ? { settings_path: settingsPath } : {}),
              changed: false,
              ...(recordingSwitch !== undefined ? { recording: false } : {}),
            }) + '\n'
          )
        } else {
          ctx.stdout.write(
            `(dry-run) Would detach ${name}${settingsPath !== undefined ? ` from ${settingsPath}` : ''}` +
            `${recordingSwitch === 'changed' ? ' and stop recording it' : ''}\n`
          )
        }
        return
      }
      try {
        // The settings undo, the asset removal and the marker retraction run
        // under this client's key lock, the same lock the reconciler holds
        // around its attach and reverse, so a pass that read the marker before
        // this detach cannot re-commit it after (#224).
        // @ref LLP 0523#two-locks [implements]: detach holds the key lock across the disk undo and the marker clear
        return await withAttachKeyLock({ name, ctx }, async () => {
          const result = await detachClientFromDisk({
            descriptor,
            homeDir,
            env: ctx.env,
          })
          const restored = result.changed === true
          span.setAttribute('status', 'ok')
          span.setAttribute('restored', restored)
          if (restored) {
            getLogger('cmd-detach').info('client.detach.write', {
              hyp_client: name,
              hyp_plugin: descriptor.plugin,
              settings_path: result.settingsPath,
              changed: true,
            })
          }
          if (!quiet) writeCoreDetachOutput({ ctx, name, json, quietNoop, recordingSwitch, result })
          const stateRoot = readObservabilityEnv(ctx.env).stateDir

          // Retract the attach marker so the CLI undo and the marker store stay in
          // sync, mirroring the reconciler's reverse() after its own disk undo,
          // including reverse()'s probe-less exception. `changed:false` is
          // overloaded: for a probe-HAVING descriptor it means "settings already
          // clean" (safe to clear a stale marker over them); for a probe-LESS
          // descriptor it means "cannot reverse, no probe to replay" (#212). In
          // that probe-less case reverse() KEEPS the marker (records a failed
          // reverse) rather than orphaning the settings attach() wrote, so we gate
          // on `attachProbe` and do the same: only a probe-having client
          // (changed:true OR already-clean) has its marker cleared; a probe-less
          // one keeps it. Without this retraction a manual detach reverses the
          // settings but leaves an orphaned `done` attach marker, and the next
          // `hyp join`'s forward gap short-circuits on it and never re-attaches the
          // client (#217). A marker we cannot retract fails the detach: the
          // settings undo landed, but the stale `done` marker it leaves is that
          // same #217 block, so the command must not report a clean detach.
          // @ref LLP 0045#part-3-reverse-runs-from-disk-the-marker-is-a-self-describing-undo-record [implements]: manual detach retracts its attach marker via the one core undo's store (probe-less keeps it, like reverse()), so CLI and reconciler reverse cannot drift (#212/#217)
          //
          // The skills and subagents an org-driven attach installed come off its
          // marker, and the retraction below clears that marker, so they have to
          // be read and removed first: a detach that dropped the marker without
          // them would strand the files with nothing left on disk naming them.
          // Removal is marker-driven, never registry-driven, so a user's own
          // `hyp attach` / `hyp skills install` copy (which records no marker)
          // survives. Gated on the same `attachProbe` the retraction is: a
          // probe-less client keeps its marker, and the reconciler's reverse()
          // likewise refuses to touch assets it cannot un-wire the settings for.
          // @ref LLP 0107#reversal [implements]: detach removes the assets the org
          //   installed, exactly as it reverses the settings edits
          //
          // A removal that failed and one that was refused are not the same
          // outcome, so they do not share a resolution. An I/O failure may
          // succeed next run: keep the marker, fail the command, say so. A
          // containment refusal is deterministic - the recorded path and the
          // client's directories are both fixed - so it re-refuses forever, and
          // keeping the marker for it would make the undo permanently
          // unfinishable while leaving a `done` marker whose settings effect is
          // already reversed, the stale marker that blocks a later re-attach
          // (#217). Refusals print the paths and let the marker go, the same
          // degradation `hyp leave` already makes when the plugin is gone and
          // there are no directories to bound a delete.
          // @ref LLP 0138#refusal-is-not-failure [implements]: keep the marker
          //   for a removal that can still succeed; name what it leaves when not
          let assetFailure = ''
          if (descriptor.attachProbe) {
            const marker = readClientActionStatus({ stateRoot }).byKind.attach?.[name]
            const installedAssets = readInstalledAssets(marker)
            if (installedAssets.length > 0) {
              const { removed, failed } = await removeClientAssets(
                installedAssets,
                clientAssetBaseDirs(descriptor, homeDir)
              )
              if (removed.length > 0 && !json && !quiet) {
                ctx.stdout.write(`  Removed ${removed.length} org-installed asset(s)\n`)
              }
              const detail = failed.map((f) => `${f.dest} (${f.reason})`).join(', ')
              if (failed.some((f) => f.retryable)) {
                assetFailure =
                  `detached '${name}', but ${failed.length} installed asset(s) could not be removed: ${detail}` +
                  ' - kept the attach marker so a re-run can retry them'
              } else if (failed.length > 0) {
                // stderr, and unconditionally: this is the last moment these
                // paths are named anywhere, and under --json stdout is the
                // machine payload alone.
                ctx.stderr.write(
                  `warning: ${failed.length} recorded asset(s) refused and left in place - remove them by hand:\n`
                )
                for (const f of failed) ctx.stderr.write(`  ${f.dest} (${f.reason})\n`)
              }
            }
          }
          // A probe-less client has no marker, so the block above never runs for
          // it. Where its asset directories are its own (Hermes), the install
          // ledger is the record instead: it removes only the paths HypAware wrote
          // whose bytes are still ours, and leaves everything else in the
          // directory. A shared directory (Claude Desktop shares `.claude/skills`
          // with Claude) keeps the LLP 0107 behaviour and is left alone.
          // @ref LLP 0494#skills [implements]: detach removes only the marker-owned skill directories
          if (!descriptor.attachProbe) {
            const owned = await removeOwnedClientAssets({
              client: name,
              descriptors: await buildClientDescriptorMap(ctx),
              homeDir,
              stateRoot: clientAssetStateRoot(ctx.env, homeDir),
              skills: ctx.skills,
              agents: ctx.agents,
              stderr: ctx.stderr,
            })
            if (owned && owned.removed.length > 0 && !json && !quiet) {
              ctx.stdout.write(`  Removed ${owned.removed.length} installed skill(s)\n`)
            }
          }
          if (descriptor.attachProbe && assetFailure.length === 0) {
            try {
              await clearClientActionMarker({
                stateRoot,
                kind: 'attach',
                requestKey: name,
              })
            } catch (markerErr) {
              const detail = markerErr instanceof Error ? markerErr.message : String(markerErr)
              getLogger('cmd-detach').warn('client.detach.marker_retract_failed', {
                hyp_client: name,
                hyp_plugin: descriptor.plugin,
                error_kind: 'marker_retract_failed',
                detail,
              })
              // @ref LLP 0523#detach-reports-the-marker [implements]: a marker that survives its own undo fails the detach
              throw new Error(
                `detached '${name}', but its attach marker could not be cleared: ${detail}` +
                ` - re-run the detach to retry, or a later attach may be skipped`
              )
            }
          }
          if (assetFailure.length > 0) throw new Error(assetFailure)
          return result
        })
      } catch (err) {
        span.setAttribute('status', 'failed')
        span.setAttribute('restored', false)
        throw err
      }
    },
    { component: 'cmd-detach' }
  )
}

/**
 * Reverse every known client's attach from disk, quietly, and report only what
 * actually changed.
 *
 * This is the sweep `hyp daemon uninstall` runs. Removing the service strands
 * every attached client on a gateway port that stops answering, and a client
 * pointed at a dead `ANTHROPIC_BASE_URL` does not degrade to talking to
 * Anthropic directly - it fails every request. So the level-4 exit finishes the
 * level-1 exit rather than leaving the machine in that state.
 *
 * Every known client is asked, not just the ones this process can prove are
 * attached: the core undo is already an honest no-op on a client that was never
 * attached (`changed: false`), so asking is cheaper and more truthful than a
 * second probe, and the returned `detached` list is exactly the set that had
 * something to reverse. Per-client failures are collected rather than thrown so
 * one wedged client cannot strand the rest still attached.
 *
 * Each `detached` entry carries the undo's own `warning` and `restoredPaths`
 * forward. The sweep runs the undo quiet, so these fields are the only copy of
 * notices like "overridden externally; leaving in place" - a caller that drops
 * them reports a detach as clean when the user still has a file to fix.
 *
 * @param {CommandRunContext} ctx
 * @returns {Promise<{
 *   detached: { name: string, settingsPath?: string, removed?: string, restoredValue?: string, restoredPaths?: string[], warning?: string }[],
 *   failed: { name: string, message: string }[],
 *   purgeLines: string[],
 * }>}
 * @ref LLP 0206#d1 [implements]: uninstalling the service detaches the clients it was serving
 */
export async function detachAllClientsFromDisk(ctx) {
  /** @type {{ name: string, settingsPath?: string, removed?: string, restoredValue?: string, restoredPaths?: string[], warning?: string }[]} */
  const detached = []
  /** @type {{ name: string, message: string }[]} */
  const failed = []
  const descriptors = await buildClientDescriptorMap(ctx)
  for (const [name, descriptor] of descriptors) {
    try {
      const result = await detachClientViaCore({
        name,
        descriptor,
        dryRun: false,
        json: false,
        quiet: true,
        ctx,
      })
      if (result?.changed === true) {
        detached.push({
          name,
          ...(result.settingsPath !== undefined ? { settingsPath: result.settingsPath } : {}),
          ...(result.removed !== undefined ? { removed: result.removed } : {}),
          ...(result.restoredValue !== undefined ? { restoredValue: result.restoredValue } : {}),
          ...(result.restoredPaths !== undefined ? { restoredPaths: result.restoredPaths } : {}),
          ...(result.warning !== undefined ? { warning: result.warning } : {}),
        })
      }
    } catch (err) {
      failed.push({ name, message: err instanceof Error ? err.message : String(err) })
    }
  }
  // Uninstall is the exit that ends the machine's trust grant: routine detach
  // keeps the CA and its keychain trust, so this sweep is where both must go,
  // or an uninstalled machine is left trusting a signing key with no owner.
  // @ref LLP 0238#ca-survives-detach [implements]: uninstall removes what detach keeps
  const purged = await purgeProxyTrustResidue({ ctx })
  return { detached, failed, purgeLines: purged.lines }
}

/**
 * Clients that share one managed settings file (the Antigravity CLI and
 * Desktop load the same plugin manifest) lose it together when either is
 * detached. Name each sibling that is still recording, so the user learns its
 * plugin is gone and how to restore it.
 *
 * @param {{
 *   ctx: CommandRunContext,
 *   name: string,
 *   settingsPath: string,
 *   clientNames: string[],
 *   clientDescriptors: Map<string, ClientDescriptor>,
 * }} args
 */
function writeSharedSettingsSiblings({ ctx, name, settingsPath, clientNames, clientDescriptors }) {
  const homeDir = ctx.env.HOME ?? os.homedir()
  for (const [sibling, descriptor] of clientDescriptors) {
    if (sibling === name || clientNames.includes(sibling) || !descriptor.attachProbe) continue
    if (resolveClientSettingsPath(sibling, descriptor.attachProbe.settings_file, ctx.env, homeDir) !== settingsPath) continue
    if (!createClientRecordingPolicyReader({ env: ctx.env, plugin: descriptor.plugin })().recording) continue
    ctx.stdout.write(`  This also removed the plugin for ${sibling}, which is still recording. Run 'hyp attach ${sibling}' to restore it.\n`)
  }
}

/**
 * Render the core detach output: machine-readable JSON when `json` is
 * set, otherwise human prose. The shape mirrors the retired adapter
 * output (`status`/`action`/`client`/`settings_path`/`changed`) so
 * callers that grepped it keep working.
 *
 * @param {{
 *   ctx: CommandRunContext,
 *   name: string,
 *   json: boolean,
 *   quietNoop?: boolean,
 *   recordingSwitch?: ClientRecordingWriteResult['status'],
 *   result: {
 *     changed: boolean,
 *     settingsPath?: string,
 *     removed?: string,
 *     restoredValue?: string,
 *     restoredPaths?: string[],
 *     warning?: string,
 *   },
 * }} args
 */
function writeCoreDetachOutput({ ctx, name, json, quietNoop, recordingSwitch, result }) {
  const settingsPath = result.settingsPath
  // `recordingSwitch` is set only by `hyp client detach`, the one caller that
  // turns recording off (LLP 0466); leave and uninstall reverse settings only.
  const stoppedRecording = recordingSwitch === 'changed'
  const notRecording = recordingSwitch !== undefined
  if (json) {
    /** @type {Record<string, unknown>} */
    const payload = {
      status: 'ok',
      action: 'detach',
      client: name,
      dry_run: false,
      changed: result.changed === true,
    }
    if (settingsPath !== undefined) payload.settings_path = settingsPath
    if (result.removed !== undefined) payload.removed = result.removed
    if (result.restoredValue !== undefined) payload.restored_value = result.restoredValue
    if (result.restoredPaths !== undefined) payload.restored_paths = result.restoredPaths
    if (result.warning !== undefined) payload.warning = result.warning
    if (notRecording) payload.recording = false
    if (stoppedRecording) payload.recording_changed = true
    ctx.stdout.write(JSON.stringify(payload) + '\n')
    return
  }
  if (result.changed === true || stoppedRecording) {
    ctx.stdout.write(`✓ Detached ${name}${settingsPath !== undefined && result.changed === true ? ` (${settingsPath})` : ''}\n`)
    if (result.removed !== undefined) ctx.stdout.write(`  Removed ${result.removed}\n`)
    if (result.restoredValue !== undefined) ctx.stdout.write(`  Restored ${result.restoredValue}\n`)
    // Named by path, never by value: this is the block attach repaired, and a
    // malformed `env` is exactly where an API key ends up (LLP 0163). Silence
    // here meant a detach that rewrote a block said only "✓ Detached".
    for (const restoredPath of result.restoredPaths ?? []) {
      ctx.stdout.write(`  Restored ${restoredPath} from the marker's malformed-block backup\n`)
    }
    if (result.warning !== undefined) ctx.stdout.write(`  warning: ${result.warning}\n`)
    if (notRecording) writeNotRecordingReceipt(ctx, name)
  } else if (notRecording) {
    ctx.stdout.write(`HypAware is not recording ${name}; nothing to do.\n`)
    ctx.stdout.write(`  Run 'hyp client attach ${name}' to record it.\n`)
  } else if (quietNoop !== true) {
    // `changed: false` from a disk-driven undo means "this client's settings
    // hold nothing of ours", which is an answer when the user named the client
    // and noise when a sweep is walking every marker it can find (#627). Only
    // the sweeps pass `quietNoop`; `hyp detach <client>` still reports, since
    // this line is the whole of its output on an already-clean client.
    ctx.stdout.write(
      `No HypAware marker found${settingsPath !== undefined ? ` in ${settingsPath}` : ''}; nothing to do.\n`
    )
  }
}

/**
 * Turn a client's recording switch back on after an attach succeeded (LLP
 * 0466). Reports only a change: an attach of a client that was never
 * detached prints nothing new. A failed write is a warning, not an attach
 * failure: the settings are wired, and `hyp status` names the contradiction.
 * A central entry that turns recording off is reported as an error: the
 * caller fails the attach, since recording stays off.
 *
 * @param {{ name: string, descriptor?: ClientDescriptor, ctx: CommandRunContext, parsed: { dryRun: boolean, json: boolean } }} args
 * @returns {Promise<ClientRecordingWriteResult['status'] | undefined>}
 */
async function resumeRecording({ name, ctx, parsed, ...args }) {
  const descriptor = args.descriptor ?? (await buildClientDescriptorMap(ctx)).get(name)
  if (!descriptor) return undefined
  const result = await writeClientRecording({
    env: ctx.env,
    plugin: descriptor.plugin,
    recording: true,
    dryRun: parsed.dryRun,
  })
  if (result.status === 'changed') {
    getLogger('cmd-attach').info('client.attach.recording_resumed', {
      [Attr.COMPONENT]: 'cmd-attach',
      [Attr.OPERATION]: 'client.attach',
      hyp_client: name,
      hyp_plugin: descriptor.plugin,
      dry_run: parsed.dryRun,
      status: 'ok',
    })
    if (!parsed.json) {
      ctx.stdout.write(parsed.dryRun
        ? `(dry-run) Would resume recording ${name}\n`
        : `✓ HypAware is recording ${name} again.\n`)
    }
  } else if (result.status === 'failed') {
    ctx.stderr.write(`warning: could not switch recording back on in ${result.configPath}: ${result.message ?? 'unknown error'}\n`)
  } else if (result.status === 'central_managed' && !parsed.json) {
    ctx.stderr.write(`error: recording for ${name} is managed by your team, which has turned it off (recording: false on ${descriptor.plugin}); ask your HypAware admin\n`)
  }
  return result.status
}

/**
 * The two lines every `hyp client detach` receipt ends with: what stopped,
 * what was kept, and the way back.
 *
 * @param {CommandRunContext} ctx
 * @param {string} name
 */
function writeNotRecordingReceipt(ctx, name) {
  ctx.stdout.write(`  HypAware stopped recording ${name}. Recorded history is kept; 'hyp purge' deletes it.\n`)
  ctx.stdout.write(`  Run 'hyp client attach ${name}' to record it again.\n`)
}

/**
 * Parse an optional positional client name plus
 * `--dry-run`, and `--json` from argv.
 * @param {string[]} argv
 */
function parseClientArgs(argv) {
  /** @type {{ client: string, dryRun: boolean, json: boolean, purge: boolean, error?: string }} */
  const r = { client: 'claude', dryRun: false, json: false, purge: false }
  /** @type {string | undefined} */
  let requestedClient
  /**
   * @param {string | undefined} value
   * @returns {boolean}
   */
  function setClient(value) {
    if (!value || value.startsWith('-')) {
      r.error = 'client name is required'
      return false
    }
    // Match client names case-insensitively. The products are branded
    // "Claude"/"Codex" with capitals, but adapters register lowercase names
    // (CLIENT_NAME = 'claude') and the `all` sentinel is lowercase, so
    // `hyp attach Claude` / `hyp detach Codex` / `hyp attach ALL` are plausible
    // user tokens. Normalizing the single user-supplied token here covers attach
    // (live gateway registry), detach (client-descriptor map), and the `all`
    // sentinel in one place; adapter registration is unchanged (#300).
    const normalized = value.toLowerCase()
    if (requestedClient && requestedClient !== normalized) {
      r.error = `client specified multiple times (${requestedClient}, ${normalized})`
      return false
    }
    requestedClient = normalized
    r.client = normalized
    return true
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      r.dryRun = true
      continue
    }
    if (arg === '--json') {
      r.json = true
      continue
    }
    if (arg === '--purge') {
      r.purge = true
      continue
    }
    if (!arg.startsWith('-')) {
      if (!setClient(arg)) return r
      continue
    }
    r.error = `unknown argument: ${arg}`
    return r
  }
  return r
}

/**
 * Remove the proxy-mode trust residue routine detach keeps: the on-disk CA
 * and, on macOS, its login-keychain trust entry and the launchd environment
 * delivery. Called by `hyp detach --purge` and by the uninstall sweep - the
 * two paths allowed to end the once-per-machine trust grant.
 * @ref LLP 0238#ca-survives-detach [implements]
 *
 * Best-effort and idempotent: each failure becomes a line, never a throw, so
 * a keychain hiccup cannot fail an uninstall whose settings undo already
 * landed.
 *
 * @param {{ ctx: CommandRunContext }} args
 * @returns {Promise<{ lines: string[] }>}
 */
async function purgeProxyTrustResidue({ ctx }) {
  /** @type {string[]} */
  const lines = []
  const homeDir = ctx.env.HOME ?? os.homedir()
  try {
    const { removed } = await deleteLocalCa({ stateRoot: defaultStateRoot(ctx.env, homeDir) })
    if (removed.length > 0) lines.push('removed the local interception CA')
  } catch (err) {
    lines.push(
      `! the local CA could not be removed (${err instanceof Error ? err.message : String(err)}); ` +
      'delete it by hand'
    )
  }
  if (process.platform === 'darwin') {
    try {
      const trust = await removeCaTrust({ homeDir })
      if (trust.removed) lines.push('removed the HypAware Local CA keychain trust')
      // Removal deletes duplicate roots one pass at a time, so "some went" and
      // "something is left" are not exclusive: a detail alongside a removal
      // has to be its own line or the residue it names goes unreported.
      if (trust.detail) {
        lines.push(
          trust.removed
            ? `! keychain trust may not be fully removed (${trust.detail})`
            : `! keychain trust could not be removed (${trust.detail})`
        )
      }
    } catch (err) {
      lines.push(
        `! keychain trust could not be removed (${err instanceof Error ? err.message : String(err)})`
      )
    }
    // The marker-driven undo releases the launchd environment (LLP 0239), but
    // only when it finds a proxy marker to read. A settings file the user
    // deleted, or a marker damaged past its `mode` field, skips that branch
    // and would leave `NODE_USE_SYSTEM_CA=1` plus its login LaunchAgent
    // re-applying it forever on a machine HypAware has been removed from.
    // Idempotent, so the ordinary path that already released it is unharmed.
    // @ref LLP 0239#launchctl-setenv [implements]: uninstall and purge release the env even with no marker to read
    try {
      const env = await removeLaunchdEnv({ homeDir })
      if (env.removedPlist) lines.push('removed the NODE_USE_SYSTEM_CA login agent')
      if (!env.unset && env.detail) {
        lines.push(
          `! NODE_USE_SYSTEM_CA could not be unset (${env.detail}); ` +
          'run `launchctl unsetenv NODE_USE_SYSTEM_CA` by hand'
        )
      }
    } catch (err) {
      lines.push(
        '! NODE_USE_SYSTEM_CA could not be released ' +
        `(${err instanceof Error ? err.message : String(err)}); ` +
        'run `launchctl unsetenv NODE_USE_SYSTEM_CA` by hand'
      )
    }
  }
  return { lines }
}

/**
 * Resolve `all` to every registered client name; otherwise
 * return the requested name verbatim.
 *
 * @param {string} requested
 * @param {ClientRegistry} clients
 */
function expandClientName(requested, clients) {
  if (requested === 'all') {
    return clients.listClients().map((c) => c.name)
  }
  return [requested]
}

/**
 * Current hosts register gateway-backed and endpoint-free clients in the
 * intrinsic registry. Keep gateway capability injection compatible for older
 * hosts and narrow test/runtime seams by filling only names the intrinsic
 * registry does not carry.
 *
 * @param {ClientRegistry | undefined} primary
 * @param {ClientRegistry | undefined} fallback
 * @returns {ClientRegistry | undefined}
 */
function mergeClientRegistries(primary, fallback) {
  if (!primary) return fallback
  if (!fallback || primary === fallback) return primary
  return {
    registerClient(client) {
      primary.registerClient(client)
    },
    getClient(name) {
      return primary.getClient(name) ?? fallback.getClient(name)
    },
    listClients() {
      const merged = new Map(primary.listClients().map((client) => [client.name, client]))
      for (const client of fallback.listClients()) {
        if (!merged.has(client.name)) merged.set(client.name, client)
      }
      return Array.from(merged.values())
    },
  }
}

/**
 * Resolve `all` to every known client name from the descriptor map
 * (bundled+installed) for the disk-driven detach; otherwise return the
 * requested name verbatim (validated against the map at the call site). Detach
 * must not consult the live gateway registry: a client whose adapter was
 * dropped/unloaded still has an on-disk attach to reverse (LLP 0045 §Part 3).
 *
 * @param {string} requested
 * @param {Map<string, ClientDescriptor> | undefined} descriptors
 * @returns {string[]}
 */
function expandDetachClientNames(requested, descriptors) {
  if (requested === 'all') return [...(descriptors?.keys() ?? [])]
  return [requested]
}

/**
 * Parse the optional dotfile target. Machine-local policy uses privacy set/show/unset.
 * @param {string[]} argv
 * @returns {{ path?: string, error?: string }}
 */
// @ref LLP 0406#surface [implements]: dotfile commands reject retired policy flags before any write
function parseIgnoreArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: { path: { type: 'string' } },
    positional: ['path'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { error: 'usage: hyp privacy ignore [path]' }
  if (!parsed.ok) return { error: parsed.error }
  return /** @type {{ path?: string }} */ (parsed.params)
}

/**
 * An ignore is prospective (LLP 0049): rows already cached under the folder
 * stay until a separate purge, so the write receipt names that step.
 */
const FOLDER_PURGE_NOTE =
  'To delete what was already recorded in ignored folders on this machine, run `hyp purge --ignored`.'

/**
 * Write a .hypignore at the explicit path, or the repo root by default.
 * @ref LLP 0049#cli [implements]: dotfile creation is idempotent and prospective-only
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runIgnore(argv, ctx) {
  const parsed = parseIgnoreArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  // Resolve a relative `path` arg against the command-context cwd (matching the
  // sibling verbs above), not the Node process cwd, so injected/remote/test
  // dispatch writes/removes/checks the tree the caller actually pointed at.
  const base = path.resolve(ctx.cwd ?? process.cwd(), parsed.path ?? '.')
  // Idempotent (R5): a fresh resolver reflects disk. Any governing ancestor
  // `.hypignore` already ignores `base` (V1 has no un-ignore directive, any
  // `.hypignore` resolves to `ignore`), so re-ignoring is a no-op success
  // rather than a redundant nested file.
  const existing = createUsagePolicyResolver().resolve(base)
  if (existing.governedBy) {
    rememberMarker(base, ctx)
    ctx.stdout.write(`already ignored (governed by ${existing.governedBy})\n`)
    return 0
  }

  // Default target: the repo root when `base` is in a git repo, else `base`.
  // An explicit `path` overrides: write exactly where the caller pointed.
  const targetDir = repoRootDefaultTarget(base, parsed.path)
  const file = path.join(targetDir, '.hypignore')
  // A marker at home governs every project under it, and the only sign is
  // missing data (#3252). The resolved target is compared, not the argument,
  // so an implicit target, `.`, an explicit home path and a home that is
  // itself a git repository all reach the same check.
  const homeWide = isHomeDir(targetDir, ctx.env)
  const interactive = homeWide && isTty(ctx.stdin)
  // @ref LLP 0652#default-no [implements]: the home-wide prompt defaults to no, an exception to LLP 0299#decision
  if (interactive && !(await askYesNo(ctx, HOME_IGNORE_QUESTION))) {
    getLogger('usage-policy').info('usage_policy.ignore_write', {
      [Attr.COMPONENT]: 'cmd-ignore',
      [Attr.OPERATION]: 'usage_policy.ignore_write',
      status: 'cancelled',
    })
    // A decline is not an error: the cancel line and exit 0 follow `hyp purge`.
    ctx.stdout.write('ignore cancelled\n')
    return 0
  }
  try {
    // Exclusive create: a marker that appeared after the check above (while
    // the question waited, or from another process) is kept, never replaced.
    await fs.writeFile(file, HYPIGNORE_TEMPLATE, { flag: 'wx' })
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
      const now = createUsagePolicyResolver().resolve(base)
      if (now.governedBy) {
        rememberMarker(base, ctx)
        ctx.stdout.write(`already ignored (governed by ${now.governedBy})\n`)
        return 0
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`error: could not write ${file}: ${message}\n`)
    return 1
  }
  getLogger('usage-policy').info('usage_policy.ignore_write', {
    [Attr.COMPONENT]: 'cmd-ignore',
    [Attr.OPERATION]: 'usage_policy.ignore_write',
    status: homeWide && !interactive ? 'warned' : 'ok',
  })
  rememberMarker(targetDir, ctx)
  // @ref LLP 0652#no-tty [implements]: with no terminal to answer, the write goes ahead as before and the warning is printed, never waited on
  if (homeWide && !interactive) ctx.stderr.write(HOME_IGNORE_WARNING)
  // A running daemon holds its own usage-policy resolver, so this new file is
  // honored within the matcher's cache TTL, not instantly (matcher.js
  // CACHE_TTL_MS). Future enhancement: signal the daemon here to invalidate and
  // prime this cwd's cache entry so the drop applies with zero latency.
  ctx.stdout.write(`wrote ${file}\n`)
  ctx.stdout.write(`${FOLDER_PURGE_NOTE}\n`)
  return 0
}

/**
 * The interactive prompt before a home-wide `.hypignore`: the issue's words
 * (#3252), verbatim.
 */
const HOME_IGNORE_QUESTION =
  'This will create ~/.hypignore and exclude projects under your home directory from recording and history imports. ' +
  'To exclude just one project, run `hyp privacy ignore /path/to/project`. Continue? [y/N] '

/** The warning a caller with no terminal gets after a home-wide `.hypignore` is written. */
const HOME_IGNORE_WARNING =
  'warning: this created ~/.hypignore, which excludes projects under your home directory from recording and history imports. ' +
  'To undo it, run `hyp privacy unignore` from your home directory. To exclude just one project, run `hyp privacy ignore /path/to/project`.\n'

/**
 * Whether `dir` is the user's home directory, compared as real paths (and
 * case-insensitively on Windows). No home resolves to never.
 * @ref LLP 0300#home-resolution [implements]: env.HOME wins, os.homedir() is the fallback, '' is never a home
 * @param {string} dir
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 */
function isHomeDir(dir, env) {
  /** @type {string} */
  let home = ''
  try {
    home = env.HOME || os.homedir()
  } catch {
    home = ''
  }
  if (!home) return false
  /** @param {string} p */
  const real = (p) => {
    let resolved = path.resolve(p)
    try { resolved = realpathSync.native(resolved) } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return real(dir) === real(home)
}

/**
 * Resolve the dotfile target: an explicit path wins, otherwise use the
 * containing repo root or the cwd outside a repo.
 *
 * @param {string} base
 * @param {string | undefined} explicitPath
 * @returns {string}
 */
function repoRootDefaultTarget(base, explicitPath) {
  return explicitPath ? base : (findRepoRoot(base) ?? base)
}

/**
 * Default rendering for direct internal callers. Privacy commands supply
 * their public vocabulary; JSON always retains the resolver vocabulary.
 *
 * @type {PolicyHumanVocabulary}
 */
const INTERNAL_VOCABULARY = {
  className: (cls) => cls,
  governor: (governedBy) => governedBy,
  storeSuffix: (listPath) => ` (${listPath})`,
}

/**
 * Mark the caller-resolved directory in the machine-local policy store.
 * The directory need not exist; this never writes into the repository.
 * Privacy set passes the exact requested directory (LLP 0111 #set).
 *
 * - `ignore`: rows from the scope are never recorded (enforced at the
 *   capture seam, same as a dotfile `ignore`).
 * - `local-only`: rows stay recorded to the local cache (queryable) but are
 *   dropped at the export seam (LLP 0070), unchanged since LLP 0072.
 * - `full`: an explicit "asked; syncs" marker. It resolves identically to
 *   the implicit default, but, unlike an unlisted directory, is a
 *   recorded answer the classification hook (LLP 0106) can see, so it never
 *   asks about this directory again.
 *
 * Idempotent and non-destructive (LLP 0104 boundary: marking never touches
 * cached rows). A target the store itself already governs by a class at least
 * as restrictive (`ignore`/`local-only`) is a no-op success naming the
 * governor. A `.hypignore` does not count for that: its class goes when the
 * file goes, and a person who names a path means the path. A `full` mark is idempotent only against an
 * existing *explicit* machine-local `full` entry (the implicit default for
 * an unlisted directory is not "already answered", LLP 0103).
 *
 * @ref LLP 0103#cli [implements]: machine-local class-per-entry marking
 * @ref LLP 0111#surface [implements]: the implementation behind `policy set`; the `component` attribute names the dispatching verb and `vocabulary` picks that verb's human wording
 * @ref LLP 0624#one-trigger [implements]: the import starts here, the one verb every writer of an answer goes through
 * @param {{ targetDir: string, ctx: CommandRunContext, targetClass: UsageClass, component: string, vocabulary?: PolicyHumanVocabulary, startFolderImport?: typeof defaultStartFolderImport }} args
 * @returns {Promise<number>}
 */
export async function runMarkMachineLocal({ targetDir, ctx, targetClass, component, vocabulary = INTERNAL_VOCABULARY, startFolderImport = defaultStartFolderImport }) {
  const resolvedTarget = path.resolve(targetDir)
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const listPath = localOnlyListPath(stateDir)

  const existing = createUsagePolicyResolver({ localOnlyListPath: listPath }).resolve(resolvedTarget)
  const entries = await readLocalOnlyEntries({ stateDir })
  const listed = governingListEntry(resolvedTarget, entries, { component })
  const alreadyMarked =
    targetClass === 'full'
      ? existing.governedBy === listPath && existing.class === 'full'
      // The store's own word, and nothing else: a waiting folder is uncollected, not marked (LLP 0622), and a
      // `.hypignore` or a remembered class ends with the file or with the folder.
      // @ref LLP 0655#explicit [implements]: a class from a file never stands in for the one a person sets for the path
      : listed !== null && CLASS_RANK[listed.class] >= CLASS_RANK[targetClass]
  // A stricter class that is remembered of exactly this folder gives way to
  // what a person sets, also when the entry was there before or an earlier try
  // could not take it back. One of a folder above is that folder's, and a
  // stricter entry of the list still makes this a no-op.
  const remembered = goneFolderOf({ stateDir, dir: resolvedTarget })
  const loosens = targetClass !== 'full' && remembered !== null && CLASS_RANK[remembered.class] > CLASS_RANK[targetClass] &&
    sameDirectory(remembered.dir, resolvedTarget) && CLASS_RANK[listed?.class ?? 'full'] <= CLASS_RANK[targetClass]
  // A word that opens a folder comes before the entry, so the store does not
  // say sync for a deleted folder whose class could not be taken back.
  // @ref LLP 0655#forget [implements]: an entry that opens is only written once the memory gave way
  const opens = targetClass === 'full' ? forgetFolder({ stateDir, dir: resolvedTarget, word: true }) : null
  if ((opens?.kept || opens?.failed) && opens.gone) return reportStillClosed(opens, resolvedTarget, ctx, vocabulary)
  // While a line of the memory is damaged, a word on a folder that is gone
  // also answers for everything that was in it.
  // @ref LLP 0655#unreadable [implements]: the command says how far the word reaches
  const inside = opens?.gone && opens.damage === 'line' ? ', with everything inside it except folders still known as marked' : ''
  if (alreadyMarked && !loosens) {
    const cls = listed?.class ?? existing.class
    ctx.stdout.write(`already ${vocabulary.className(cls)} (governed by ${vocabulary.governor(listPath, listPath)})${inside}${besideMarking(existing, cls, vocabulary, listPath)}\n`)
    if (opens?.kept || opens?.failed) warnStillRemembered(opens, resolvedTarget, ctx, vocabulary)
    return 0
  }

  // Upsert identity is "denotes the same directory", not "is the same string":
  // re-marking a directory through a different spelling must update its class,
  // not append a second entry that governs the same directory at a different
  // class (which would make the resolver's nearest-governs tie-break decide the
  // user's privacy for them).
  // @ref LLP 0050#canonicalization [implements]: one stored entry per directory, whichever spelling declared it
  const withoutTarget = entries.filter((entry) => !sameDirectory(entry.dir, resolvedTarget))
  await writeLocalOnlyEntries({ stateDir, entries: [...withoutTarget, { dir: resolvedTarget, class: targetClass }] })
  // One that only loosens takes the stricter remembered class back after it.
  // @ref LLP 0655#forget [implements]: what a person sets for a folder that is gone replaces the remembered class
  if (loosens) {
    const freed = forgetFolder({ stateDir, dir: resolvedTarget })
    if (freed.kept) return reportStillClosed(freed, resolvedTarget, ctx, vocabulary)
  }
  getLogger('usage-policy').info('usage_policy.mark', {
    [Attr.COMPONENT]: component,
    [Attr.OPERATION]: 'usage_policy.mark',
    class: targetClass,
    status: 'ok',
  })
  // Same latency caveat as the dotfile write: a running daemon's resolver
  // picks this up within the matcher's cache TTL, not instantly.
  const now = createUsagePolicyResolver({ localOnlyListPath: listPath }).resolve(resolvedTarget)
  ctx.stdout.write(`marked ${resolvedTarget} as ${vocabulary.className(targetClass)}${vocabulary.storeSuffix(listPath)}${inside}${besideMarking(now, targetClass, vocabulary, listPath)}\n`)
  if (opens?.kept || opens?.failed) warnStillRemembered(opens, resolvedTarget, ctx, vocabulary)
  if (targetClass === 'ignore') ctx.stdout.write(`${FOLDER_PURGE_NOTE}\n`)
  // The folder was waiting for an answer and the answer collects it: nothing
  // from it was collected until now, so its saved history is imported at
  // once instead of being left to a sweep that already skipped it. Only this
  // transition does it. A folder whose explicit `ignore` is lifted was
  // excluded on purpose, and in the default mode nothing was held back.
  // @ref LLP 0624#rule [implements]: answering a waiting folder sync or local-only starts its history import
  // @ref LLP 0624#not-these [implements]: an ignore answer, a lifted ignore, and the default mode start nothing
  if (isUnanswered(existing) && targetClass !== 'ignore') {
    const started = startFolderImport({ folder: resolvedTarget, env: ctx.env })
    getLogger('usage-policy').info('usage_policy.folder_import_start', {
      [Attr.COMPONENT]: component,
      [Attr.OPERATION]: 'usage_policy.folder_import_start',
      status: started ? 'ok' : 'failed',
    })
    // The marking stands either way: it is the answer.
    ctx.stdout.write(
      started
        ? "importing this folder's saved history in the background\n"
        : `could not start the history import; run 'hyp backfill --folder ${resolvedTarget}' to import it\n`
    )
  }
  return 0
}

/**
 * What else holds for a folder that was just marked: a `.hypignore` that gives
 * the same class, or a stricter class that the entry does not change.
 *
 * @ref LLP 0655#forget [implements]: a remembered class belongs to the folder that held the marker, so an entry below it opens nothing, and the command names the one that does
 * @param {ResolveResult} now
 * @param {UsageClass} targetClass
 * @param {PolicyHumanVocabulary} vocabulary
 * @param {string} listPath
 * @returns {string}
 */
function besideMarking(now, targetClass, vocabulary, listPath) {
  if (!now.governedBy || now.governedBy === listPath || now.undetermined) return ''
  const still = `, but it is still ${vocabulary.className(now.class)}: `
  if (CLASS_RANK[now.class] === CLASS_RANK[targetClass]) return now.remembered ? '' : `, and ${now.governedBy} marks it too`
  if (!now.remembered) return `${still}${now.governedBy} marks it`
  const dir = path.dirname(now.governedBy)
  return `${still}${dir} was marked. To ${targetClass === 'full' ? 'open' : 'change'} that, run: hyp privacy set ${dir} ${vocabulary.className(targetClass)}`
}

/**
 * The governor as a person reads it. A remembered marker is named by the path
 * it had, so it says that nobody will find the file there.
 *
 * @param {ResolveResult} result
 * @param {PolicyHumanVocabulary} vocabulary
 * @param {string} listPath
 * @returns {string}
 */
function governorText(result, vocabulary, listPath) {
  if (!result.governedBy) return '(implicit default)'
  return `${vocabulary.governor(result.governedBy, listPath)}${result.undetermined ? ' (damaged)' : result.remembered ? ' (no longer there)' : ''}`
}

/**
 * A folder that is gone and stays closed, because the memory of marked folders
 * could not be written.
 *
 * @param {ReturnType<typeof forgetFolder>} result
 * @param {string} dir
 * @param {CommandRunContext} ctx
 * @param {PolicyHumanVocabulary} vocabulary
 * @returns {number} the exit code
 */
function reportStillClosed({ filePath, kept, damage }, dir, ctx, vocabulary) {
  ctx.stderr.write(damage === 'unreadable'
    ? unreadableMemoryText(filePath)
    : `error: could not write ${filePath}, so ${dir} ${kept ? `is still ${vocabulary.className(kept)}` : 'may be held back again'}. Make the file writable, then run this command again.\n`)
  return 1
}

/** @param {string} filePath */
function unreadableMemoryText(filePath) {
  return `error: HypAware cannot read all of ${filePath}, so every folder that no longer exists is held back, this one too. Run hyp status to see how to repair it, then run this command again.\n`
}

/**
 * A folder that is there was opened, and the memory still has its class.
 *
 * @param {ReturnType<typeof forgetFolder>} result
 * @param {string} dir
 * @param {CommandRunContext} ctx
 * @param {PolicyHumanVocabulary} vocabulary
 */
function warnStillRemembered({ filePath, kept }, dir, ctx, vocabulary) {
  ctx.stderr.write(`warning: could not write ${filePath}. The folder is open now, but if you delete it, it ${kept ? `counts as ${vocabulary.className(kept)}` : 'may be held back'} again. Make the file writable, then run: hyp privacy set ${dir} sync\n`)
}

/**
 * Remember a marker `hyp ignore` has just written or found. Rows stored
 * before it may be the last the folder ever gets, so nothing else might
 * resolve the folder again before it is deleted.
 *
 * @ref LLP 0655#remember [implements]: writing a marker remembers it, without waiting for the next chat
 * @param {string} dir
 * @param {CommandRunContext} ctx
 */
function rememberMarker(dir, ctx) {
  try {
    createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(readObservabilityEnv(ctx.env).stateDir) }).resolve(dir)
  } catch {
    // An unreadable list fails the verbs that depend on it, not `ignore`.
  }
}

/**
 * `hyp unignore [path]`
 *
 * Removes the nearest governing `.hypignore`, re-enabling recording for the
 * subtree. Idempotent (LLP 0049 R5): unignoring a path that no `.hypignore`
 * governs succeeds as a no-op. For a marked folder that is gone it takes the
 * remembered class back (LLP 0655). Machine-local removal uses privacy unset.
 *
 * @ref LLP 0049#cli [implements]: the `hyp unignore` verb: remove the governing dotfile, idempotent
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runUnignore(argv, ctx) {
  const parsed = parseIgnoreArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  // Resolve a relative `path` arg against the command-context cwd (matching the
  // sibling verbs above), not the Node process cwd, so injected/remote/test
  // dispatch writes/removes/checks the tree the caller actually pointed at.
  const base = path.resolve(ctx.cwd ?? process.cwd(), parsed.path ?? '.')
  // Any marker the walk finds for a folder that is gone sits in a folder above
  // it that is there, and nobody named that one.
  // @ref LLP 0655#forget [implements]: for a folder that is gone the verb takes back what is remembered, and never removes a file
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  if (askFolder(base) === 'gone') return await unignoreGoneFolder(base, stateDir, ctx)
  const { class: usageClass, governedBy } = createUsagePolicyResolver().resolve(base)
  if (!governedBy) {
    ctx.stdout.write(`not ignored (no .hypignore governs ${base})\n${await ownEntryText(base, stateDir)}`)
    return 0
  }
  try {
    await fs.rm(governedBy, { force: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`error: could not remove ${governedBy}: ${message}\n`)
    return 1
  }
  const forgotten = forgetFolder({ stateDir, dir: path.dirname(governedBy) })
  getLogger('usage-policy').info('usage_policy.unignore_remove', {
    [Attr.COMPONENT]: 'cmd-unignore',
    [Attr.OPERATION]: 'usage_policy.unignore_remove',
    status: 'ok',
  })
  ctx.stdout.write(`removed ${governedBy}\n${await ownEntryText(path.dirname(governedBy), stateDir)}`)
  if (forgotten.kept || forgotten.failed) warnStillRemembered({ ...forgotten, kept: usageClass }, path.dirname(governedBy), ctx, INTERNAL_VOCABULARY)
  return 0
}

/**
 * `hyp unignore` for a folder that is gone. Its marker went with it, so what
 * can be taken back is the remembered class. Whatever else still marks the
 * path is named, with the command for it.
 *
 * @param {string} base
 * @param {string} stateDir
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
async function unignoreGoneFolder(base, stateDir, ctx) {
  const gone = goneFolderOf({ stateDir, dir: base })
  if (gone && !sameDirectory(gone.dir, base)) {
    ctx.stdout.write(`${base} is still ${gone.class}: ${gone.dir} was marked, and is gone. To open that, run: hyp privacy unignore ${gone.dir}\n`)
    return 0
  }
  if (gone) {
    const forgotten = forgetFolder({ stateDir, dir: base })
    if (forgotten.kept || forgotten.failed) return reportStillClosed(forgotten, base, ctx, INTERNAL_VOCABULARY)
    ctx.stdout.write(`forgot the class of ${path.join(gone.dir, '.hypignore')} (${gone.class}). The file was already gone with the folder.\n`)
  }
  const { filePath, damage } = heldByDamage(base, stateDir)
  if (damage) {
    ctx.stderr.write(damage === 'unreadable'
      ? unreadableMemoryText(filePath)
      : `error: ${base} is still held back: HypAware cannot read all of ${filePath}, and a line it cannot read may be about this folder. To open it anyway, run: hyp privacy set ${base} sync. That opens it and everything inside it, except folders still known as marked.\n`)
    return 1
  }
  // Nothing is remembered, but another process may still hold a class for it.
  if (!gone) {
    const ended = forgetFolder({ stateDir, dir: base })
    if (ended.failed) return reportStillClosed(ended, base, ctx, INTERNAL_VOCABULARY)
  }
  const above = createUsagePolicyResolver().resolve(base)
  if (above.governedBy) {
    ctx.stdout.write(`${base} is still ${above.class}: ${above.governedBy} marks it. To open all of ${path.dirname(above.governedBy)}, run: hyp privacy unignore ${path.dirname(above.governedBy)}\n`)
  } else if (!gone) {
    ctx.stdout.write(`not ignored (no .hypignore governs ${base})\n`)
  }
  ctx.stdout.write(await ownEntryText(base, stateDir))
  return 0
}

/**
 * The line for a folder whose `.hypignore` no longer counts and that an entry
 * of the machine-local list still marks: `unignore` leaves the list alone, so
 * it says so and names the command that does not. `unset` also takes every
 * entry above away, and would open the folders beside this one, so where an
 * entry above counts the command is the one that answers for this path alone.
 *
 * @ref LLP 0655#explicit [implements]: an entry can stand beside the file, so taking the file away says what is left
 * @param {string} dir
 * @param {string} stateDir
 * @returns {Promise<string>}
 */
async function ownEntryText(dir, stateDir) {
  try {
    const deps = { component: 'cmd-unignore' }
    const entries = await readLocalOnlyEntries({ stateDir })
    const entry = governingListEntry(dir, entries, deps)
    if (!entry || entry.class === 'full') return ''
    const above = entries.some((other) => scopeGoverns(dir, other.dir, deps) && !sameDirectory(other.dir, dir, deps))
    return `${dir} is still ${entry.class}: 'hyp privacy set' marked ${entry.dir}. ` +
      (above ? `To open only ${dir}, run: hyp privacy set ${dir} sync\n` : `To take that back, run: hyp privacy unset ${dir}\n`)
  } catch {
    // An unreadable list fails the verbs that depend on it, not `unignore`.
    return ''
  }
}

/**
 * Whether a folder that is gone is held back because the memory of marked
 * folders is damaged, and how. A file nobody can read counts also where a
 * marker above gives the class: what was remembered of the folder itself is
 * not known.
 *
 * @param {string} dir
 * @param {string} stateDir
 * @returns {{ filePath: string, damage: FolderMemoryState['damage'] }}
 */
function heldByDamage(dir, stateDir) {
  const { filePath, read } = createFolderMemory({ filePath: folderMemoryPath(stateDir) })
  const { damage } = read()
  if (damage !== 'line') return { filePath, damage }
  try {
    return { filePath, damage: createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(stateDir) }).resolve(dir).undetermined ?? null }
  } catch {
    // An unreadable list fails the verbs that depend on it, not `unignore`.
    return { filePath, damage }
  }
}

/**
 * Remove machine-local entries governing the caller-resolved directory.
 * An optional class limits removal to that class. Cached rows and dotfiles
 * are never removed; a scope with no matching entries is a no-op success.
 *
 * @ref LLP 0111#unset [implements]: optional class-scoped removal behind privacy unset
 * @param {{ targetDir: string, ctx: CommandRunContext, targetClass?: UsageClass, component: string, vocabulary?: PolicyHumanVocabulary }} args
 * @returns {Promise<number>}
 */
export async function runUnmarkMachineLocal({ targetDir, ctx, targetClass, component, vocabulary = INTERNAL_VOCABULARY }) {
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const entries = await readLocalOnlyEntries({ stateDir })
  const governing = entries.filter(
    (entry) =>
      (targetClass === undefined || entry.class === targetClass) &&
      scopeGoverns(targetDir, entry.dir, { component })
  )
  if (governing.length === 0) {
    if (targetClass === undefined) {
      ctx.stdout.write(`not governed (no machine-local entry governs ${targetDir})\n`)
    } else {
      const label = vocabulary.className(targetClass)
      ctx.stdout.write(`not ${label} (no machine-local ${label} entry governs ${targetDir})\n`)
    }
    return 0
  }

  const governingDirs = new Set(governing.map((entry) => entry.dir))
  const remaining = entries.filter((entry) => !governingDirs.has(entry.dir))
  await writeLocalOnlyEntries({ stateDir, entries: remaining })
  getLogger('usage-policy').info('usage_policy.unmark', {
    [Attr.COMPONENT]: component,
    [Attr.OPERATION]: 'usage_policy.unmark',
    class: targetClass ?? 'any',
    status: 'ok',
  })
  const entrySuffix = governing.length === 1 ? 'y' : 'ies'
  if (targetClass === undefined) {
    // Class-neutral: name each removed entry's own class since they can differ.
    const removedDescr = governing.map((entry) => `${entry.dir} (${vocabulary.className(entry.class)})`).join(', ')
    ctx.stdout.write(`removed ${governing.length} entr${entrySuffix}: ${removedDescr}\n`)
  } else {
    const removedDirs = governing.map((entry) => entry.dir)
    ctx.stdout.write(
      `removed ${governing.length} ${vocabulary.className(targetClass)} entr${entrySuffix}: ${removedDirs.join(', ')}\n`
    )
  }
  return 0
}

/**
 * Report the governing policy and already-cached row count for privacy show.
 * Reporting is prospective-only and never purges. For local-only scopes,
 * residual rows are recorded locally and withheld from forwarding.
 *
 * @ref LLP 0049#prospective-only [implements]: reports residue without deleting it
 * @ref LLP 0111#show [implements]: human output uses public class names; JSON keeps the resolver fields
 * @param {{ targetDir: string, ctx: CommandRunContext, json: boolean, vocabulary?: PolicyHumanVocabulary }} args
 * @returns {Promise<number>}
 */
export async function runIgnoreCheck({ targetDir, ctx, json, vocabulary = INTERNAL_VOCABULARY }) {
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const listPath = localOnlyListPath(stateDir)
  const result = createUsagePolicyResolver({ localOnlyListPath: listPath }).resolve(targetDir)
  const ignored = result.class === 'ignore'
  const governed = result.class !== 'full'
  const scopeDir = governed ? await resolveCheckScopeDir({ result, base: targetDir, stateDir, listPath }) : targetDir
  const residual = governed ? await countResidualCachedRows(scopeDir, ctx) : 0
  // LLP 0103: name the governing source distinctly from the raw path, so a
  // machine-local mark and a committed dotfile read differently even though
  // both resolve through the same `resolve()` call.
  const source = !result.governedBy ? 'none' : result.undetermined ? 'unknown' : result.remembered ? 'remembered' : result.governedBy === listPath ? 'machine-local' : 'dotfile'
  // A folder waiting for an answer holds rows from before the ask was on;
  // they are not rows of an ignored folder, so nothing invites a purge.
  const waiting = isUnanswered(result)
  const purgeHint = residual && !waiting ? ` (use 'hyp purge' to remove them)` : ''

  if (json) {
    ctx.stdout.write(
      JSON.stringify({
        path: targetDir,
        ignored,
        governedBy: result.governedBy,
        source,
        class: result.class,
        declared: result.declared,
        residualCachedRows: residual,
      }) + '\n'
    )
    return 0
  }

  // An unmarked directory resolves to the implicit `full` default (matcher.js),
  // which renders as the identical token a user's explicit `sync` mark would
  // (LLP 0111 #tokens): `class: sync` alone cannot be told apart from "I asked
  // and the user said sync". The privacy skill reads this line to decide
  // whether a directory has already been classified, so the implicit case
  // must say so; direct internal callers may omit the optional suffix.
  // @ref LLP 0111#show [implements]: the implicit-default class label is unmistakable, never confusable with an explicit user classification
  // @ref LLP 0622#copy [implements]: `show` says a waiting folder is uncollected because nobody answered, not because it was ignored
  const implicitSuffix = result.governedBy
    ? ''
    : waiting
      ? ' (not yet classified, so not collected: new folders ask first)'
      : (vocabulary.implicitSuffix ?? (() => ''))()
  ctx.stdout.write(`path: ${targetDir}\n`)
  // @ref LLP 0622#still-unmarked [implements]: a waiting folder is not ignored by anyone; the text says so (the JSON keeps `ignored`)
  ctx.stdout.write(`ignored: ${waiting ? 'no, waiting for an answer (not collected until then)' : ignored ? 'yes' : 'no'}\n`)
  ctx.stdout.write(`class: ${vocabulary.className(result.class)}${implicitSuffix}\n`)
  ctx.stdout.write(`source: ${source}\n`)
  ctx.stdout.write(`governed-by: ${result.governedBy ? governorText(result, vocabulary, listPath) : '(none)'}\n`)
  // @ref LLP 0655#seen [implements]: `show` says why a folder that is gone is still held back, and what to run
  if (result.undetermined) {
    ctx.stdout.write('note: this folder is gone, and HypAware cannot read all of its record of marked folders. It is held back as local-only in case it was one. ' +
      (result.undetermined === 'line'
        ? `If you are sure it was not, run: hyp privacy set ${targetDir} sync. That opens it and everything inside it, except folders still known as marked.\n`
        : 'Run hyp status to see how to repair the file.\n'))
  } else if (result.remembered) {
    ctx.stdout.write(`note: this folder is gone and keeps the class its .hypignore gave it. To sync it, run: hyp privacy set ${scopeDir} sync\n`)
  }
  ctx.stdout.write(`residual-cached-rows: ${residual === null ? 'unknown' : residual}${purgeHint}\n`)
  return 0
}

/**
 * Resolve the directory whose residual cached rows `hyp privacy show`
 * should count: the directory containing the governing `.hypignore` when
 * governed by a dotfile (unchanged from before the machine-local list
 * existed), or, when governed by the machine-local store
 * (`result.governedBy === listPath`), the entry the gate itself used, from
 * the shared {@link governingListEntry} selector rather than a second copy of
 * the selection rule (R8). The `resolve()` call already decided *whether*
 * something governs; this only identifies *which* listed directory did, for
 * display and scoping the residual count - so it has to make the same choice
 * the resolver made. Re-deriving it from `scopeGoverns` plus "longest declared
 * string" does not: once an entry can match through its canonical spelling,
 * the longest declared string and the deepest matching spelling are different
 * entries, and `privacy show` would scope its residual count to one while
 * reporting the other's class.
 *
 * @param {{ result: ResolveResult, base: string, stateDir: string, listPath: string }} args
 * @returns {Promise<string>}
 */
async function resolveCheckScopeDir({ result, base, stateDir, listPath }) {
  if (!result.governedBy || result.undetermined) return base
  if (result.governedBy !== listPath) return path.dirname(result.governedBy)
  const entries = await readLocalOnlyEntries({ stateDir })
  const governing = governingListEntry(base, entries, { component: 'cmd-ignore-check' })
  return governing === null ? base : governing.dir
}

/**
 * Count already-cached `ai_gateway_messages` rows whose `cwd`/`repo_root` lies
 * under `scopeDir`: the residue an `ignore` does NOT purge (prospective-only).
 *
 * A LIKE pushes a *superset* filter into the scan (squirreling's LIKE treats
 * `_`/`%` as wildcards, so a path containing them can only over-match, never
 * under-match), then an exact `startsWith` refine in JS removes the false
 * positives so the reported count is precise. Best-effort: when the dataset is
 * not registered (the gateway plugin is inactive) or the cache cannot be read,
 * returns `null` so the caller renders `unknown` rather than failing.
 *
 * @param {string} scopeDir
 * @param {CommandRunContext} ctx
 * @returns {Promise<number | null>}
 */
async function countResidualCachedRows(scopeDir, ctx) {
  const lit = scopeDir.replace(/'/g, "''")
  // Cached rows record host-native paths, so the under-scope prefix uses the
  // host separator ('\' on win32), not a literal '/'.
  const likePrefix = `${scopeDir}${path.sep}`.replace(/'/g, "''")
  const sql =
    `SELECT cwd, repo_root FROM ai_gateway_messages ` +
    `WHERE cwd = '${lit}' OR cwd LIKE '${likePrefix}%' ` +
    `OR repo_root = '${lit}' OR repo_root LIKE '${likePrefix}%'`
  try {
    // Residual-row COUNT for `hyp privacy show`: the whole point is to
    // count rows recorded under a directory the user is restricting, so the
    // LLP 0105 visibility filter is bypassed; only the count (never content)
    // reaches the local consent surface.
    const { executeQuerySql } = await import('../query/sql.js')
    const out = await executeQuerySql({
      query: sql,
      registry: ctx.query,
      storage: /** @type {ExtendedQueryStorageService} */ (ctx.storage),
      refresh: 'never',
      config: ctx.config,
      includeLocalOnly: true,
    })
    let n = 0
    for (const row of out.rows ?? []) {
      const cwd = row.cwd == null ? '' : String(row.cwd)
      const repoRoot = row.repo_root == null ? '' : String(row.repo_root)
      if (isUnderDir(cwd, scopeDir) || isUnderDir(repoRoot, scopeDir)) n += 1
    }
    return n
  } catch {
    return null
  }
}

/**
 * True when `p` is `dir` itself or a path strictly beneath it.
 *
 * @param {string} p
 * @param {string} dir
 * @returns {boolean}
 */
function isUnderDir(p, dir) {
  if (p === '') return false
  if (p === dir) return true
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`
  return p.startsWith(prefix)
}

/**
 * `hyp skills install`
 *
 * Materializes every registered skill **and subagent** into the right
 * per-client directories. One command, because a user asking for their
 * helpers installed is not distinguishing a skill directory from a
 * subagent file; the two shapes are a detail of the copy
 * ({@link materializeClientAssets}), not of the request. Existing
 * installations are replaced (idempotent).
 *
 * The standalone manual path stays useful after LLP 0107 put the same
 * materialization on attach: it re-runs the copy without re-attaching,
 * which is what a user wants after editing or clobbering an installed
 * skill.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0138#one-command [implements]: skills and agents install together
 *   under `hyp skills install`; there is no second command for the agent half.
 */
export async function runSkillsInstall(argv, ctx) {
  const parsed = parseSkillsArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }

  // An explicit install command resolves a real home rather than staying
  // inert like the attach/finale write seams: the user asked for the write.
  // os.homedir() is not total (no passwd entry for the uid throws), so the
  // no-home case keeps its one-line refusal instead of an uncaught stack.
  // @ref LLP 0300#home-resolution [implements]: env.HOME wins, os.homedir() is the fallback, '' is never a home; this write is user-requested, so it resolves instead of staying inert
  /** @type {string} */
  let homeDir = ''
  try {
    homeDir = ctx.env.HOME || process.env.HOME || os.homedir()
  } catch {
    homeDir = ''
  }
  if (!homeDir) {
    ctx.stderr.write('error: no home directory could be resolved; cannot resolve skill install paths\n')
    return 1
  }

  const descriptors = await buildClientDescriptorMap(ctx)
  /** @type {string[] | 'all'} */
  let clients = parsed.client === 'all' ? 'all' : [parsed.client]
  // @ref LLP 0458#attached-only [implements]: updates use current settings markers, never enabled plugins or stale install records
  if (parsed.attached) {
    const attached = await probeAttachedClients({ descriptors, homeDir, env: ctx.env })
    clients = attached.filter((name) => parsed.client === 'all' || name === parsed.client)
    if (clients.length === 0) {
      ctx.stdout.write('(no attached clients to install)\n')
      return 0
    }
  }
  const { installed } = await materializeClientAssets({
    clients,
    descriptors,
    homeDir,
    stateRoot: clientAssetStateRoot(ctx.env, homeDir),
    skills: ctx.skills,
    agents: ctx.agents,
    ...(ctx.failedPlugins?.length ? { failedPlugins: ctx.failedPlugins } : {}),
    stdout: ctx.stdout,
    stderr: ctx.stderr,
  })

  if (installed.length === 0) {
    ctx.stdout.write('(nothing to install)\n')
    return 0
  }
  const skillCount = installed.filter((a) => a.kind === 'skill').length
  const agentCount = installed.length - skillCount
  ctx.stdout.write(`installed ${skillCount} skill copy(ies), ${agentCount} agent copy(ies)\n`)
  if (copiedClaudeSkills(installed)) ctx.stdout.write(`${CLAUDE_SKILL_RELOAD_HINT}\n`)
  return 0
}

/**
 * Build the full bundled+installed plugin catalog (`plugins`,
 * `pluginMetadata`, `knownDatasets`, `clientDescriptors`,
 * `pickerDescriptors`) by reading plugin manifests. This avoids
 * hardcoding `.claude/skills` / `.codex/skills` / `.claude/agents` in
 * core.
 *
 * Built from the same **bundled + installed** catalog that `boot.js` and
 * `status.js` use, so an installed (non-bundled) client adapter that can
 * attach-on-join is also resolvable here: its `hyp detach` / skill / agent
 * install must not silently miss the descriptor.
 *
 * @ref LLP 0174#detection [implements]: generalized from a
 * clientDescriptors-only map so the attach enablement-detection and
 * prompt flow can also read `pickerDescriptors` (dependency resolution)
 * and `pluginMetadata`/`knownDatasets` (layered config resolution) from
 * one catalog build instead of two.
 *
 * @param {CommandRunContext} ctx
 * @returns {Promise<PluginCatalog>}
 */
export async function buildAttachPluginCatalog(ctx) {
  /** @type {LoadedManifest[]} */
  let bundledLoaded = []
  /** @type {LoadedManifest[]} */
  let installedLoaded = []
  try {
    const bundled = await discoverBundledPlugins()
    bundledLoaded = [...bundled.loaded, ...bundled.excluded]
  } catch { /* bundled discovery failure is non-fatal */ }
  try {
    const stateDir = pluginStateDir(ctx)
    const installed = await discoverInstalledPlugins({ stateDir })
    installedLoaded = installed.loaded
  } catch { /* installed discovery failure is non-fatal */ }
  try {
    return buildPluginCatalog(bundledLoaded, installedLoaded)
  } catch {
    /* catalog build failure → empty catalog → warnings per contribution */
    return {
      plugins: new Map(),
      pluginMetadata: new Map(),
      knownDatasets: new Set(),
      clientDescriptors: new Map(),
      pickerDescriptors: new Map(),
    }
  }
}

/**
 * Build a map from client name to client descriptor. Reimplemented as a
 * thin projection of {@link buildAttachPluginCatalog}'s `clientDescriptors`
 * so callers that only need client lookup do not carry the full catalog.
 *
 * @param {CommandRunContext} ctx
 * @returns {Promise<Map<string, ClientDescriptor>>}
 */
export async function buildClientDescriptorMap(ctx) {
  return (await buildAttachPluginCatalog(ctx)).clientDescriptors
}

/** @param {string[]} argv */
function parseSkillsArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      client: { type: 'string', default: 'all' },
      attached: { type: 'boolean', default: false },
    },
    positional: ['client'],
  })
  if ('help' in parsed) return { client: 'all', attached: false, error: 'usage: hyp skills install [client|all] [--attached]' }
  if (!parsed.ok) return { client: 'all', attached: false, error: parsed.error }
  const p = /** @type {{ client: string, attached: boolean }} */ (parsed.params)
  // The positional slot would otherwise swallow a mistyped flag as a client name.
  if (p.client.startsWith('-')) return { client: 'all', attached: false, error: `unknown flag ${p.client}` }
  return { client: p.client, attached: p.attached }
}

// The body written by `hyp ignore`: a self-documenting `.hypignore` whose
// first meaningful token is the `ignore` usage class. The comment header
// explains the file to whoever finds it in a checkout; the matcher only ever
// reads the token (LLP 0049 #file-format).
const HYPIGNORE_TEMPLATE = `# HypAware usage policy (.hypignore)
#
# This folder and everything beneath it is IGNORED: AI gateway exchanges
# (Claude / Codex) whose working directory is at or under this directory are
# never written to the local HypAware cache, for live capture and backfill
# alike. Recording is suppressed at the capture seam; the live LLM call is
# untouched (LLP 0049 / LLP 0050).
#
# Managed by \`hyp ignore\` / \`hyp unignore\`; \`hyp privacy show\` reports
# status. Removing this file re-enables recording for the subtree.
#
# The token below names the usage class. V1 implements only \`ignore\`.
ignore
`

/** @param {CommandRunContext} ctx */
async function writeOllamaDirectRecovery(ctx) {
  const entry = new URL('../../../hypaware-core/plugins-workspace/ollama/src/setup.js', import.meta.url).href
  const { routingRecipes } = await import(entry)
  const { stateDir, hypHome } = readObservabilityEnv(ctx.env)
  const layers = await resolveLayeredConfigFromDisk({ stateRoot: stateDir, configPath: ctx.env.HYP_CONFIG ?? defaultConfigPath(hypHome) })
  const config = layers.effective ?? ctx.config
  const upstreams = config.plugins?.find(p => p.name === '@hypaware/ai-gateway')?.config?.upstreams
  const upstream = Array.isArray(upstreams) ? upstreams.find(u => u && typeof u === 'object' && !Array.isArray(u) && u.name === 'ollama') : undefined
  const direct = upstream && typeof upstream === 'object' && !Array.isArray(upstream) && typeof upstream.base_url === 'string' ? upstream.base_url : 'http://127.0.0.1:11434'
  const recipes = routingRecipes('', direct)
  ctx.stdout.write(`Existing clients retain their gateway host and use it unrecorded after a confirmed stop. Direct next launch (also works with the collector stopped):\n${recipes.direct_cli}\n${recipes.direct_sdk}\n`)
}
