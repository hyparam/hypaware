// @ts-check

import path from 'node:path'
import process from 'node:process'

import { parseCommandArgv, STRICT_SHORT_FLAGS } from '../cli/verb_codec.js'
import { Attr, getActiveSpan, withSpan } from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import {
  ClientSyncListUnreadableError,
  clientSyncListPath,
  DEFAULT_FOLDER_ASK_MODE,
  FOLDER_ASK_MODES,
  FolderAskUnreadableError,
  folderAskPath,
  LocalOnlyListUnreadableError,
  localOnlyListPath,
  readClientSyncEntries,
  readFolderAskMode,
  readLocalOnlyEntries,
  writeClientSyncEntries,
} from '../usage-policy/index.js'
import { defaultConfigPath } from '../config/schema.js'
import { resolveLayeredConfigFromDisk } from '../runtime/boot.js'
import { syncDestinationName } from '../remote/builtin_remotes.js'
import { centralLayerUnreadable, centralSinkOrigins } from '../remote/gateway_seed.js'
import { classifyClientProvenance } from '../cli/wizard/provenance.js'
import { switchFolderAskMode } from '../usage-policy/classification.js'
import { listRecordedFolders } from '../query/recorded_folders.js'
import { buildAttachPluginCatalog, runIgnoreCheck, runMarkMachineLocal, runUnmarkMachineLocal } from './clients.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { PolicyHumanVocabulary } from '../../../src/core/commands/types.js'
 * @import { ClientSyncEntry, FolderAskMode, UsageClass } from '../../../src/core/usage-policy/types.js'
 */

/**
 * The `hyp policy` command group (LLP 0110, LLP 0111): a class-neutral verb
 * over the machine-local usage-class store that replaces the
 * `hyp ignore --sync`/`--local-only`/`--private` misnomer. `set` / `show` /
 * `unset` / `list` are thin runners over the marking internals hoisted in
 * `src/core/commands/clients.js` (see
 * {@link runMarkMachineLocal}, {@link runUnmarkMachineLocal},
 * {@link runIgnoreCheck}). The store format, the shared resolver, and the
 * three-class lattice are untouched (LLP 0103 #cli). Every human line these
 * runners print goes through {@link PUBLIC_VOCABULARY}, so the verb answers
 * in the vocabulary it teaches; `--json` keeps the resolver vocabulary.
 *
 * @ref LLP 0110 [implements]: the class-neutral `policy` verb surface that retires the `hyp ignore --sync` misnomer
 * @ref LLP 0111#surface [implements]: `policy set` / `show` / `unset` / `list`, registered as a `makeGroupCommand` group
 * @ref LLP 0103#cli [constrained-by]: the store, resolver, and class lattice are unchanged; only the verb spelling is new
 */

/**
 * The user-facing class vocabulary the classification hook and the
 * hypaware-privacy skill already teach. Mapped onto the store's class
 * lattice at the CLI edge only (LLP 0111 #tokens): `sync` is the "asked;
 * syncs" marker (stored as `full`); `local-only` and `ignore` map onto
 * themselves. `policy show --json` / `policy list --json` keep emitting the
 * resolver vocabulary (`full`/`local-only`/`ignore`) unchanged, so existing
 * consumers of the `--check --json` shape see identical fields.
 *
 * @ref LLP 0111#tokens [implements]: the sync -> full token mapping lives at the CLI edge; the store keeps speaking `full`
 */
const CLASS_TOKENS = /** @type {const} */ (['sync', 'local-only', 'ignore'])

/** @type {Record<(typeof CLASS_TOKENS)[number], UsageClass>} */
const TOKEN_TO_CLASS = { sync: 'full', 'local-only': 'local-only', ignore: 'ignore' }

/** @type {Record<UsageClass, string>} */
const CLASS_TO_TOKEN = { full: 'sync', 'local-only': 'local-only', ignore: 'ignore' }

/**
 * How the machine-local store is named to a human: a policy store, not the
 * `local-only.json` file that happens to back it. Printing the path verbatim
 * made a `policy set <path> sync` confirmation read as though the folder had
 * become local-only (issue #393), which is the exact inversion LLP 0110
 * minted this verb to kill.
 */
const STORE_LABEL = 'machine-local policy store'

/**
 * The human wording every `policy` subcommand prints: the CLI-edge token
 * vocabulary the user typed and the hook and the privacy skill teach, never
 * the stored class or the store's file path. `--json` never routes through
 * this, so the machine contract keeps emitting the resolver vocabulary and
 * the real store path. A governing `.hypignore` is still named by its real path: it is
 * a file the user can open and edit, not an internal.
 *
 * @ref LLP 0111#tokens [implements]: the class-to-token mapping is a CLI-edge rendering; the store and the JSON keep speaking `full`
 * @ref LLP 0111#set [implements]: `storeSuffix` names `set`'s confirmation as machine-local too, so it is not the one `policy` line that fails to say so
 * @type {PolicyHumanVocabulary}
 */
