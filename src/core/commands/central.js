// @ts-check

import fs from 'node:fs/promises'
import { parseCommandArgv } from '../cli/verb_codec.js'
import path from 'node:path'

import { Attr, withSpan } from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import { defaultConfigPath } from '../config/schema.js'
import { centralLayerResolutionFailure, centralSeedPath, resetCentralLayerToSeed, resolveCentralLayerPath } from '../config/apply.js'
import { validateConfig } from '../config/validate.js'
import { atomicWriteJson } from '../util/fs_atomic.js'
import {
  clearClientActionMarker,
  readClientActionStatus,
  readInstalledAssets,
} from '../config/action_reconciler.js'
import { readCentralEnrollment, seedLoginGateway } from '../remote/gateway_seed.js'
import {
  hasServiceTokenPrefix,
  isServiceTokenShape,
  keptServiceToken,
  retireKeptServiceToken,
  serviceTokenPath,
  writeKeptServiceToken,
} from '../remote/service_token.js'
import { sameServer, serverDisplayName, syncDestinationName } from '../remote/builtin_remotes.js'
import { seedClientSyncStoreIfAbsent } from '../usage-policy/client_sync.js'
import { buildClientDescriptorMap, detachClientViaCore, withAttachKeyLock } from './clients.js'
import { runDaemonInstall } from './daemon.js'
import { buildKnownPluginsForCtx } from './plugin.js'
import { isTty, readAllStdin } from '../cli/stdio.js'

/**
 * @import { CommandRunContext, HypAwareV2Config } from '../../../hypaware-plugin-kernel-types.js'
 * @import { LoginGatewayCredential } from '../../../src/core/remote/types.js'
 */

/**
 * `hyp join <url> [token]`: join a centrally-managed fleet. Pure
 * sugar over two existing steps: write the seed config (an ordinary v2
 * config containing exactly the central plugin) and run the
 * non-interactive daemon install. Doing those two steps by hand is
 * specified to be exactly equivalent.
 *
 * Because a policy token is a multi-use fleet-wide credential, the
 * token can (and for MDM scripts, should) arrive via `--token-file`
 * or stdin instead of argv. A bare argv token lands in shell history
 * and process listings. The seed config is written mode 0600.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0025#seed-config-mode [implements]: join = write-seed-config + daemon install; a wrapper, not a second code path
 */
