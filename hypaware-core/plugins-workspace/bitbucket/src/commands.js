// @ts-check

import { text } from '../../../../src/core/cli/tui/index.js'
import { isPromptCancelledError } from '../../../../src/core/cli/tui/runtime.js'
import { isTty } from '../../../../src/core/cli/tui-router.js'
import { withSpinner } from '../../../../src/core/cli/spinner.js'
import { credentialSource, loginBitbucket, logoutBitbucket, readBitbucketAuth } from './auth.js'
import { runBitbucketCaptureTick } from './capture.js'
import { repoSlug } from './keys.js'
import { getBitbucketClient, requireBitbucketRuntime } from './runtime.js'

/** @import { BitbucketRuntime, CommandRunContext } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/** @param {string[]} _argv @param {CommandRunContext} ctx */
export async function runBitbucket(_argv, ctx) {
  ctx.stdout.write('hyp bitbucket <connect|login|logout|status|backfill|sync>\n' +
    '  connect [--email <address>]     enable Bitbucket collection and sign in\n' +
    '  login [--email <address>]       store an API token (with its account email) or an access token\n' +
    '  logout                          remove the stored credential\n' +
    '  status                          verify the credential and show where it comes from\n' +
    '  backfill [workspace/repo ...]   pull full history into bitbucket_events\n' +
    '  sync                            run one poll tick now\n' +
    '\nBitbucket capture automatically projects bitbucket_events into the node/edge graph.\n')
  return 0
}

/**
 * `hyp bitbucket login [--email <address>]`. The token comes from a masked
 * prompt, or from standard input when it is not a terminal; it is never
 * accepted as an argument, where it would land in shell history.
 *
 * @ref LLP 0629#authentication [implements]: the token is read from a masked prompt or stdin, never from argv
 *
 * @param {string[]} argv @param {CommandRunContext} ctx
 */