const PUBLIC_VOCABULARY = {
  className: (cls) => CLASS_TO_TOKEN[cls] ?? cls,
  governor: (governedBy, listPath) => (governedBy === listPath ? STORE_LABEL : governedBy),
  storeSuffix: () => ` (${STORE_LABEL})`,
  implicitSuffix: () => ' (implicit default, not yet classified)',
}

/**
 * The `policy` edge's wording for a corrupt machine-local store: still names
 * the file (the user needs to know which one to repair) but never calls it
 * "the local-only list" - `LocalOnlyListUnreadableError`'s own message does,
 * which is exactly the internals-leaking vocabulary this verb exists to
 * avoid (LLP 0111 #tokens). Scoped to the four `policy` runners only
 * ({@link runPolicySet}, {@link runPolicyShow}, {@link runPolicyUnset},
 * {@link runPolicyList}): `hyp status` keeps the resolver's own wording.
 *
 * Catching here also means the error never reaches the dispatcher's generic
 * catch, which is what tags the `command.run` span with `error_kind`. So this
 * carries the error's own kind onto the active span itself (issue #413):
 * without it a corrupt policy store is the one `policy` failure that leaves
 * only a nonzero `exit_code` in telemetry, with nothing naming the broken
 * step. Purely additive - the wording and the exit code are unchanged.
 *
 * @ref LLP 0111#tokens [implements]: a corrupt store is still "the machine-local policy store", never "the local-only list"
 * @ref LLP 0021#the-attribute-contract [implements]: a handled failure still owes the span its `error_kind`; the error carries its own kind
 * @param {CommandRunContext} ctx
 * @param {LocalOnlyListUnreadableError} err
 * @returns {number}
 */
function reportUnreadableStore(ctx, err) {
  getActiveSpan()?.setAttribute(Attr.ERROR_KIND, err.error_kind)
  ctx.stderr.write(`error: the machine-local policy store at '${err.filePath}' is unreadable or malformed\n`)
  return 1
}

const POLICY_SET_USAGE = 'hyp privacy set <path> sync|local-only|ignore'
const POLICY_SHOW_USAGE = 'hyp privacy show [path] [--json]'
const POLICY_UNSET_USAGE = 'hyp privacy unset <path> [sync|local-only|ignore]'
const POLICY_LIST_USAGE = 'hyp privacy list [--json]'

/**
 * @param {string[]} argv
 * @returns {{ path?: string, token?: string, error?: string }}
 */
function parsePolicySetArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      class: { type: 'string', enum: [...CLASS_TOKENS] },
    },
    positional: ['path', 'class'],
    required: ['path', 'class'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { error: `usage: ${POLICY_SET_USAGE}` }
  if (!parsed.ok) return { error: parsed.error }
  const p = /** @type {{ path: string, class: string }} */ (parsed.params)
  return { path: p.path, token: p.class }
}

/**
 * @param {string[]} argv
 * @returns {{ path?: string, json: boolean, error?: string }}
 */
function parsePolicyShowArgs(argv) {
  const empty = { json: false }
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    positional: ['path'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { ...empty, error: `usage: ${POLICY_SHOW_USAGE}` }
  if (!parsed.ok) return { ...empty, error: parsed.error }
  const p = /** @type {{ path?: string, json: boolean }} */ (parsed.params)
  return { path: p.path, json: p.json }
}

/**
 * @param {string[]} argv
 * @returns {{ path?: string, token?: string, error?: string }}
 */
function parsePolicyUnsetArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      class: { type: 'string', enum: [...CLASS_TOKENS] },
    },
    positional: ['path', 'class'],
    required: ['path'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { error: `usage: ${POLICY_UNSET_USAGE}` }
  if (!parsed.ok) return { error: parsed.error }
  const p = /** @type {{ path: string, class?: string }} */ (parsed.params)
  return { path: p.path, token: p.class }
}

/**
 * @param {string[]} argv
 * @returns {{ json: boolean, error?: string }}
 */
function parsePolicyListArgs(argv) {
  const empty = { json: false }
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      json: { type: 'boolean', default: false },
    },
  })
  if ('help' in parsed) return { ...empty, error: `usage: ${POLICY_LIST_USAGE}` }
  if (!parsed.ok) return { ...empty, error: parsed.error }
  const p = /** @type {{ json: boolean }} */ (parsed.params)
  return { json: p.json }
}

/**
 * `hyp policy set <path> sync|local-only|ignore`
 *
 * Writes a machine-local usage-class marking for `<path>` in the
 * class-per-entry store (LLP 0103), delegating to
 * {@link runMarkMachineLocal}.
 * `<path>` is required (the bare grammar makes it necessary: `hyp policy set
 * sync` would be ambiguous between a path and a class token) and resolved
 * against the command-context cwd, matching the sibling verbs; the resolved
 * directory is marked exactly where it points, with no repo-root default
 * (LLP 0111 #set) - an explicit path already says which directory is meant.
 * `set <path> ignore` writes a machine-local `ignore` entry; it never writes
 * a `.hypignore` dotfile (that stays bare `hyp ignore`'s job alone). An
 * unknown class token is a usage error (exit 2) naming the three valid
 * tokens (`sync`, `local-only`, `ignore`).
 *
 * @ref LLP 0110 [implements]: the class-neutral `policy set` that replaces the `hyp ignore --sync` misnomer for consent-adjacent marking
 * @ref LLP 0111#set [implements]: required path, sync -> full token mapping, delegates to the hoisted marking internal
 * @ref LLP 0111#tokens [implements]: a corrupt store still speaks the policy-store wording, never "the local-only list"
 * @ref LLP 0103#cli [constrained-by]: the store, resolver, and class lattice are unchanged; only the verb spelling is new
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ startFolderImport?: (args: { folder: string, env: NodeJS.ProcessEnv }) => boolean }} [deps] test seam for the import an answer starts (LLP 0624)
 * @returns {Promise<number>}
 */