export async function runJoin(argv, ctx) {
  const parsed = parseJoinArgs(argv)
  if (parsed.help) {
    ctx.stdout.write('usage: hyp join <url> [token] [--token-file <path>] [--bin <path>] [--no-daemon] [--force]\n')
    ctx.stdout.write('  token sources (pick one): positional argument, --token-file, or stdin\n')
    return 0
  }
  if (parsed.error) {
    ctx.stderr.write(`hyp join: ${parsed.error}\n`)
    return 2
  }

  try {
    const url = new URL(/** @type {string} */ (parsed.url))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.stderr.write(`hyp join: url must be http(s); got ${url.protocol}\n`)
      return 2
    }
  } catch {
    ctx.stderr.write(`hyp join: not a valid URL: ${parsed.url}\n`)
    return 2
  }

  /** @type {string | undefined} */
  let token = parsed.token
  if (token === undefined && parsed.tokenFile !== undefined) {
    try {
      token = (await fs.readFile(parsed.tokenFile, 'utf8')).trim()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`hyp join: --token-file: ${message}\n`)
      return 1
    }
  }
  if (token === undefined) {
    if (isTty(ctx.stdin)) {
      ctx.stderr.write('hyp join: no token given - pass it as an argument, via --token-file, or on stdin\n')
      return 2
    }
    token = (await readAllStdin(ctx.stdin)).trim()
  }
  if (token.length === 0) {
    ctx.stderr.write('hyp join: token is empty\n')
    return 2
  }
  // Refused here rather than sent: a clipped copy of a service secret would
  // otherwise reach the server as an ordinary bootstrap token.
  const serviceToken = hasServiceTokenPrefix(token)
  if (serviceToken && !isServiceTokenShape(token)) {
    ctx.stderr.write("hyp join: the token starts with 'hsa_' but is not a whole service token - copy it again from HypAware\n")
    return 2
  }

  /** @type {HypAwareV2Config} */
  const seed = {
    version: 2,
    plugins: [{ name: '@hypaware/central' }],
    sinks: {
      central: {
        plugin: '@hypaware/central',
        config: {
          url: /** @type {string} */ (parsed.url),
          identity: { bootstrap_token: token },
        },
      },
    },
  }

  const catalogCtx = await buildKnownPluginsForCtx(ctx)
  const validation = await validateConfig(seed, {
    knownPlugins: catalogCtx.knownPlugins,
    knownDatasets: catalogCtx.knownDatasets,
    unloadablePlugins: catalogCtx.unloadablePlugins,
  })
  if (!validation.ok) {
    for (const err of validation.errors) {
      ctx.stderr.write(`hyp join: [${err.errorKind}] ${err.pointer || '<root>'}: ${err.message}\n`)
    }
    return 1
  }

  // The seed is the initial *central* layer. It is written to a
  // dedicated central-seed file under `hypaware/state/`, never to
  // `hypaware-config.json`, which is the user-owned local layer. This is
  // the #111 fix: `join` augments a working install instead of
  // destroying it.
  // @ref LLP 0031#physical-layout [implements]: join writes only the central seed, never the local layer
  const obsEnv = readObservabilityEnv(ctx.env)
  const seedPath = centralSeedPath(obsEnv.stateDir)

  return withSpan(
    'join.run',
    {
      [Attr.COMPONENT]: 'join',
      [Attr.OPERATION]: 'join.run',
      config_path: seedPath,
      install_daemon: !parsed.noDaemon,
      status: 'ok',
    },
    async (span) => {
      // Stamp the empty client-sync store BEFORE the central seed exists:
      // the seed itself counts as a central layer on the next boot, and a
      // boot that sees a central layer with no store runs the LLP 0188
      // upgrade migration, which would wrongly opt out fresh picks. Best
      // effort: a failure here under-syncs (the safe direction), never
      // blocks enrollment.
      // @ref LLP 0188#migration [implements]: enrollment seeds the empty store before the central seed is written
      await seedClientSyncStoreBestEffort(ctx, obsEnv.stateDir)

      const kept = await keepOrRetireServiceToken(ctx, {
        stateRoot: obsEnv.stateDir,
        url: /** @type {string} */ (parsed.url),
        token: serviceToken ? token : undefined,
      })
      span.setAttribute('credential_kind', serviceToken ? 'service_token' : 'bootstrap_token')
      if (!kept) {
        span.setAttribute('status', 'failed')
        span.setAttribute('error_kind', 'service_token_store_failed')
        return 1
      }

      // The token is the only credential on disk until the first
      // bootstrap, so the seed write is atomic and mode 0600.
      await atomicWriteJson(seedPath, seed, { mode: 0o600 })
      ctx.stdout.write(`✓ Wrote seed config ${seedPath}\n`)

      // A re-enrollment (identity broke, operator re-runs `join`) writes a
      // fresh bootstrap token into the seed, but a prior enrollment may
      // have left a stale active config slot that boot resolution prefers
      // over the seed, silently shadowing the new token, so identity
      // bootstrap keeps failing with no explanation (#139). Reset to
      // seed-config mode so the freshly written token is honored; on a
      // first join (no slot) this is a no-op.
      // @ref LLP 0031#physical-layout [implements]: join supersedes a stale active slot so the fresh seed wins
      const reset = resetCentralLayerToSeed(obsEnv.stateDir)
      span.setAttribute('superseded_active_slot', reset.supersededActiveSlot)
      if (reset.supersededActiveSlot) {
        ctx.stdout.write('  superseded a stale applied config so the new join token takes effect\n')
      }

      if (parsed.noDaemon) {
        ctx.stdout.write('  daemon install skipped (--no-daemon); run `hyp daemon install` to finish joining\n')
        return 0
      }

      const code = await runDaemonInstall(daemonInstallArgv(parsed), ctx)
      if (code !== 0) {
        span.setAttribute('status', 'failed')
        span.setAttribute('error_kind', 'daemon_install_failed')
        return code
      }
      ctx.stdout.write(`✓ Joined - the daemon will pull its configuration from ${serverDisplayName(/** @type {string} */ (parsed.url))}\n`)
      return 0
    },
    { component: 'join' }
  )
}

/**
 * The kept service record for a join (LLP 0547 D2), settled before the seed
 * is written: an `hsa_` join keeps its secret beside the default identity
 * path, the one its seed's sink resolves, and any other join retires every
 * record a previous enrollment may have left. Records beside the old
 * enrollment's other identity paths are retired in both cases. Returns false
 * (after reporting) when the join must stop before the seed.
 *
 * @ref LLP 0547#secret-file [implements]: record first, then the seed; a failed retirement stops the join before anything new is written
 * @param {CommandRunContext} ctx
 * @param {{ stateRoot: string, url: string, token: string | undefined }} args
 * @returns {Promise<boolean>}
 */