export async function runBitbucketLogin(argv, ctx) {
  /** @type {string | undefined} */
  let email
  for (let i = 0; i < argv.length; i++) {
    const inline = /^--email=(.*)$/.exec(argv[i])
    if (inline) email = inline[1]
    else if (argv[i] === '--email' && i + 1 < argv.length) email = argv[++i]
    else return usage(ctx, 'login [--email <address>]')
  }
  const rt = requireBitbucketRuntime()
  const abort = new AbortController()
  const cancel = () => abort.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const stdin = ctx.stdin ?? process.stdin
    const interactive = isTty(stdin) && isTty(ctx.stdout)
    const io = { stdin, stdout: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (ctx.stdout)), env: rt.env, signal: abort.signal }
    if (email === undefined && interactive) {
      email = (await text({ ...io, title: 'Atlassian account email (leave empty for a workspace or repository access token)' })).trim()
    }
    const token = (interactive
      ? await text({ ...io, title: 'Bitbucket API token or access token', mask: true })
      : await readAll(stdin)).trim()
    if (!token) {
      ctx.stderr.write('hyp bitbucket login: no token given; paste it at the prompt or pipe it on standard input\n')
      return 2
    }
    const account = await loginBitbucket(rt.stateDir, { token, ...(email ? { email } : {}), signal: abort.signal })
    rt.log.info('bitbucket.login_completed', { operation: 'bitbucket.login', status: 'ok', kind: email ? 'api_token' : 'access_token' })
    ctx.stdout.write(account ? `Signed in to Bitbucket as ${account.nickname}.\n` : 'Bitbucket accepted the token; it is stored.\n')
    if (rt.env[rt.config.token_env]?.trim()) ctx.stdout.write(`Environment override ${rt.config.token_env} remains the effective capture credential.\n`)
    return 0
  } catch (err) {
    rt.log.warn('bitbucket.login_failed', { operation: 'bitbucket.login', error_kind: /** @type {any} */ (err)?.hypErrorKind ?? 'bitbucket_login_failed' })
    if (abort.signal.aborted || isPromptCancelledError(err)) return 130
    ctx.stderr.write(`hyp bitbucket login: ${message(err)}\n`)
    return 1
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

/** @param {string[]} argv @param {CommandRunContext} ctx */
export async function runBitbucketLogout(argv, ctx) {
  if (argv.length) return usage(ctx, 'logout')
  const rt = requireBitbucketRuntime()
  try {
    const removed = await logoutBitbucket(rt.stateDir)
    rt.log.info('bitbucket.logout_completed', { operation: 'bitbucket.logout', status: 'ok', removed })
    ctx.stdout.write(removed
      ? 'Bitbucket: stored credential removed. Revoke the token in Bitbucket or Atlassian account settings to end its access.\n'
      : 'Bitbucket: no stored credential to remove.\n')
    if (rt.env[rt.config.token_env]?.trim()) ctx.stdout.write(`Environment override ${rt.config.token_env} remains active; unset it to stop using it.\n`)
    return 0
  } catch {
    ctx.stderr.write('hyp bitbucket logout: cannot update the private credential file\n')
    return 1
  }
}

/** @param {string[]} argv @param {CommandRunContext} ctx */
export async function runBitbucketStatus(argv, ctx) {
  if (argv.length) return usage(ctx, 'status')
  const rt = requireBitbucketRuntime()
  try {
    const source = credentialSource(rt.stateDir, rt.config, rt.env)
    if (source === 'none') {
      ctx.stderr.write(`hyp bitbucket status: no credential; run \`hyp bitbucket login\` or set ${rt.config.token_env}\n`)
      return 1
    }
    const basic = source === 'environment' ? Boolean(rt.env[rt.config.email_env]?.trim()) : Boolean(readBitbucketAuth(rt.stateDir)?.email)
    ctx.stdout.write(`Bitbucket credential source: ${source === 'environment' ? `environment (${rt.config.token_env})` : 'stored login'}, ${basic ? 'API token' : 'access token'}.\n`)
    const account = await getBitbucketClient(rt).identity()
    ctx.stdout.write(account ? `Bitbucket account: ${account.nickname}.\n` : 'Bitbucket accepted the token (it cannot read a user account).\n')
    ctx.stdout.write(`Polling session-observed repositories every ${rt.config.poll_interval}; ${rt.config.ignore.length} ignored.\n`)
    return 0
  } catch (err) {
    ctx.stderr.write(`hyp bitbucket status: ${message(err)}\n`)
    return 1
  }
}

/** @param {string[]} argv @param {CommandRunContext} ctx */
export function runBitbucketSync(argv, ctx) {
  if (argv.length) return Promise.resolve(usage(ctx, 'sync'))
  return capture(ctx, 'sync', undefined)
}

/**
 * `hyp bitbucket backfill [workspace/repo ...]`. With no repository it
 * backfills the session-observed inventory; a named repository is imported
 * for this run even without session evidence.
 *
 * @param {string[]} argv @param {CommandRunContext} ctx
 */
export function runBitbucketBackfill(argv, ctx) {
  /** @type {string[]} */
  const repos = []
  for (const token of argv) {
    const slug = token.startsWith('-') ? null : repoSlug(token)
    if (!slug) {
      ctx.stderr.write(`hyp bitbucket backfill: expected "workspace/repo", got ${token}\n`)
      return Promise.resolve(2)
    }
    repos.push(slug)
  }
  return capture(ctx, 'backfill', repos)
}

/** @param {BitbucketRuntime} rt @returns {boolean} */
function signedOut(rt) {
  try {
    return credentialSource(rt.stateDir, rt.config, rt.env) === 'none'
  } catch {
    return false
  }
}

/** @param {CommandRunContext} ctx @param {'sync' | 'backfill'} name @param {string[] | undefined} only */
async function capture(ctx, name, only) {
  const rt = requireBitbucketRuntime()
  const abort = new AbortController()
  const cancel = () => abort.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const result = await withSpinner({ stdout: ctx.stdout, env: rt.env, label: 'Collecting Bitbucket activity...' },
      () => runBitbucketCaptureTick(rt, { mode: name === 'backfill' ? 'backfill' : 'poll', ...(only?.length ? { only } : {}), signal: abort.signal }))
    ctx.stdout.write(`bitbucket ${name}: ${result.events} event(s) across ${result.visited} repo(s), ${result.requests} request(s)\n`)
    if (result.pending) {
      ctx.stdout.write(only?.length
        ? `Bounded work remains; run hyp bitbucket backfill ${only.join(' ')} again to continue.\n`
        : 'Bounded work remains; run hyp bitbucket sync or let the daemon resume it.\n')
    }
    for (const e of result.errors) ctx.stderr.write(`  ! ${e.repo}: ${e.error}\n`)
    // An empty run with nothing signed in says why it found nothing; the exit
    // stays 0, as `hyp github sync` does in the same state.
    if (result.errors.length === 0 && !result.cancelled && signedOut(rt)) {
      ctx.stderr.write(`hyp bitbucket ${name}: no credential; run \`hyp bitbucket login\` or set ${rt.config.token_env}\n`)
    }
    if (only?.length && result.repos === 0 && result.errors.length === 0) {
      ctx.stderr.write(`hyp bitbucket backfill: every named repository is excluded by ignore[]\n`)
      return 1
    }
    return result.cancelled ? 130 : result.errors.length ? 1 : 0
  } catch (err) {
    ctx.stderr.write(`hyp bitbucket ${name}: ${message(err)}\n`)
    return 1
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

/** Read a piped token, bounded: a credential is one short line. @param {NodeJS.ReadableStream} stream */
async function readAll(stream) {
  let data = ''
  for await (const chunk of stream) {
    data += String(chunk)
    if (data.length > 8192) break
  }
  return data
}

/** @param {CommandRunContext} ctx @param {string} form */
function usage(ctx, form) {
  ctx.stderr.write(`usage: hyp bitbucket ${form}\n`)
  return 2
}

/** Only a classified error's own message is safe to show. @param {unknown} err */
function message(err) {
  return /** @type {any} */ (err)?.hypErrorKind && err instanceof Error ? err.message : 'operation failed; check local state and retry'
}