export async function runPolicySet(argv, ctx, deps = {}) {
  const parsed = parsePolicySetArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const targetDir = path.resolve(ctx.cwd ?? process.cwd(), /** @type {string} */ (parsed.path))
  const targetClass = TOKEN_TO_CLASS[/** @type {(typeof CLASS_TOKENS)[number]} */ (parsed.token)]
  try {
    return await runMarkMachineLocal({
      targetDir, ctx, targetClass, component: 'cmd-policy-set', vocabulary: PUBLIC_VOCABULARY,
      ...(deps.startFolderImport ? { startFolderImport: deps.startFolderImport } : {}),
    })
  } catch (err) {
    if (!(err instanceof LocalOnlyListUnreadableError)) throw err
    return reportUnreadableStore(ctx, err)
  }
}

/**
 * `hyp policy show [path] [--json]`
 *
 * The class-neutral successor to `hyp ignore --check`: resolves `[path]`
 * (default cwd, preserving `--check`'s ergonomics) and reports the resolved
 * class, the governing source (`dotfile`/`machine-local`/`none`), the
 * governing file, and the residual already-cached row count with the
 * `hyp purge` hint. Prospective-only, never destructive. `--json` emits the
 * stable resolver field set from {@link runIgnoreCheck}.
 *
 * @ref LLP 0110 [implements]: the class-neutral `policy show`, the `hyp ignore --check` successor
 * @ref LLP 0111#show [implements]: `--json` keeps the established resolver field set
 * @ref LLP 0111#tokens [implements]: a corrupt store still speaks the policy-store wording, never "the local-only list"
 * @ref LLP 0103#reporting [constrained-by]: the report names which source governs (dotfile vs machine-local entry) and the class
 * @ref LLP 0103#cli [constrained-by]: the store, resolver, and class lattice are unchanged; only the verb spelling is new
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runPolicyShow(argv, ctx) {
  const parsed = parsePolicyShowArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const targetDir = path.resolve(ctx.cwd ?? process.cwd(), parsed.path ?? '.')
  try {
    return await runIgnoreCheck({ targetDir, ctx, json: parsed.json, vocabulary: PUBLIC_VOCABULARY })
  } catch (err) {
    if (!(err instanceof LocalOnlyListUnreadableError)) throw err
    return reportUnreadableStore(ctx, err)
  }
}

/**
 * `hyp policy unset <path> [sync|local-only|ignore]`
 *
 * Removes machine-local markings governing `<path>` (equal to it, or an
 * ancestor of it). By default (no trailing class token) it is class-neutral:
 * every machine-local entry governing the target is removed, "back to the
 * implicit default" (LLP 0111 #unset), matching the store's one-entry-per-dir
 * shape. An optional trailing class token scopes removal to that class only
 * through {@link runUnmarkMachineLocal}.
 * `unset` never touches `.hypignore` dotfiles and never touches cached rows
 * (LLP 0104 boundary). Idempotent: nothing governing (of the given class, or
 * of any class) is a no-op success.
 *
 * @ref LLP 0110 [implements]: the class-neutral `policy unset`, replacing per-class `hyp unignore` flags as the primary spelling
 * @ref LLP 0111#unset [implements]: class-neutral by default, an optional trailing class token scopes it
 * @ref LLP 0111#tokens [implements]: a corrupt store still speaks the policy-store wording, never "the local-only list"
 * @ref LLP 0103#cli [constrained-by]: the symmetric removal `hyp unignore` grew, now spelled class-neutrally; store, resolver, and class lattice unchanged
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runPolicyUnset(argv, ctx) {
  const parsed = parsePolicyUnsetArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const targetDir = path.resolve(ctx.cwd ?? process.cwd(), /** @type {string} */ (parsed.path))
  const targetClass = parsed.token
    ? TOKEN_TO_CLASS[/** @type {(typeof CLASS_TOKENS)[number]} */ (parsed.token)]
    : undefined
  try {
    return await runUnmarkMachineLocal({
      targetDir,
      ctx,
      targetClass,
      component: 'cmd-policy-unset',
      vocabulary: PUBLIC_VOCABULARY,
    })
  } catch (err) {
    if (!(err instanceof LocalOnlyListUnreadableError)) throw err
    return reportUnreadableStore(ctx, err)
  }
}