async function keepOrRetireServiceToken(ctx, { stateRoot, url, token }) {
  const defaultIdentity = path.join(stateRoot, 'plugins', '@hypaware/central', 'identity.json')
  const layerPath = resolveCentralLayerPath({ stateRoot })
  const identityPaths = new Set(layerPath !== null ? (await readCentralSinks(layerPath, stateRoot)).map((s) => s.persistedPath) : [])
  if (token === undefined) identityPaths.add(defaultIdentity)
  else identityPaths.delete(defaultIdentity)
  for (const identityPath of identityPaths) {
    const recordPath = serviceTokenPath(identityPath)
    try {
      await retireKeptServiceToken(recordPath)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`hyp join: could not remove the kept service token ${recordPath}: ${message}\n`)
      return false
    }
  }
  if (token === undefined) return true

  const recordPath = serviceTokenPath(defaultIdentity)
  const result = await writeKeptServiceToken(recordPath, keptServiceToken({ secret: token, centralUrl: url }))
  if (result.outcome === 'written') return true
  if (result.outcome === 'visible') {
    ctx.stderr.write(`warning: kept the service token at ${recordPath}, but its sync failed (${result.error}); re-run \`hyp join\` if this host crashes before the next start\n`)
    return true
  }
  ctx.stderr.write(`hyp join: could not keep the service token at ${recordPath} (${'error' in result ? result.error : result.outcome}); nothing was changed, re-run the join\n`)
  return false
}

/**
 * Enroll this machine from an attended `hyp remote login` (LLP 0063 D2/D5):
 * provision the `@hypaware/central` forward sink and finish exactly the way
 * `runJoin` finishes. This is join's enrollment minus the bootstrap token:
 * the login-minted gateway credential (LLP 0061), seeded here into the fresh
 * sink's `identity.json`, is the identity, so the written block carries no
 * `identity.bootstrap_token`. Written to the same central-seed layer join uses
 * (LLP 0031): this is server-authored config (server-minted credential,
 * server-owned org), not something the human typed, so provenance, not who
 * ran the command, picks the layer.
 *
 * @param {{ ctx: CommandRunContext, url: string, gateway: LoginGatewayCredential, noDaemon: boolean, compact?: boolean, binPath?: string, force?: boolean }} args `compact` passes through to the daemon install's one-line report; `binPath` and `force` are the caller's CLI decision, forwarded to it verbatim
 * @returns {Promise<{ provisioned: boolean, connectedElsewhere?: string, daemonCode: number }>}
 * @ref LLP 0063#d2 [implements]: provision join's exact sink block (minus the bootstrap token) into the central-seed layer, then seed the login-minted identity into it
 * @ref LLP 0063#d5 [implements]: an enrolling login finishes with join's daemon install (join parity); --no-daemon prints the finish-by-hand command
 */
