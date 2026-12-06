// @ts-check

import os from 'node:os'
import process from 'node:process'
import { performance } from 'node:perf_hooks'
import { getLogger } from '../observability/index.js'
import { versionInfo } from '../commands/misc.js'
import { isNpxBinPath } from './global_install.js'
import { isTty } from './stdio.js'
import { redactSecretText } from '../secret_rules.js'

/**
 * One start line, one finish (or failure) line per CLI command, so an
 * onboarding problem can be read back from the logs after the fact: which
 * command ran, on what machine and runtime, how it ended and how long it took.
 *
 * Nothing here records argv beyond the command words, or the value of any
 * environment variable: argv can carry tokens and join codes, and proxy URLs
 * can carry credentials, so the environment is reported as set or not set.
 */

/**
 * The client hooks run on every tool call of an attached AI client and must
 * stay fast, so they get no lifecycle lines at all.
 *
 * @param {string[]} argv
 * @returns {boolean}
 */
export function isClientHookCommand(argv) {
  return typeof argv[0] === 'string' && argv[0].endsWith('-hook')
}

/**
 * The command words of argv: the first token, and the second only when the
 * pair is a known command name. Any other argv is left out, because it can
 * hold a token, a path, or a query. The first token is kept even when it is
 * no command, since what an agent guessed at is worth seeing, but with
 * secrets masked and cut to 64 characters, in case it is a pasted token.
 *
 * @param {string[]} argv
 * @param {(name: string) => boolean} isKnown
 * @returns {string}
 */
export function commandName(argv, isKnown) {
  const first = typeof argv[0] === 'string' ? argv[0] : ''
  const second = argv[1]
  if (first && typeof second === 'string' && !second.startsWith('-') && isKnown(`${first} ${second}`)) {
    return `${first} ${second}`
  }
  return redactSecretText(first).slice(0, 64)
}

/**
 * Whether the environment variables that most often explain a network or
 * install failure are set. Booleans only, never values.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, boolean>}
 */
export function environmentFlags(env) {
  return {
    https_proxy_set: Boolean(env.HTTPS_PROXY || env.https_proxy),
    http_proxy_set: Boolean(env.HTTP_PROXY || env.http_proxy),
    no_proxy_set: Boolean(env.NO_PROXY || env.no_proxy),
    node_extra_ca_certs_set: Boolean(env.NODE_EXTRA_CA_CERTS),
    hyp_home_set: Boolean(env.HYP_HOME),
  }
}

/**
 * @param {unknown} error
 * @returns {{ error_name: string, error_message: string, error_stack?: string }}
 */
export function errorFields(error) {
  if (error instanceof Error) {
    return { error_name: error.name, error_message: error.message, error_stack: error.stack }
  }
  return { error_name: typeof error, error_message: String(error) }
}

/**
 * The lifecycle log for one command. `start` runs once the command words can
 * be told apart; `finish`, `failed` and `interrupted` close it.
 *
 * @param {string[]} argv
 * @param {number} [startedAt] a `performance.now()` reading; defaults to now
 */
export function createCommandLog(argv, startedAt = performance.now()) {
  const logger = getLogger('cli')
  let command = typeof argv[0] === 'string' ? redactSecretText(argv[0]).slice(0, 64) : ''
  const durationMs = () => Math.round(performance.now() - startedAt)
  return {
    /**
     * @param {(name: string) => boolean} isKnown
     * @param {unknown} stdout
     * @param {Record<string, string | undefined>} env
     */
    start(isKnown, stdout, env) {
      command = commandName(argv, isKnown)
      const info = versionInfo(env)
      logger.info('cli.command_start', {
        command,
        hypaware_version: info.version,
        node_version: info.node,
        platform: info.platform,
        arch: info.arch,
        os_release: os.release(),
        cpu_count: os.availableParallelism(),
        total_memory_bytes: os.totalmem(),
        stdout_tty: isTty(stdout),
        npx: typeof process.argv[1] === 'string' && isNpxBinPath(process.argv[1], env),
        ...environmentFlags(env),
      })
    },
    /** @param {number} exitCode */
    finish(exitCode) {
      logger.info('cli.command_finish', { command, exit_code: exitCode, duration_ms: durationMs() })
    },
    /** @param {unknown} error */
    failed(error) {
      logger.error('cli.command_failed', { command, duration_ms: durationMs(), ...errorFields(error) })
    },
    /** @param {string} signal */
    interrupted(signal) {
      logger.info('cli.command_interrupted', { command, signal, duration_ms: durationMs() })
    },
  }
}