/**
 * `hyp policy list [--json]`
 *
 * Enumerates the machine-local class-per-entry store (LLP 0103): one line
 * per entry with its `dir` and class rendered in the token vocabulary (a
 * stored `full` reads `sync`), plus the store path, labelled as the policy
 * store rather than dumped bare (LLP 0111 #tokens); `--json` emits
 * `{ entries: [{ dir, class }], path }`. This is the store's first
 * enumeration surface (LLP 0111 #list): `policy show` answers "what governs
 * this path", `list` answers "what have I marked on this machine". It
 * deliberately lists only the machine-local store - `.hypignore` dotfiles
 * are discovered per-path by the ancestor walk and cannot be enumerated
 * without a filesystem crawl, and `show` already names them when they
 * govern. An empty store lists zero entries successfully.
 *
 * @ref LLP 0110 [implements]: names the machine-local store's enumeration surface with the class-neutral verb
 * @ref LLP 0111#list [implements]: the store's first enumeration surface; `--json` emits `{ entries, path }`
 * @ref LLP 0111#tokens [implements]: a corrupt store still speaks the policy-store wording, never "the local-only list"
 * @ref LLP 0103#cli [constrained-by]: enumerates the version-2 class-per-entry store as-is; no format change
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
const POLICY_CLIENT_USAGE = 'hyp privacy client [<name>] [sync|local-only] [--json]'

/** How the per-client store is named to a human, mirroring {@link STORE_LABEL}. */
const CLIENT_STORE_LABEL = 'machine-local client policy store'

/**
 * The `policy client` edge's wording for a corrupt client-sync store,
 * mirroring {@link reportUnreadableStore} for the directory store (same
 * span-tagging rationale, issue #413).
 *
 * @param {CommandRunContext} ctx
 * @param {ClientSyncListUnreadableError} err
 * @returns {number}
 */
function reportUnreadableClientStore(ctx, err) {
  getActiveSpan()?.setAttribute(Attr.ERROR_KIND, err.error_kind)
  ctx.stderr.write(`error: the ${CLIENT_STORE_LABEL} at '${err.filePath}' is unreadable or malformed\n`)
  return 1
}

/**
 * @param {string[]} argv
 * @returns {{ name?: string, token?: 'sync' | 'local-only', json: boolean, error?: string }}
 */
function parsePolicyClientArgs(argv) {
  const empty = { json: false }
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      name: { type: 'string' },
      class: { type: 'string', enum: ['sync', 'local-only'] },
      json: { type: 'boolean', default: false },
    },
    positional: ['name', 'class'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { ...empty, error: `usage: ${POLICY_CLIENT_USAGE}` }
  if (!parsed.ok) return { ...empty, error: parsed.error }
  const p = /** @type {{ name?: string, class?: 'sync' | 'local-only', json: boolean }} */ (parsed.params)
  return { name: p.name, token: p.class, json: p.json }
}

/**
 * Resolve the catalog and layered config for provenance classification,
 * best-effort: a broken config layer must not lock the user out of editing
 * their own opt-out store, so a resolution failure degrades to "provenance
 * unknown" (`layered: null`), which never blocks a write - only a proven
 * `'central'` classification does (LLP 0188 #locked); the resolver applies
 * the same exemption at build time, so a wrongly accepted entry is inert,
 * never a leak.
 *
 * @param {CommandRunContext} ctx
 */
async function resolveClientPolicyContext(ctx) {
  const catalog = await buildAttachPluginCatalog(ctx)
  const obsEnv = readObservabilityEnv(ctx.env)
  const configPath = ctx.env.HYP_CONFIG
    ? path.resolve(ctx.env.HYP_CONFIG)
    : defaultConfigPath(obsEnv.hypHome)
  /** @type {Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>> | null} */
  let layered = null
  try {
    layered = await resolveLayeredConfigFromDisk({
      stateRoot: obsEnv.stateDir,
      configPath,
      knownPlugins: catalog.pluginMetadata,
      knownDatasets: catalog.knownDatasets,
    })
  } catch { /* provenance degrades to unknown; the write path stays available */ }
  return { catalog, layered, stateDir: obsEnv.stateDir }
}

/**
 * Name the config layers that exist but cannot be read, for a receipt that
 * must qualify where rows go, or null when every layer read cleanly. A missing
 * local file is an absence, not a failure, and a resolution that threw left
 * nothing verified. Only paths reach the copy: a parse error can quote the
 * file, so its message never does.
 *
 * @param {Awaited<ReturnType<typeof resolveLayeredConfigFromDisk>> | null} layered
 * @param {string} stateDir
 * @returns {string | null}
 */
function unreadableConfigLayers(layered, stateDir) {
  if (!layered) return "this machine's config"
  /** @type {string[]} */
  const parts = []
  const central = centralLayerUnreadable({ stateDir, centralLoaded: layered.centralLoaded })
  if (central) parts.push(`the config managed by your team (${central.configPath})`)
  const local = layered.localLoaded
  if (local && !local.ok && local.errorKind !== 'config_missing') parts.push(`the local config (${local.configPath})`)
  return parts.length > 0 ? parts.join(' and ') : null
}