export async function enrollCentralSink({ ctx, url, gateway, noDaemon, compact = false, binPath, force }) {
  const obsEnv = readObservabilityEnv(ctx.env)
  const stateRoot = obsEnv.stateDir
  const localPath = ctx.env.HYP_CONFIG ? path.resolve(ctx.env.HYP_CONFIG) : defaultConfigPath(obsEnv.hypHome)
  // D4 re-check just before the write: if a central sink targeting a different
  // origin appeared since login's pre-auth gate (a concurrent first login to
  // another server), abort rather than provision a second enrollment. This is
  // the non-locked flavor of D4's seed-time check: it closes the common race;
  // the cross-process credentials lock (LLP 0065) is a follow-up.
  //
  // Same fail-closed reading as the pre-auth gate (#623): a central layer that
  // appeared but cannot be read - whether it does not parse or its path cannot
  // even be resolved - leaves this check unable to say whether a second
  // enrollment is being created, so it must abort. Throwing is the whole
  // handling: nothing has been written yet, and the caller already reports a
  // throw here as "signed in, but enrollment failed".
  const { origins: connectedOrigins, unreadable } = await readCentralEnrollment({ stateDir: stateRoot, configPath: localPath })
  if (unreadable) {
    throw new Error(`the config managed by your team (${unreadable.configPath}) cannot be read, so this machine's enrollment cannot be verified: ${unreadable.message}`)
  }
  const elsewhere = connectedOrigins.find((o) => !sameServer(o, url))
  if (elsewhere) return { provisioned: false, connectedElsewhere: elsewhere, daemonCode: 0 }

  // Only actually write the seed when no same-origin central sink exists yet
  // (a same-origin sink present means a racing same-server login already
  // provisioned it; fall through to identity-seeding it, which is idempotent).
  if (!connectedOrigins.some((o) => sameServer(o, url))) {
    // `identity: {}` (not absent): the central plugin's own validator requires
    // an identity object (`central.identity is required`), but bootstrap_token
    // is optional, the login-minted gateway seeded into identity.json is the
    // credential (LLP 0063 D2), so the block carries an empty identity, not a
    // token.
    /** @type {HypAwareV2Config} */
    const seed = {
      version: 2,
      plugins: [{ name: '@hypaware/central' }],
      sinks: { central: { plugin: '@hypaware/central', config: { url, identity: {} } } },
    }
    // Same ordering constraint as `runJoin`: the client-sync stamp must land
    // before the seed makes a central layer visible to boot (LLP 0188
    // #migration); best effort, failure under-syncs.
    await seedClientSyncStoreBestEffort(ctx, stateRoot)
    const seedPath = centralSeedPath(stateRoot)
    await atomicWriteJson(seedPath, seed, { mode: 0o600 })
    // Inherit join's #139 fix: supersede a stale applied slot so the fresh
    // enrollment is honored rather than silently shadowed.
    resetCentralLayerToSeed(stateRoot)
  }

  // Seed the login-minted gateway into the freshly written sink's identity
  // (LLP 0061). `seedLoginGateway` resolves sinks from the effective config,
  // which now includes this central seed, so it finds and seeds exactly it.
  //
  // The seed config is on disk but its credential is not, so a failure here
  // (throw, or nothing seeded) would leave a committed sink with no
  // identity.json: the daemon would then demand a `hyp join` bootstrap token
  // the login user does not have. Roll the seed back so the machine is cleanly
  // unenrolled rather than half-enrolled and broken.
  let seeded
  try {
    seeded = await seedLoginGateway({ stateDir: stateRoot, configPath: localPath, targetUrl: url, gateway })
  } catch (err) {
    await rollbackCentralSeed(stateRoot)
    throw err
  }
  if (seeded.length === 0) {
    await rollbackCentralSeed(stateRoot)
    throw new Error('provisioned the central sink but could not seed its forwarding identity')
  }

  if (noDaemon) return { provisioned: true, daemonCode: 0 }
  const daemonCode = await runDaemonInstall(daemonInstallArgv({ binPath, force }), ctx, { compact })
  return { provisioned: true, daemonCode }
}

/**
 * The enrollment lanes are wrappers over `hyp daemon install` (LLP 0025), so
 * the two decisions about the CLI it records travel as its own flags: an
 * explicit entrypoint, and `--force` for keeping a temporary one (LLP 0404).
 *
 * @param {{ binPath?: string, force?: boolean }} opts
 * @returns {string[]}
 */
function daemonInstallArgv({ binPath, force }) {
  return [
    ...(binPath !== undefined ? ['--bin', binPath] : []),
    ...(force ? ['--force'] : []),
  ]
}

/**
 * Undo a just-written central seed (best-effort): remove the seed file and
 * clear any applied slot, returning the machine to "no central layer". Used to
 * Best-effort wrapper over `seedClientSyncStoreIfAbsent` for the two
 * enrollment writers. A machine that enrolls without the stamp is treated as
 * pre-upgrade by the next boot and gets its local picks migrated into
 * opt-outs, so the failure direction is under-sync: warn and proceed.
 *
 * @param {CommandRunContext} ctx
 * @param {string} stateDir
 */
async function seedClientSyncStoreBestEffort(ctx, stateDir) {
  try {
    await seedClientSyncStoreIfAbsent({ stateDir })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`warning: could not stamp the client-sync store (${detail}); locally added clients will start local-only until 'hyp privacy client <name> sync'\n`)
  }
}

/**
 * roll `enrollCentralSink` back when identity-seeding fails after the seed was
 * committed, so a partial enrollment never lingers on disk.
 *
 * @param {string} stateRoot
 */
async function rollbackCentralSeed(stateRoot) {
  await fs.rm(centralSeedPath(stateRoot), { force: true })
  resetCentralLayerToSeed(stateRoot)
}

/**
 * @param {string[]} argv
 * @returns {{ help?: boolean, error?: string, url?: string, token?: string, tokenFile?: string, binPath?: string, noDaemon?: boolean, force?: boolean }}
 */
function parseJoinArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      url: { type: 'string' },
      token: { type: 'string' },
      'token-file': { type: 'string' },
      bin: { type: 'string' },
      'no-daemon': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
    positional: ['url', 'token'],
  })
  if ('help' in parsed) return { help: true }
  if (!parsed.ok) return { error: parsed.error }
  const p = /** @type {{ url?: string, token?: string, 'token-file'?: string, bin?: string, 'no-daemon': boolean, force: boolean }} */ (parsed.params)
  if (p.url === undefined) return { error: 'missing <url> (see hyp join --help)' }
  // '-' as the token positional means "read from stdin", same as
  // omitting it on a piped invocation.
  const token = p.token === '-' ? undefined : p.token
  if (token !== undefined && p['token-file'] !== undefined) {
    return { error: 'pass the token either as an argument or via --token-file, not both' }
  }
  return { url: p.url, token, tokenFile: p['token-file'], binPath: p.bin, noDaemon: p['no-daemon'], force: p.force }
}

/**
 * `hyp leave`: disconnect this machine from its central server, the
 * level-3 exit verb, the single inverse of both enrollment paths
 * (`hyp join` and an enrolling `hyp remote login`). Reverses what
 * enrollment did to the machine, in dependency order:
 *
 *   1. remove the central config layer: the join/login seed and any
 *      applied central slots (the inverse of join's seed write, reusing
 *      the #139 reset machinery);
 *   2. restart the installed daemon service, so the central sink, and
 *      with it the config-pull loop, stops before markers and
 *      credentials are torn down;
 *   3. reverse the centrally-driven client attaches through the single
 *      core disk undo (the LLP 0044 leave contract). Manual attaches
 *      write no marker, so a client the user attached by hand stays
 *      attached;
 *   4. remove the persisted forward identity so no live credential
 *      lingers on disk.
 *
 * Cascades down, never up: it does NOT log the human out (the
 * query-session store is theirs, not the fleet's), does NOT touch the
 * user-owned local config layer, and does NOT uninstall the daemon
 * service, local-only capture keeps working. Teardown is local-only:
 * the server-side gateway row is not revoked (the credential expires;
 * revocation is the operator's server-side act).
 *
 * Every step is best-effort and idempotent, so a plain re-run redoes
 * whatever did not finish - no resume bookkeeping. "Connected" is central
 * layer present OR an org-attach marker still on disk, so a leave that
 * failed mid-reversal still has work on re-run instead of short-circuiting
 * to "not connected". An org attach whose plugin is gone can't be reversed;
 * leave drops its marker (a stale `done` marker would block the next join's
 * re-attach, #217) and tells the user how to revert by hand.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0063#prerequisites [implements]: minimal hyp leave (central-layer removal, attach reversal via the one core undo, identity drop); never touches sessions, the local layer, or the service; best-effort and idempotent so a re-run finishes a partial teardown
 * @ref LLP 0063#connection-levels [constrained-by]: leave cascades down (level 3 → org-driven level-1 attaches), never up to the session store or the daemon service
 */
