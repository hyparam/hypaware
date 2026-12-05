// @ts-check

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

import { parseCoreCommandArgv } from '../cli/command_args.js'
import { CREDENTIAL_KEYS, SECRET_MASK, redactSecretText } from '../secret_rules.js'
import { daemonLogDir, daemonLogPath, hypHomeFromEnv, localConfigPath, processingStateRoot, stateRootOf } from '../runtime/paths.js'
import { isPlainObject, redactUrlUserinfo } from '../util/json_util.js'
import { versionInfo } from './misc.js'
import { runStatus } from './status.js'
import { runPluginList } from './plugin.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 */

const gzip = promisify(zlib.gzip)

/** Each log contributes at most its last 10 MB, so the bundle stays bounded. */
export const LOG_CAP_BYTES = 10 * 1024 * 1024

// Broader than CREDENTIAL_KEYS on purpose: a bundle leaves the machine, so a
// config key that merely looks like it holds a secret is masked too.
const SECRET_KEY_NAME = /token|secret|key|passw|credential/i

export const BUNDLE_SUMMARY =
  'Bundling: environment, status, installed plugins, config (secrets redacted), and the last 10 MB of each HypAware log. ' +
  'No conversations, transcripts, cache data, or credentials are included.\n'

/**
 * `hyp debug bundle [--out <path>]`: write one gzipped JSON file a user can
 * send to support, then print its path and size.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 * @ref LLP 0639#contents [implements]: an allowlist of files, never a directory walk, so a credentials file cannot ride along
 */
export async function runDebugBundle(argv, ctx) {
  const parsed = parseCoreCommandArgv('debug bundle', argv, ctx)
  if (!parsed.ok) return parsed.code
  const now = new Date()
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const out = path.resolve(ctx.cwd, typeof parsed.params.out === 'string' ? parsed.params.out : `hyp-debug-${stamp}.json.gz`)

  ctx.stdout.write(BUNDLE_SUMMARY)
  const files = await collectDebugFiles({
    env: ctx.env,
    status: () => captureJson(runStatus, ['--json'], ctx),
    plugins: () => captureJson(runPluginList, ['--json'], ctx),
  })
  const body = JSON.stringify({ format: 'hypaware-debug-bundle', version: 1, created_at: now.toISOString(), files })
  const bytes = await gzip(body)
  await fsp.writeFile(out, bytes, { mode: 0o600 })
  ctx.stdout.write(`Wrote ${out} (${formatSize(bytes.length)})\n`)
  return 0
}

/**
 * Every file the bundle holds, by name. A missing log is simply absent; a
 * section that cannot be produced records its error instead of failing the
 * whole bundle, since a broken install is when one is needed most.
 *
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   status: () => Promise<string>,
 *   plugins: () => Promise<string>,
 *   capBytes?: number,
 * }} args
 * @returns {Promise<Record<string, string>>}
 */
export async function collectDebugFiles({ env, status, plugins, capBytes = LOG_CAP_BYTES }) {
  const hypHome = hypHomeFromEnv(env)
  const stateRoot = stateRootOf(hypHome)
  /** @type {Record<string, string>} */
  const files = {}
  const info = versionInfo(env)
  files['environment.json'] = JSON.stringify({
    hyp_version: info.version,
    node: info.node,
    platform: info.platform,
    arch: info.arch,
    os_release: os.release(),
  }, null, 2)
  files['status.json'] = await settle(status)
  files['plugins.json'] = await settle(plugins)

  const configPath = env.HYP_CONFIG ? path.resolve(env.HYP_CONFIG) : localConfigPath(hypHome)
  const config = await readOptional(configPath)
  if (config !== undefined) {
    let redacted
    try {
      redacted = JSON.stringify(redactConfig(JSON.parse(config)), null, 2)
    } catch {
      redacted = JSON.stringify({ error: 'config is not valid JSON; not included' })
    }
    files['config.json'] = redactSecretText(redacted)
  }

  // The CLI log comes from PR #3122 (`cliLogPath`); named here by its file so
  // this works before and after it lands.
  const logs = [
    ['logs/cli.log', path.join(daemonLogDir(stateRoot), 'cli.log')],
    ['logs/cli.log.1', path.join(daemonLogDir(stateRoot), 'cli.log.1')],
    ['logs/daemon.log', daemonLogPath(stateRoot)],
    ['processing/logs/daemon.log', daemonLogPath(processingStateRoot(stateRoot))],
  ]
  for (const [name, file] of logs) {
    const text = await readTail(file, capBytes)
    if (text !== undefined) files[name] = redactSecretText(text)
  }
  return files
}

/**
 * Mask every value under a key that looks like it holds a secret, and every
 * recognised secret inside the remaining strings.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactConfig(value) {
  if (Array.isArray(value)) return value.map(redactConfig)
  if (isPlainObject(value)) {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, child] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      out[key] = CREDENTIAL_KEYS.test(key) || SECRET_KEY_NAME.test(key) ? SECRET_MASK : redactConfig(child)
    }
    return out
  }
  return typeof value === 'string' ? redactSecretText(redactUrlUserinfo(value)) : value
}

/**
 * The last `capBytes` of a file, starting at a line boundary when cut. Reads
 * only the tail, so a large log costs at most `capBytes` of memory.
 *
 * @param {string} file
 * @param {number} capBytes
 * @returns {Promise<string | undefined>} undefined when the file is absent
 */
export async function readTail(file, capBytes) {
  let handle
  try {
    handle = await fsp.open(file, 'r')
  } catch {
    return undefined
  }
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, capBytes)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    if (size > capBytes) {
      const newline = text.indexOf('\n')
      text = `[truncated: last ${capBytes} of ${size} bytes]\n` + (newline === -1 ? text : text.slice(newline + 1))
    }
    return text
  } finally {
    await handle.close()
  }
}

/** @param {string} file @returns {Promise<string | undefined>} */
async function readOptional(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return undefined
  }
}

/** @param {() => Promise<string>} produce @returns {Promise<string>} */
async function settle(produce) {
  try {
    return redactSecretText(await produce())
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Run an existing `--json` command in-process and keep what it printed.
 *
 * @param {(argv: string[], ctx: CommandRunContext) => Promise<number>} run
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<string>}
 */
async function captureJson(run, argv, ctx) {
  /** @type {string[]} */
  const chunks = []
  const sink = /** @type {CommandRunContext['stdout']} */ (/** @type {unknown} */ ({
    /** @param {unknown} chunk */
    write(chunk) { chunks.push(String(chunk)); return true },
  }))
  await run(argv, { ...ctx, stdout: sink, stderr: sink })
  return chunks.join('')
}

/** @param {number} bytes */
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