/**
 * `hyp policy client [<name>] [sync|local-only] [--json]`
 *
 * The per-client sibling of the directory verbs (LLP 0188): on an enrolled
 * machine every configured source syncs by default, and this verb edits the
 * machine-local opt-out store that keeps a client's rows local. With no
 * arguments it enumerates the store plus the current syncing/local-only
 * picture; with a name it reports that client's state; with a trailing
 * token it writes (`local-only` opts out, `sync` removes the opt-out,
 * idempotent both ways). A source the central config carries always syncs
 * and cannot be opted out (LLP 0188 #locked). Flipping back to `sync`
 * ships only future rows by itself: withholding is drop-but-advance, so the
 * standing-policy mutation does not retroactively upload anything. The
 * confirmation points at the separate, consent-gated history replay.
 *
 * @ref LLP 0188#opt-out [implements]: the post-onboarding CLI surface over the client-sync store
 * @ref LLP 0188#locked [implements]: a central-classified source is refused with the managed-by-your-fleet wording
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runPolicyClient(argv, ctx) {
  const parsed = parsePolicyClientArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const { catalog, layered, stateDir } = await resolveClientPolicyContext(ctx)
  const storePath = clientSyncListPath(stateDir)
  /** @type {ClientSyncEntry[] | null} */
  let entries
  try {
    entries = await readClientSyncEntries({ stateDir })
  } catch (err) {
    if (!(err instanceof ClientSyncListUnreadableError)) throw err
    return reportUnreadableClientStore(ctx, err)
  }
  const optedOut = new Set((entries ?? []).map((e) => e.source))
  /** @type {(name: string) => 'central' | 'local' | 'absent' | 'unknown'} */
  const provenanceOf = (name) =>
    layered ? classifyClientProvenance(name, layered, catalog) : 'unknown'

  if (!parsed.name) {
    if (parsed.json) {
      ctx.stdout.write(JSON.stringify({ entries: entries ?? [], path: storePath }) + '\n')
      return 0
    }
    if (optedOut.size === 0) {
      ctx.stdout.write(`no clients are kept local-only - every configured source syncs by default (${CLIENT_STORE_LABEL}: ${storePath})\n`)
      return 0
    }
    ctx.stdout.write(`clients kept local-only: ${[...optedOut].sort().join(' · ')}\n`)
    ctx.stdout.write(`(${CLIENT_STORE_LABEL}: ${storePath})\n`)
    return 0
  }

  const name = parsed.name
  const known = catalog.pickerDescriptors.has(name) || catalog.clientDescriptors.has(name)
  if (!known) {
    const knownIds = [...catalog.pickerDescriptors.keys()].sort().join(', ')
    ctx.stderr.write(`error: unknown client '${name}' (known: ${knownIds})\n`)
    return 2
  }
  const provenance = provenanceOf(name)

  if (!parsed.token) {
    if (parsed.json) {
      const state = provenance === 'central' ? 'sync' : optedOut.has(name) ? 'local-only' : 'sync'
      ctx.stdout.write(JSON.stringify({ source: name, state, managed: provenance === 'central', path: storePath }) + '\n')
      return 0
    }
    if (provenance === 'central') {
      ctx.stdout.write(`${name}: sync (managed by your team)\n`)
    } else if (optedOut.has(name)) {
      ctx.stdout.write(`${name}: local-only (${CLIENT_STORE_LABEL})\n`)
    } else {
      ctx.stdout.write(`${name}: sync (default)\n`)
    }
    return 0
  }

  // Where this machine's rows actually go, from the effective config this
  // command already resolved: a hand-authored `@hypaware/central` sink in the
  // local layer forwards too (issue #2249), while the lock above stays on the
  // central layer. A self-hosted enrollment is a supported lane, so no line
  // below may call the destination "the cloud".
  // @ref LLP 0134#custom-url-deferred [constrained-by]: the receipt names the server this machine forwards to, hosted or not
  const origins = centralSinkOrigins(layered?.effective)
  const destination = syncDestinationName(origins)
  // A layer nobody can read may forward somewhere this receipt cannot name, so
  // no line below states an unqualified destination while one is unread.
  const unreadable = unreadableConfigLayers(layered, stateDir)

  if (parsed.token === 'local-only') {
    if (provenance === 'central') {
      ctx.stderr.write(`error: '${name}' is managed by your team and always syncs to ${destination}\n`)
      if (unreadable) ctx.stderr.write(`  ${unreadable} cannot be read, so other destinations cannot be ruled out\n`)
      return 1
    }
    const next = [...(entries ?? []), { source: name, class: /** @type {'local-only'} */ ('local-only') }]
    try {
      await writeClientSyncEntries({ stateDir, entries: next })
    } catch (err) {
      if (!(err instanceof ClientSyncListUnreadableError)) throw err
      return reportUnreadableClientStore(ctx, err)
    }
    ctx.stdout.write(`${name}: local-only${optedOut.has(name) ? ' (unchanged)' : ''}\n`)
    ctx.stdout.write(`  future ${name} rows stay on this machine; rows already exported are not recalled\n`)
    // A layer yielding no config is either verifiably absent or merely
    // unreadable, and only the first is "not connected": an enrollment nobody
    // can read is not evidence that there is none (issue #2223), and a local
    // sink forwards with no enrollment at all (issue #2249). The opt-out above
    // is already written in every case.
    if (unreadable) {
      ctx.stdout.write(origins.length > 0
        ? `  ${unreadable} cannot be read, so this machine's destinations beyond ${destination} cannot be verified; the opt-out is recorded either way\n`
        : `  ${unreadable} cannot be read, so whether it syncs to a HypAware server cannot be verified; the opt-out is recorded either way\n`)
    } else if (origins.length === 0) {
      ctx.stdout.write('  this machine is not connected to a HypAware server; the opt-out takes effect if it connects\n')
    }
    return 0
  }

  // token === 'sync': remove the opt-out, idempotent.
  if (!optedOut.has(name)) {
    ctx.stdout.write(`${name}: sync${provenance === 'central' ? ' (managed by your team)' : ' (default, unchanged)'}\n`)
    return 0
  }
  try {
    await writeClientSyncEntries({ stateDir, entries: (entries ?? []).filter((e) => e.source !== name) })
  } catch (err) {
    if (!(err instanceof ClientSyncListUnreadableError)) throw err
    return reportUnreadableClientStore(ctx, err)
  }
  ctx.stdout.write(`${name}: sync\n`)
  // @ref LLP 0188#no-retroactive-ship [implements]: changing standing policy remains future-only
  // @ref LLP 0345#command [implements]: the policy transition points at the separate attended history replay
  if (!unreadable) {
    ctx.stdout.write(`  future ${name} rows sync to ${destination}\n`)
  } else {
    // The removal is recorded, but where the rows go is not provable: name a
    // readable destination only as a known one (issue #2235).
    ctx.stdout.write(origins.length > 0
      ? `  future ${name} rows are eligible to sync, including to ${destination}; ${unreadable} cannot be read, so the complete list of destinations cannot be verified\n`
      : `  future ${name} rows are eligible to sync, but ${unreadable} cannot be read, so where they go cannot be verified\n`)
  }
  ctx.stdout.write(`  to upload retained history too: hyp sync --history ${name}\n`)
  return 0
}