export async function runLeave(argv, ctx) {
  const parsedArgv = parseCommandArgv(argv, { type: 'object', properties: {} })
  if ('help' in parsedArgv) {
    ctx.stdout.write('usage: hyp leave\n')
    ctx.stdout.write('  disconnect this machine from a HypAware server: stop forwarding\n')
    ctx.stdout.write('  and config pull, undo org-driven client attaches, and remove the\n')
    ctx.stdout.write('  forward credential. Keeps query sessions, the local config, and the\n')
    ctx.stdout.write('  daemon service.\n')
    return 0
  }
  if (!parsedArgv.ok) {
    ctx.stderr.write(`hyp leave: ${parsedArgv.error}\n`)
    return 2
  }

  const obsEnv = readObservabilityEnv(ctx.env)
  const stateRoot = obsEnv.stateDir
  const localPath = ctx.env.HYP_CONFIG
    ? path.resolve(ctx.env.HYP_CONFIG)
    : defaultConfigPath(obsEnv.hypHome)
  const centralLayerPath = resolveCentralLayerPath({ stateRoot })
  // A null path is not proof there is nothing here: resolution swallows a
  // pointer it cannot follow and a control directory it cannot list. The D4
  // login gate refuses in exactly those states and sends the user here, so
  // `leave` has to be able to finish the teardown they were told to run;
  // otherwise the fail-closed gate is a lockout (#623). The teardown below is
  // already the right one - `resetCentralLayerToSeed` force-removes the
  // pointer and both slots by name, no resolution required.
  const unresolvableCentralLayer = centralLayerResolutionFailure({ stateRoot })
  const attachMarkers = readClientActionStatus({ stateRoot }).byKind.attach ?? {}
  const attachedNames = Object.keys(attachMarkers)

  // Nothing to tear down: no central layer AND no org-attach residue. A leave
  // that failed partway leaves its attach markers on disk, so a re-run still
  // lands here with work to do and finishes it - the marker is its own
  // "unfinished teardown" signal, no separate bookkeeping needed.
  if (centralLayerPath === null && unresolvableCentralLayer === null && attachedNames.length === 0) {
    ctx.stdout.write('hyp leave: this machine is not connected to a HypAware server - nothing to do\n')
    // A hand-authored central sink in the LOCAL layer is not an enrollment,
    // and leave never edits the local layer (#111 doctrine), but a user
    // running `leave` to stop forwarding deserves to know where it lives.
    writeLocalCentralSinkNote(ctx, await readCentralSinks(localPath, stateRoot), localPath)
    return 0
  }

  const centralSinks = centralLayerPath !== null ? await readCentralSinks(centralLayerPath, stateRoot) : []
  const urls = [...new Set(centralSinks.map((s) => s.url).filter((u) => u.length > 0))]

  return withSpan(
    'leave.run',
    {
      [Attr.COMPONENT]: 'leave',
      [Attr.OPERATION]: 'leave.run',
      central_urls: urls.join(','),
      status: 'ok',
    },
    async (span) => {
      let failures = 0
      ctx.stdout.write(`leaving ${syncDestinationName(urls)}\n`)

      // Every step below is best-effort and idempotent (force-rm, ENOENT-tolerant
      // unlink, idempotent detach), so a plain re-run of `hyp leave` redoes
      // whatever did not finish. There is no resume state to keep.

      // 1. Central layer teardown: drop the seed, then clear the applied
      // slots / pointer / apply state. With both gone the machine has no
      // central layer at all: the exact inverse of join's write.
      //
      // Counted-and-reported like every other step rather than an uncaught
      // throw: the states the D4 gate now refuses on include a control
      // directory this process cannot read, and that removal raises EACCES.
      // Aborting there would strand the attach reversal in step 3 and leave
      // the user with no way to act on the gate's advice.
      try {
        await fs.rm(centralSeedPath(stateRoot), { force: true })
        resetCentralLayerToSeed(stateRoot)
        ctx.stdout.write('✓ removed the config managed by your team\n')
      } catch (err) {
        failures += 1
        const message = err instanceof Error ? err.message : String(err)
        ctx.stderr.write(`✗ could not remove the config managed by your team: ${message}\n`)
      }

      // 2. Restart the service so the running daemon reboots without the
      // central sink: forwarding and the config-pull loop stop here. Restart,
      // never uninstall: local-only capture keeps working.
      //
      // The status probe sits INSIDE the try with the restart: every step of
      // leave is best-effort, so a daemon step that cannot even work out what
      // is installed has to be a counted, reported failure - never an abort
      // that strands the attach reversal in step 3 and leaves the user with
      // a half-torn-down machine and no advice.
      const { restartServiceDaemon, serviceDaemonStatus } = await import('../daemon/install.js')
      try {
        const svc = await serviceDaemonStatus({ homeDir: ctx.env.HOME })
        if (svc.installed) {
          await restartServiceDaemon({ homeDir: ctx.env.HOME })
          // Close the small race in which the old daemon's pull loop applied
          // a config slot between step 1 and the restart.
          await fs.rm(centralSeedPath(stateRoot), { force: true })
          resetCentralLayerToSeed(stateRoot)
          ctx.stdout.write('✓ restarted the daemon - forwarding and config pull are stopped\n')
        } else {
          ctx.stdout.write('  no daemon service installed - nothing to restart\n')
        }
      } catch (err) {
        failures += 1
        const message = err instanceof Error ? err.message : String(err)
        ctx.stderr.write(`hyp leave: daemon restart failed: ${message}\n`)
        ctx.stderr.write("  run 'hyp daemon restart' to stop syncing to your team\n")
      }

      // 3. Reverse the org-driven attaches. Only reconciler-applied attaches
      // carry a marker, so this touches exactly what the fleet touched; the
      // undo is the same core disk reversal `hyp detach` uses. Backfill
      // markers are run-once by design and stay (imported data stays too).
      if (attachedNames.length > 0) {
        const descriptors = await buildClientDescriptorMap(ctx)
        for (const name of attachedNames) {
          const marker = attachMarkers[name]
          const installedAssets = readInstalledAssets(marker)
          // Every marker leave holds goes to the real reversal, whatever status
          // it carries. There used to be a shortcut here that skipped the
          // reversal for a marker whose status "recorded nothing" (a `failed`
          // one with no assets), and it read the status as a proxy for what is
          // on disk: a marker that reached `done`, wrote the client's settings
          // and installed no files, then re-`perform()`ed into a `failed` or
          // `refused` rewrite, is indistinguishable from one that never applied
          // anything, so the shortcut skipped a settings edit that was still
          // there (#627 review round 2). The undo reads the client's own file
          // instead of the marker's status, is idempotent, and reports
          // `changed: false` when there is nothing to reverse, so running it
          // over a marker that really did record nothing costs one stat.
          // Leave's own no-op is quiet (`quietNoop`), which is what made the
          // shortcut look worth having in the first place.
          const descriptor = descriptors.get(name)
          if (!descriptor) {
            // Plugin's gone, so we cannot replay its undo - do the best we can:
            // drop the marker so a future join re-attaches cleanly instead of
            // short-circuiting on a stale `done` marker (#217). The local
            // gateway keeps running, so the client's settings still route
            // locally; nothing is broken.
            //
            // What we must not do is destroy the undo record in silence. With
            // no descriptor there are no asset directories to bound a recursive
            // remove, so removal is refused (LLP 0138 #marker-undo) - but the
            // marker is the only thing on disk naming those copies, so print
            // them before it goes.
            ctx.stdout.write(`  '${name}' plugin not installed - dropped its attach marker (settings left as-is; reinstall + 'hyp client detach ${name}' to revert)\n`)
            if (installedAssets.length > 0) {
              ctx.stdout.write(`  it had installed ${installedAssets.length} file(s), left in place - remove them by hand if you want them gone:\n`)
              for (const dest of installedAssets) ctx.stdout.write(`    ${dest}\n`)
            }
            // Under the key lock, like every other marker writer, so a reconcile
            // pass cannot re-commit the marker this drops (#224). A marker that
            // survives is the #217 block this drop exists to clear, so it
            // counts as a failure rather than a blemish.
            // @ref LLP 0523#two-locks [implements]: leave drops a descriptor-less marker under the key lock
            try {
              await withAttachKeyLock({ name, ctx }, () => clearClientActionMarker({ stateRoot, kind: 'attach', requestKey: name }))
            } catch (err) {
              failures += 1
              const message = err instanceof Error ? err.message : String(err)
              ctx.stderr.write(`hyp leave: could not drop the attach marker for '${name}': ${message}\n`)
            }
            continue
          }
          // The one core undo removes the marker's `installed_assets` before it
          // clears the marker, so leave inherits asset reversal from the same
          // routine `hyp detach` runs (LLP 0138 #marker-undo). A removal it
          // could not finish throws, and the catch below keeps the marker
          // visible and tells the user how to retry.
          // @ref LLP 0107#reversal [implements]: leave reverses org-installed
          //   assets through the same core detach the CLI verb uses
          // @ref LLP 0045#part-3-reverse-runs-from-disk-the-marker-is-a-self-describing-undo-record [implements]: every marker leave holds takes this undo, which decides what to reverse from the client's own settings file rather than from the marker's status
          try {
            await detachClientViaCore({
              name,
              descriptor,
              dryRun: false,
              json: false,
              // A sweep, not a request about this client: leave runs the undo
              // for every marker on disk, so a client with nothing to reverse
              // must not narrate a settings file the user may never have had.
              // `hyp detach <client>` keeps saying it, because there the line
              // is the answer to what the user asked.
              quietNoop: true,
              ctx,
            })
          } catch (err) {
            failures += 1
            const message = err instanceof Error ? err.message : String(err)
            ctx.stderr.write(`hyp leave: detach '${name}' failed: ${message}\n`)
            ctx.stderr.write(`  run 'hyp client detach ${name}' to finish reversing it\n`)
          }
        }
      }

      // 4. Drop the persisted forward identity (the login/bootstrap-minted
      // gateway credential). Paths resolve from the sink blocks the same way
      // seedLoginGateway resolves them, defaulting to the per-plugin state
      // path; with no readable sink block the default path still gets swept.
      const identityPaths = new Set(centralSinks.map((s) => s.persistedPath))
      if (identityPaths.size === 0) {
        identityPaths.add(path.join(stateRoot, 'plugins', '@hypaware/central', 'identity.json'))
      }
      let removedIdentity = false
      for (const identityPath of identityPaths) {
        // The kept service record goes first, so a failure leaves the
        // identity it belongs to in place for the re-run (LLP 0547 D2).
        const recordPath = serviceTokenPath(identityPath)
        try {
          if (await retireKeptServiceToken(recordPath)) removedIdentity = true
        } catch (err) {
          failures += 1
          const message = err instanceof Error ? err.message : String(err)
          ctx.stderr.write(`hyp leave: could not remove the kept service token ${recordPath}: ${message}\n`)
          continue
        }
        try {
          await fs.unlink(identityPath)
          removedIdentity = true
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
            failures += 1
            const message = err instanceof Error ? err.message : String(err)
            ctx.stderr.write(`hyp leave: could not remove forward identity ${identityPath}: ${message}\n`)
          }
        }
      }
      if (removedIdentity) {
        ctx.stdout.write('✓ removed the forward identity\n')
      }

      // Always surface a still-forwarding local sink, success or not: a machine
      // that keeps forwarding must never be left silent.
      writeLocalCentralSinkNote(ctx, await readCentralSinks(localPath, stateRoot), localPath)

      if (failures > 0) {
        span.setAttribute('status', 'failed')
        span.setAttribute('error_kind', 'leave_partial')
        ctx.stderr.write(`hyp leave: ${failures} step(s) could not finish (see above); the per-step command above, or a plain re-run of 'hyp leave', will pick up the rest\n`)
        return 1
      }

      ctx.stdout.write(`✓ left${urls.length > 0 ? ` ${urls.join(', ')}` : ''} - this machine no longer forwards logs or pulls org config\n`)
      ctx.stdout.write('  kept: query sessions, your local config, and the daemon service (local-only capture keeps working)\n')
      return 0
    },
    { component: 'leave' }
  )
}