/**
 * Validate setup's explicit privacy choices without writing. The returned
 * action runs after config commit and before client attachment or backfill.
 * @param {CommandRunContext} ctx
 * @param {{ syncClients?: string[], localOnlyClients?: string[], newFolders?: FolderAskMode }} choices
 * @returns {Promise<((dryRun: boolean) => Promise<number>) | null>}
 * @ref LLP 0462#privacy-flags [implements]: omitted choices preserve policy; refusal and dry runs write nothing
 */
export async function prepareSetupPrivacy(ctx, choices) {
  const sync = new Set(choices.syncClients ?? [])
  const localOnly = new Set(choices.localOnlyClients ?? [])
  const { catalog, layered, stateDir } = await resolveClientPolicyContext(ctx)
  for (const name of new Set([...sync, ...localOnly])) {
    if (!catalog.pickerDescriptors.has(name) && !catalog.clientDescriptors.has(name)) {
      ctx.stderr.write(`hyp setup: unknown privacy client '${name}'\n`)
      return null
    }
    if (localOnly.has(name) && layered && classifyClientProvenance(name, layered, catalog) === 'central') {
      ctx.stderr.write(`hyp setup: '${name}' is managed by your team and cannot be kept local-only\n`)
      return null
    }
  }
  try {
    if (sync.size || localOnly.size) await readClientSyncEntries({ stateDir })
    if (choices.newFolders !== undefined) await readFolderAskMode({ stateDir })
  } catch (err) {
    if (err instanceof ClientSyncListUnreadableError) reportUnreadableClientStore(ctx, err)
    else if (err instanceof FolderAskUnreadableError) reportUnreadableFolderAsk(ctx, err)
    else throw err
    return null
  }
  return async dryRun => withSpan('wizard.privacy.commit', {
    [Attr.COMPONENT]: 'wizard', [Attr.OPERATION]: 'wizard.privacy.commit',
    dry_run: dryRun, sync_count: sync.size, local_only_count: localOnly.size,
    ...(choices.newFolders ? { folder_mode: choices.newFolders } : {}),
  }, async () => {
    if (dryRun) {
      ctx.stdout.write('(dry-run) Would apply the requested client-sharing and new-folder preferences\n')
      return 0
    }
    // Re-read at commit so unrelated edits made during setup survive.
    if (sync.size || localOnly.size) {
      const entries = (await readClientSyncEntries({ stateDir })) ?? []
      const next = entries.filter(entry => !sync.has(entry.source) && !localOnly.has(entry.source))
      for (const source of localOnly) next.push({ source, class: 'local-only' })
      await writeClientSyncEntries({ stateDir, entries: next })
      ctx.stdout.write('Client-sharing preferences saved. Changes apply to future rows; exported rows are not recalled and retained history is not uploaded.\n')
    }
    if (choices.newFolders !== undefined) {
      const { marked } = await switchFolderAskMode({ stateDir, mode: choices.newFolders, recordedFolders: () => listRecordedFolders(ctx) })
      ctx.stdout.write(`New folders: ${choices.newFolders}. Existing folder classifications are unchanged.\n`)
      if (choices.newFolders === 'ask') ctx.stdout.write(`${FOLDER_ASK_ON_NOTE}\n${NO_FOLDER_NOTE}\n${keptFoldersLine(marked, '')}`)
    }
    return 0
  }, { component: 'wizard' })
}

const POLICY_FOLDERS_USAGE = 'hyp privacy folders [ask|sync] [--json]'

/** How the folder-ask preference is named to a human. */
const FOLDER_ASK_STORE_LABEL = 'machine-local new-folder preference'

/**
 * The two modes stated as the consequence the user cares about, not as the
 * token they typed. `sync` is the default (LLP 0200 #default); `ask` buys
 * the per-folder session-start question (LLP 0106).
 *
 * @type {Record<FolderAskMode, string>}
 */
const FOLDER_ASK_STATE_LINE = {
  // @ref LLP 0622#copy [implements]: the mode is stated as its consequence, which is now what is collected
  ask: 'ask - nothing is collected from a new folder until you say how to handle it',
  sync: 'sync - they sync without asking (the default)',
}

/**
 * How to let a waiting folder in, said wherever the ask is turned on. Most
 * clients never ask, so this command is the way in for them.
 *
 * @ref LLP 0622#copy [implements]: turning the ask on names the way to answer for a folder
 */
const FOLDER_ASK_ON_NOTE = "answer for a folder with 'hyp privacy set <path> sync|local-only|ignore'"

/**
 * The half of the mode that has no question and no answer to give.
 *
 * @ref LLP 0625#copy [implements]: turning the ask on says that chats with no folder stop being recorded
 */
const NO_FOLDER_NOTE = 'chats that record no folder are not recorded while this is on'

/**
 * What the switch did to the folders this machine already records.
 *
 * @ref LLP 0623#said [implements]: the switch prints how many folders it marked and how to review them
 * @param {number} marked
 * @param {string} indent
 * @returns {string} a whole line, or nothing when no folder was marked
 */
function keptFoldersLine(marked, indent) {
  if (marked === 0) return ''
  return `${indent}${marked} folder${marked === 1 ? '' : 's'} you already record ${marked === 1 ? 'stays' : 'stay'} sync ('hyp privacy list' to review)\n`
}

/**
 * @param {string[]} argv
 * @returns {{ mode?: FolderAskMode, json: boolean, error?: string }}
 */
function parsePolicyFoldersArgs(argv) {
  const empty = { json: false }
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: [...FOLDER_ASK_MODES] },
      json: { type: 'boolean', default: false },
    },
    positional: ['mode'],
  }, STRICT_SHORT_FLAGS)
  if ('help' in parsed) return { ...empty, error: `usage: ${POLICY_FOLDERS_USAGE}` }
  if (!parsed.ok) return { ...empty, error: parsed.error }
  const p = /** @type {{ mode?: FolderAskMode, json: boolean }} */ (parsed.params)
  return { mode: p.mode, json: p.json }
}

/**
 * `hyp policy folders [ask|sync] [--json]`
 *
 * The standing answer to the session-start classification question
 * (LLP 0106): whether opening a session in a folder nobody has classified
 * asks how to handle it, or lets it sync under the implicit default without
 * asking. `sync` is the default (LLP 0200 #default) and the wizard's
 * new-folder step is where most machines set it; this verb is the standing
 * control afterwards. With no argument it reports the current mode; with
 * `ask` or `sync` it writes one, idempotently.
 *
 * The mode is a collection rule, not only a prompt preference. With `ask`, a
 * folder nothing governs is not collected (LLP 0622) and a chat with no
 * folder is not recorded (LLP 0625). What neither mode touches is an explicit
 * marking: `.hypignore` dotfiles and every entry `hyp policy set` wrote
 * resolve the same in both, so nothing already marked local-only or ignored
 * starts syncing because the ask was turned off.
 *
 * @ref LLP 0200#cli [implements]: the post-onboarding surface over the folder-ask preference, the sibling of `policy client`
 * @ref LLP 0622#rule [constrained-by]: `ask` changes how an unmarked folder resolves; explicit markings are untouched in both modes
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runPolicyFolders(argv, ctx) {
  const parsed = parsePolicyFoldersArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const storePath = folderAskPath(stateDir)

  if (!parsed.mode) {
    /** @type {FolderAskMode} */
    let mode
    try {
      mode = await readFolderAskMode({ stateDir })
    } catch (err) {
      if (!(err instanceof FolderAskUnreadableError)) throw err
      return reportUnreadableFolderAsk(ctx, err)
    }
    if (parsed.json) {
      ctx.stdout.write(JSON.stringify({ mode, path: storePath }) + '\n')
      return 0
    }
    ctx.stdout.write(`new folders: ${FOLDER_ASK_STATE_LINE[mode]}\n`)
    ctx.stdout.write(`(${FOLDER_ASK_STORE_LABEL}: ${storePath})\n`)
    return 0
  }

  const mode = parsed.mode
  let marked
  try {
    // @ref LLP 0623#rule [implements]: turning the ask on keeps the folders already recorded
    ;({ marked } = await switchFolderAskMode({ stateDir, mode, recordedFolders: () => listRecordedFolders(ctx) }))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    // @ref LLP 0623#fail-closed [implements]: the mode did not change, and the error says so
    ctx.stderr.write(`error: could not set the ${FOLDER_ASK_STORE_LABEL} at '${storePath}' (${detail}); it is unchanged\n`)
    return 1
  }
  if (parsed.json) {
    ctx.stdout.write(JSON.stringify({ mode, path: storePath, ...(mode === 'ask' ? { marked } : {}) }) + '\n')
    return 0
  }
  ctx.stdout.write(`new folders: ${FOLDER_ASK_STATE_LINE[mode]}\n`)
  if (mode === 'ask') ctx.stdout.write(`  ${FOLDER_ASK_ON_NOTE}\n  ${NO_FOLDER_NOTE}\n${keptFoldersLine(marked, '  ')}`)
  // Say what did *not* change: turning the ask off is the surprising one,
  // and "I stopped being asked" must not read as "everything now syncs".
  ctx.stdout.write(
    mode === 'sync'
      ? "  folders you already marked keep their class; mark one any time with 'hyp privacy set <path> local-only|ignore'\n"
      : '  a folder that already has a class is never asked about again\n'
  )
  return 0
}