/**
 * Read a config layer file and list its `@hypaware/central` sink blocks:
 * instance name, target url, and the resolved forward-identity path (the
 * sink's `identity.persisted_path`, defaulting to the per-plugin state
 * path; the same resolution `seedLoginGateway` uses). Lenient: a missing
 * or malformed file is simply no sinks, because `leave` tears down
 * best-effort and must not wedge on a corrupt layer.
 *
 * @param {string} configFilePath
 * @param {string} stateRoot
 * @returns {Promise<Array<{ name: string, url: string, persistedPath: string }>>}
 */
async function readCentralSinks(configFilePath, stateRoot) {
  /** @type {Record<string, any>} */
  let parsed
  try {
    parsed = JSON.parse(await fs.readFile(configFilePath, 'utf8'))
  } catch {
    return []
  }
  const sinks = parsed && typeof parsed === 'object' ? parsed.sinks : undefined
  if (!sinks || typeof sinks !== 'object') return []
  /** @type {Array<{ name: string, url: string, persistedPath: string }>} */
  const out = []
  for (const [name, entry] of Object.entries(sinks)) {
    if (!entry || /** @type {any} */ (entry).plugin !== '@hypaware/central') continue
    const config = /** @type {Record<string, any>} */ (/** @type {any} */ (entry).config ?? {})
    const url = typeof config.url === 'string' ? config.url : ''
    const persistedPath = typeof config.identity?.persisted_path === 'string'
      ? config.identity.persisted_path
      : path.join(stateRoot, 'plugins', '@hypaware/central', 'identity.json')
    out.push({ name, url, persistedPath })
  }
  return out
}

/**
 * Tell a leaving user about central sinks in the user-owned LOCAL layer,
 * which `hyp leave` deliberately never edits: without this note, a machine
 * with a hand-authored sink would keep forwarding after a "successful"
 * leave with no explanation.
 *
 * @param {CommandRunContext} ctx
 * @param {Array<{ name: string, url: string }>} sinks
 * @param {string} localPath
 */
function writeLocalCentralSinkNote(ctx, sinks, localPath) {
  for (const sink of sinks) {
    ctx.stdout.write(
      `note: your local config defines a '@hypaware/central' sink ('${sink.name}')${sink.url ? ` targeting ${sink.url}` : ''}\n`
    )
    ctx.stdout.write(`  'hyp leave' never edits the local layer; remove it from ${localPath} to stop forwarding\n`)
  }
}