/**
 * The `policy folders` edge's wording for a corrupt preference file,
 * mirroring {@link reportUnreadableStore} (same span-tagging rationale).
 *
 * @param {CommandRunContext} ctx
 * @param {FolderAskUnreadableError} err
 * @returns {number}
 */
function reportUnreadableFolderAsk(ctx, err) {
  getActiveSpan()?.setAttribute(Attr.ERROR_KIND, err.error_kind)
  ctx.stderr.write(`error: the ${FOLDER_ASK_STORE_LABEL} at '${err.filePath}' is unreadable or malformed\n`)
  ctx.stderr.write(`  repair or remove it, or run 'hyp privacy folders ask' to rewrite it\n`)
  return 1
}

export async function runPolicyList(argv, ctx) {
  const parsed = parsePolicyListArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`error: ${parsed.error}\n`)
    return 2
  }
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const listPath = localOnlyListPath(stateDir)
  let entries
  try {
    entries = await readLocalOnlyEntries({ stateDir })
  } catch (err) {
    if (!(err instanceof LocalOnlyListUnreadableError)) throw err
    return reportUnreadableStore(ctx, err)
  }
  // The per-client opt-out store (LLP 0188) is enumerated alongside the
  // directory entries: `list` answers "what have I marked on this machine",
  // and a client marking is exactly that. Additive: the `--json` byte-compat
  // guarantee binds `policy show --json` (LLP 0111 #show), not `list`.
  const clientStorePath = clientSyncListPath(stateDir)
  /** @type {ClientSyncEntry[]} */
  let clientEntries = []
  try {
    clientEntries = (await readClientSyncEntries({ stateDir })) ?? []
  } catch (err) {
    if (!(err instanceof ClientSyncListUnreadableError)) throw err
    return reportUnreadableClientStore(ctx, err)
  }

  // The new-folder preference (LLP 0200) rides along for the same reason:
  // it is a machine-local answer the user gave, and a machine that stopped
  // asking should be able to see that here rather than only by opening a
  // session somewhere new and noticing the silence.
  /** @type {FolderAskMode} */
  let folderAsk
  try {
    folderAsk = await readFolderAskMode({ stateDir })
  } catch (err) {
    if (!(err instanceof FolderAskUnreadableError)) throw err
    return reportUnreadableFolderAsk(ctx, err)
  }

  if (parsed.json) {
    ctx.stdout.write(JSON.stringify({
      entries,
      path: listPath,
      clients: { entries: clientEntries, path: clientStorePath },
      folders: { mode: folderAsk, path: folderAskPath(stateDir) },
    }) + '\n')
    return 0
  }

  // Only the non-default mode is worth a line here: `list` exists to show
  // what the user changed, and printing the product default on every run
  // would be noise. `hyp status` and `hyp policy folders` state the mode
  // unconditionally for anyone who wants it either way.
  const folderLine = folderAsk === DEFAULT_FOLDER_ASK_MODE
    ? null
    : `new folders: ${FOLDER_ASK_STATE_LINE[folderAsk]}\n`

  if (entries.length === 0 && clientEntries.length === 0) {
    // The empty-store line still prints: "no machine-local entries" and the
    // store path are what this run reports, and a non-default folder mode is
    // an addition to that, not a replacement for it.
    ctx.stdout.write(`no machine-local entries (policy store: ${listPath})\n`)
    if (folderLine) ctx.stdout.write(folderLine)
    return 0
  }
  for (const entry of entries) {
    ctx.stdout.write(`${entry.dir}: ${PUBLIC_VOCABULARY.className(entry.class)}\n`)
  }
  if (entries.length > 0) ctx.stdout.write(`(policy store: ${listPath})\n`)
  if (clientEntries.length > 0) {
    ctx.stdout.write(`clients kept local-only: ${clientEntries.map((e) => e.source).sort().join(' · ')}\n`)
    ctx.stdout.write(`(${CLIENT_STORE_LABEL}: ${clientStorePath})\n`)
  }
  if (folderLine) ctx.stdout.write(folderLine)
  return 0
}
