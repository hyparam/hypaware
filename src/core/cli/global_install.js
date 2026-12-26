// @ts-check

import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { isTty } from './stdio.js'
import { withSpinner } from './spinner.js'
import { fileURLToPath } from 'node:url'
import { Attr, getLogger, withSpan } from '../observability/index.js'
import { redactSecretText } from '../secret_rules.js'

/**
 * @import { CommandResult, CommandRunner, DurableBinResult } from '../../../src/core/cli/types.js'
 * @import { Span } from '../../../src/core/observability/runtime.js'
 */

const PACKAGE_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const PACKAGE_JSON = path.join(PACKAGE_ROOT, 'package.json')

/**
 * Error raised when npm refused the durable-bin upgrade: an unwritable global
 * prefix, no registry, a failed install. A distinct class because a caller
 * deciding whether to carry on without a daemon has to tell the environment
 * saying no from a bug here, and every message names the repair (#1386).
 */
export class GlobalInstallError extends Error {
  /**
   * @param {string} message
   * @param {{ globalBinInstalled?: boolean }} [opts] whether `npm install -g` had already
   *   landed a global `hyp` when this failed, so a caller can tell whether naming a `hyp`
   *   command as the repair names one that exists (#1395). The refusal itself has not.
   */
  constructor(message, opts) {
    super(message)
    this.name = 'GlobalInstallError'
    this.globalBinInstalled = opts?.globalBinInstalled === true
  }
}

/** A declined or unavailable durable install must stop setup before attach. */
export class DurableBinRequiredError extends GlobalInstallError {}

/**
 * Resolve the CLI before persisting a service. Headless runs try the global
 * install; an interactive run offers it first. Falling back to the existing
 * tree needs explicit consent or --force.
 *
 * @param {{
 *   binPath: string,
 *   env: NodeJS.ProcessEnv,
 *   stdout: { write(chunk: string): unknown },
 *   stderr: { write(chunk: string): unknown },
 *   stdin?: NodeJS.ReadableStream,
 *   interactive?: boolean,
 *   force?: boolean,
 *   confirm?: (question: string) => Promise<boolean>,
 *   runner?: CommandRunner,
 * }} opts
 * @returns {Promise<DurableBinResult>}
 */
// @ref LLP 0404#install-policy [implements]: a fragile daemon path needs consent or force
export function ensureDurableBin(opts) {
  return withSpan(
    'global_install.ensure_durable_bin',
    {
      [Attr.COMPONENT]: 'global_install',
      [Attr.OPERATION]: 'global_install.ensure_durable_bin',
      status: 'ok',
    },
    (span) => ensureDurableBinSteps(opts, span),
    { component: 'global_install' },
  )
}

/**
 * The body of {@link ensureDurableBin}, logging each step boundary so a failed
 * onboarding can be diagnosed from the log alone: how this copy was invoked,
 * which npm and prefix the install used, how `npm install -g` ended, and what
 * `hyp` resolves to afterwards.
 *
 * @param {Parameters<typeof ensureDurableBin>[0]} opts
 * @param {Span} span
 * @returns {Promise<DurableBinResult>}
 */
async function ensureDurableBinSteps(opts, span) {
  const log = getLogger('global_install')
  const binPath = path.resolve(opts.binPath)
  const ephemeral = isEphemeralBinPath(binPath, opts.env)
  log.info('global_install.invocation', {
    bin_path: binPath,
    invocation_kind: classifyInvocation(realpathOr(binPath), opts.env),
    ephemeral,
    node_path: process.execPath,
    node_version: process.version,
    node_version_manager: classifyVersionManager(process.execPath),
    npm_version: npmVersionFromUserAgent(opts.env.npm_config_user_agent),
    hyp_platform: process.platform,
  })
  if (!ephemeral) {
    logResolvedBin(log, binPath, 'already_durable', opts.env)
    return { binPath, installed: false, skipped: true }
  }

  const pkg = await readPackageIdentity()
  // @ref LLP 0632#command [implements]: the latest tag, so an older Node does not fall back to 1.14
  const packageSpec = `${pkg.name}@latest`
  const run = opts.runner ?? runCommand
  const interactive = opts.interactive ?? isTty(opts.stdin ?? process.stdin)
  const confirm = async (/** @type {string} */ question, defaultYes = false) => {
    if (opts.confirm) return opts.confirm(question)
    const { askYesNo } = await import('./confirm.js')
    return askYesNo(opts, question, { defaultYes })
  }
  let failure = ''
  const kind = isNpxBinPath(binPath, opts.env) ? 'npx' : 'node_modules install'
  opts.stderr.write(`warning: ${binPath} is ${describeEphemeralBinPath(binPath,
    'background capture and management commands can stop', opts.env)}.\n`)

  if (!interactive || await confirm(`Install a global CLI with npm install -g ${packageSpec}? [Y/n]: `, true)) {
    opts.stdout.write(`${kind} detected: installing durable CLI with npm install -g ${packageSpec}\n`)
    // npm exports its global prefix to the processes it runs (npx included),
    // so the pre-install view of the prefix usually costs no extra spawn.
    const envPrefix = opts.env.npm_config_global_prefix || undefined
    log.info('global_install.npm_install_start', {
      package_spec: packageSpec,
      ...describeNpmPrefix(envPrefix, process.platform),
    })
    try {
      const startedAt = Date.now()
      // npm prints nothing we pass on, and a cold install can take a minute or more.
      const install = await withSpinner(
        { stdout: opts.stdout, env: opts.env, label: 'Installing with npm…', quietWhenPlain: true },
        () => run('npm', ['install', '-g', packageSpec], { env: opts.env, cwd: PACKAGE_ROOT }),
      )
      const durationMs = Date.now() - startedAt
      if (install.exitCode !== 0) {
        const output = install.stderr || install.stdout
        const errorKind = classifyNpmInstallError(output)
        span.setAttribute(Attr.ERROR_KIND, errorKind)
        // Only on failure, and only when npm did not already say: one more
        // spawn is cheap next to the install that just failed.
        const prefix = envPrefix ?? await globalPrefix(run, opts.env).catch(() => undefined)
        log.error('global_install.npm_install_failed', {
          package_spec: packageSpec,
          exit_code: install.exitCode,
          duration_ms: durationMs,
          [Attr.ERROR_KIND]: errorKind,
          stderr_excerpt: npmOutputExcerpt(output),
          ...describeNpmPrefix(prefix, process.platform),
        })
        const detail = compactCommandError(install)
        throw new GlobalInstallError(`npm install -g ${packageSpec} failed${detail ? `: ${detail}` : ''}`)
      }
      log.info('global_install.npm_install', {
        package_spec: packageSpec,
        exit_code: install.exitCode,
        duration_ms: durationMs,
      })
      const prefix = await globalPrefix(run, opts.env)
      const globalBin = globalHypawareBin(prefix, process.platform)
      opts.stdout.write(`global CLI: ${globalBin}\n`)
      logResolvedBin(log, globalBin, 'installed', opts.env, describeNpmPrefix(prefix, process.platform))
      return { binPath: globalBin, installed: true, skipped: false, packageSpec, globalPrefix: prefix }
    } catch (err) {
      if (!(err instanceof GlobalInstallError)) throw err
      failure = err.message
      if (err.globalBinInstalled) {
        span.setAttribute(Attr.ERROR_KIND, 'npm_prefix_lookup_failed')
        log.error('global_install.npm_prefix_failed', {
          [Attr.ERROR_KIND]: 'npm_prefix_lookup_failed',
          message: err.message,
        })
      }
      opts.stderr.write(`warning: ${err.message}\n`)
    }
  } else {
    log.info('global_install.declined', { package_spec: packageSpec })
  }

  if (opts.force || (interactive && await confirm(
    'Continue with this installation anyway? Removing its directory can break capture and CLI commands. [y/N]: '
  ))) {
    opts.stderr.write(`warning: continuing with ${binPath}; keep this installation directory to retain background capture.\n`)
    logResolvedBin(log, binPath, 'kept_ephemeral', opts.env)
    return { binPath, installed: false, skipped: true }
  }
  log.error('global_install.durable_bin_required', {
    [Attr.ERROR_KIND]: failure ? 'global_install_failed' : 'global_install_declined',
  })
  throw new DurableBinRequiredError(
    (failure ? `${failure}. ` : '') +
    `A durable CLI is required. Run 'npm install -g ${packageSpec}' and retry setup, ` +
    'or pass --force to allow the existing installation despite the warning.'
  )
}

/**
 * npm injects temporary .bin directories into PATH, so only a `hyp` found
 * outside them is still there after this command exits. Any such `hyp`
 * keeps this quiet: which copy it is stays the user's business. This is
 * advice only: never change the user's shell configuration.
 * @param {string} binPath
 * @param {NodeJS.ProcessEnv} env
 * @param {{ write(chunk: string): unknown }} stderr
 */
// @ref LLP 0404#shell-availability [implements]: print a repair and an absolute command without editing the shell
export function writeCliPathGuidance(binPath, env, stderr) {
  if (findInstalledHypawareBin(env, process.platform, undefined, 'hyp')) return
  const quote = (/** @type {string} */ value) => "'" + value.replaceAll("'", "'\\''") + "'"
  stderr.write('warning: hyp is not on your shell PATH.\n')
  if (!isEphemeralBinPath(binPath, env) && path.basename(binPath) === 'hypaware') {
    stderr.write(`For sh/bash/zsh, add this line to your shell configuration: export PATH=${quote(path.dirname(binPath))}:"$PATH"\n`)
  } else {
    stderr.write("To make hyp available outside this directory, run: npm install -g hypaware@latest\n")
  }
  stderr.write(`Manage this installation now with: ${quote(process.execPath)} ${quote(binPath)} status\n`)
}

/**
 * @param {string} binPath
 * @param {NodeJS.ProcessEnv} env
 */
export function isNpxBinPath(binPath, env = process.env) {
  const normalized = path.resolve(binPath)
  const cache = env.npm_config_cache ? path.resolve(env.npm_config_cache) : undefined
  if (cache && isInside(normalized, path.join(cache, '_npx'))) return true
  return normalized.split(path.sep).includes('_npx')
}

/**
 * Whether an entrypoint a command is about to write down names a copy of the
 * CLI that will not outlive the writing.
 *
 * The entrypoint-side counterpart to the `$PATH` rule inside
 * {@link findInstalledHypawareBin}, and deliberately not the same test. The
 * walk judges a `$PATH` *directory*, where a `node_modules` segment is always
 * some project's `.bin` and can be refused outright. This judges a *script
 * inside a package tree*, and every npm-installed package lives under a
 * `node_modules` - npm's own global root (`<prefix>/lib/node_modules/<pkg>`,
 * or `<prefix>/node_modules/<pkg>` on Windows) included. Refusing every
 * `node_modules` here would report a plain `npm install -g` as ephemeral,
 * which is the one install this whole lane exists to steer people onto and the
 * install its warning names as the repair.
 *
 * What separates them is whose tree it is. A project's `node_modules` sits
 * beside that project's `package.json`, and `npm ci`, a branch switch, or a
 * plain `rm -rf` deletes it just as npm's prune deletes the `_npx` cache; the
 * global root has no manifest beside it, because it is npm's own directory and
 * not any project's dependency tree. So the test is the outermost
 * `node_modules` on the path and one `statSync` beside it. Outermost, because
 * every nested dependency (`<root>/node_modules/a/node_modules/b`) has a
 * manifest one level up whatever root it sits under: the enclosing project
 * decides, not the package.
 *
 * A manifest that cannot be read answers "durable", so the fail direction is a
 * missed ephemeral path - today's behaviour - and never a warning on a machine
 * with nothing wrong with it. For the entrypoint callers that is the whole
 * story, since nothing can be running out of a tree that is not there.
 * {@link isEphemeralRecordedBinPath} is the form for a path written down some
 * time ago, where a tree that is not there is the whole point. A global root
 * some other package manager does write a manifest beside (pnpm's `global/<n>`
 * and yarn's `config/yarn/global` are the two) reads as ephemeral. What that
 * costs is the `$PATH` walk each caller already runs: coming back empty it
 * records what it was handed, exactly as before, and pays one warning, which
 * for that reason names no tree it cannot prove
 * ({@link describeEphemeralBinPath}, issue #1625); finding something it records
 * the first durable `hypaware` on `$PATH`, which is the copy a bare `hyp` runs
 * anyway. Neither answer is a path that is not there, which is the only outcome
 * this predicate exists to prevent.
 *
 * @param {string} binPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function isEphemeralBinPath(binPath, env = process.env) {
  return isEphemeralTreePath(binPath, env, false)
}

/**
 * The same verdict for a path written down earlier rather than one this
 * process is running from, with one arm the live test cannot have: a recorded
 * path whose outermost `node_modules` is gone is ephemeral. The manifest that
 * proves the tree was a project's is deleted with the project, so without it a
 * deleted checkout reads durable again on exactly the machine whose recorded
 * command is certainly dead (issue #1624).
 *
 * The vanished tree decides, never the vanished bin. A recorded path carrying
 * no `node_modules` at all is left as it was however little of it is still on
 * disk: a CLI moves for ordinary reasons, and "gone" cannot tell those apart
 * from a deletion. Those reasons also leave the old install where it is (a node
 * version switch and a prefix change only stop resolving one), so the global
 * roots they move between keep their `node_modules` and go on reading durable.
 * A manifest that cannot be read still answers durable here too, so this arm
 * turns only on one confirmed absent, never merely unreadable.
 *
 * @ref LLP 0434#rule [implements]: a recorded CLI path whose dependency tree is gone is drift
 * @param {string} binPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function isEphemeralRecordedBinPath(binPath, env = process.env) {
  return isEphemeralTreePath(binPath, env, true)
}

/**
 * @param {string} binPath
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} vanishedTreeIsEphemeral whether a `node_modules` no longer
 *   on disk answers "ephemeral" rather than falling back to "durable"
 * @returns {boolean}
 */
function isEphemeralTreePath(binPath, env, vanishedTreeIsEphemeral) {
  if (isNpxBinPath(binPath, env)) return true
  let dir = path.resolve(binPath)
  /** @type {string | undefined} */
  let tree
  for (;;) {
    const parent = path.dirname(dir)
    if (parent === dir) break
    // Whole segment, the same rigour as the `_npx` test above: a directory
    // named `node_modules_old` is a directory, not a dependency tree. Climbing
    // upwards, the last match found is the outermost one.
    if (path.basename(dir) === 'node_modules') tree = dir
    dir = parent
  }
  if (tree === undefined) return false
  try {
    return statSync(path.join(path.dirname(tree), 'package.json')).isFile()
  } catch (err) {
    // Absent, not unreadable. `existsSync` collapses every error to `false`,
    // so without this an intact tree whose root is merely unreadable (a
    // checkout under macOS TCC, a stalled network mount) would read ephemeral.
    // LLP 0434#rule licenses this arm only for a confirmed-gone tree; an
    // unreadable tree is not known-gone, since a denied-search directory
    // returns EACCES for any child stat, never ENOENT. The residual cost LLP
    // 0434#cost leaves open: a tree truly deleted under an unreadable ancestor
    // still reads durable here.
    if (!vanishedTreeIsEphemeral) return false
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') return false
    return !existsSync(tree)
  }
}

/**
 * The human half of an ephemeral-bin warning: which tree the recorded CLI is
 * in and what removes it, with `effect` naming what the caller's own feature
 * loses when it goes. One function because both callers
 * (`@hypaware/claude`'s managed hook, `@hypaware/claude-desktop`'s credential
 * wrapper) are wording one verdict, {@link isEphemeralBinPath}'s.
 *
 * The `_npx` arm names its tree, because that path shape means npm's cache and
 * nothing else. The other arm cannot: pnpm and yarn write a manifest beside
 * their GLOBAL root (`global/<n>`, `config/yarn/global`), so such a root reads
 * ephemeral here, and it carries the same manifest, lockfile and
 * `node_modules` a project does, with nothing on the tree to separate them
 * (issue #1625). Naming a project there sends those users looking for a
 * checkout they do not have and an `npm ci` that will never run, so the
 * removal is stated as a condition, the commonest cause is offered as the
 * example it is, and which tree it is stays with the path every caller prints
 * beside this.
 *
 * @param {string} binPath the recorded CLI path, as the caller will print it
 * @param {string} effect what stops working once that tree is gone, as a clause
 *   carrying its own verb: it is spliced in front of "without warning once ...",
 *   so "capture of cwd and git branch stops", not "cwd and git branch capture"
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function describeEphemeralBinPath(binPath, effect, env = process.env) {
  if (isNpxBinPath(binPath, env)) {
    return `inside npm's npx cache; ${effect} without warning once npm prunes it`
  }
  return `inside a node_modules tree; ${effect} without warning once that tree is removed, `
    + "as an npm ci or a branch switch removes a project's node_modules"
}

/**
 * The other half of that verdict, for the case where the `$PATH` walk did find
 * something: the path recorded is not the copy that ran the command.
 *
 * Recording the entrypoint instead is the defect the walk exists to fix, so the
 * swap is right and stays. What it is not is free: {@link findInstalledHypawareBin}
 * compares no versions, so a team that pinned `hypaware` as a project
 * dependency silently gets whatever older global copy is installed, flagged
 * durable, and a subcommand that copy predates then fails at exit 0 - the same
 * silence, one step along. Hence a notice naming both copies and the override
 * that settles it, which is the only thing the operator can do about it.
 *
 * One function because both callers (`@hypaware/claude`'s managed hook,
 * `@hypaware/claude-desktop`'s credential wrapper) are wording one verdict,
 * for the same reason {@link describeEphemeralBinPath} words the other one.
 *
 * @param {string} binPath the durable copy that was recorded
 * @param {string} entryPath the entrypoint that ran the command
 * @param {string} subject what did the recording, as a noun phrase: it is
 *   spliced in front of "records ...", so "the managed hook", not "hook"
 * @returns {string}
 */
export function describeRepointedBinPath(binPath, entryPath, subject) {
  return `${subject} records ${binPath}, not the ${entryPath} that ran this command, `
    + 'because that copy sits in a tree that gets removed; the two can be different versions. '
    + 'Set HYPAWARE_BIN to pin the copy you mean'
}

/**
 * Whether two spellings name one file, for a caller deciding whether the walk
 * actually moved.
 *
 * The two sides arrive spelled differently on purpose: the walk answers with
 * `$PATH`'s own spelling, which for a global install is usually a symlink into
 * the package tree, while the entrypoint reaches these callers resolved. A
 * plain string compare therefore reads one install as two copies, and the
 * install it reads that way is exactly the one that gets here: a pnpm or yarn
 * global root carries the manifest that makes {@link isEphemeralBinPath} send
 * it down the walk in the first place (issue #1625). Reported as a swap, that
 * operator is told their one CLI may be two versions of itself.
 *
 * For the verdict only. Which spelling gets recorded stays the caller's
 * decision, and stays the durable name rather than the versioned directory it
 * currently points at.
 *
 * A spelling that will not resolve (gone, or the stat refused) falls back to
 * itself, which is the conservative answer here: two names the filesystem
 * cannot confirm are one file stay reported as the swap they look like.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function isSameBinFile(a, b) {
  const real = (/** @type {string} */ p) => {
    try {
      return realpathSync(p)
    } catch {
      return path.resolve(p)
    }
  }
  return real(a) === real(b)
}

/**
 * The absolute path of an already-installed HypAware CLI, or `undefined`.
 *
 * The read-only counterpart to `ensureDurableBin`, for a caller that must
 * record a CLI path on disk but cannot spend an `npm install -g` to get one: it
 * finds only what is already there, so it stays synchronous and total.
 *
 * `$PATH` is the search, not the answer - what comes back is absolute, so a
 * consumer that cannot depend on `PATH` at run time spends the lookup once,
 * here. What it will not answer with is any `node_modules` tree, npx's own
 * shim directory among them: those sit in front of `$PATH` for exactly as long
 * as one command runs and the next `npm ci` deletes them, so recording one
 * only trades npm's prune schedule for npm's install schedule.
 *
 * `accept` is how a caller narrows "executable" to whatever it actually needs,
 * without forking the walk. It runs last, after the file and `X_OK` checks, and
 * a `false` keeps walking rather than ending the search: a rejected candidate
 * is this directory's answer, never `$PATH`'s. That distinction is the whole
 * point of the parameter. `@hypaware/claude-desktop` needs a path `node` can
 * parse, because it writes `exec <node> <bin>`, and pnpm, volta and asdf all
 * put a shell script or a compiled shim at this name; those managers also put
 * their directory at the FRONT of `$PATH`, so filtering the single answer
 * instead would hide an ordinary `npm install -g` sitting one entry behind it
 * and send the operator off to run an install they have already run.
 *
 * It answers "where is an installed `hypaware`", not "where is *this*
 * `hypaware`": the first accepted executable of that name wins and no version
 * is compared. Telling the difference means resolving the candidate's own `package.json` across every
 * install layout (npm, pnpm, yarn, and volta/nvm/asdf shims) or spawning it
 * for `--version`, and each buys the check by giving up either correctness on
 * a layout nobody enumerated or the synchronous, total contract above. So skew
 * is accepted here rather than detected, and not every skew is loud: a CLI too
 * old for the subcommand answers `unknown command` in front of whoever ran it,
 * but one old enough only to predate a later contract on a subcommand it still
 * has can go on exiting 0. What the walk buys against that is a path that will
 * still be there, which is the one thing the `_npx` path it displaces cannot
 * promise. The `node_modules` rule carries most of the weight: a project-local
 * `hypaware` is both the likeliest wrong version to find and the likeliest to
 * be deleted, and it is refused on the second ground without needing the first.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @param {(candidate: string) => boolean} [accept] extra test a candidate must
 *   pass; a rejection resumes the walk at the next `$PATH` entry
 * @param {'hypaware' | 'hyp'} [command] which published alias to resolve
 * @returns {string | undefined}
 */
export function findInstalledHypawareBin(env = process.env, platform = process.platform, accept, command = 'hypaware') {
  const exts = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    // A relative entry (or the empty string, which `$PATH` uses to mean the
    // cwd) would resolve against whatever directory the caller happened to run
    // in, which is the same kind of path that does not survive being written
    // down. Only an absolute entry can answer the question being asked.
    if (!path.isAbsolute(dir)) continue
    // Every `node_modules/.bin` is temporary, and `npx` and `npm run` both put
    // one at the FRONT of `$PATH`. The npx cache is one instance of that and
    // has its own test because its layout is recognizable on its own; a plain
    // project-local install is the same hazard without the tell, and the next
    // `npm ci` removes it just as npm's prune removes the cache. Recording
    // either writes down a path that outlives nothing.
    //
    // Blunter than `isEphemeralBinPath`, on purpose: nothing durable is ever
    // reached *through* a `node_modules` directory on `$PATH`, while a global
    // install's own script lives under one by construction.
    if (isNpxBinPath(dir, env) || dir.split(path.sep).includes('node_modules')) continue
    for (const ext of exts) {
      const candidate = path.resolve(dir, command + ext)
      try {
        // `X_OK` alone is true for a directory, because directories are
        // searchable. A caller that records the answer would pin itself to
        // something that can never execute, with nothing to say so.
        if (!statSync(candidate).isFile()) continue
        accessSync(candidate, fsConstants.X_OK)
        if (accept !== undefined && !accept(candidate)) continue
        return candidate
      } catch {
        // not here, not a file, or not executable: keep walking
      }
    }
  }
  return undefined
}

/**
 * Where the running copy came from, for the onboarding log. Takes the
 * resolved real path, so a global `hyp` symlink reads as the global package
 * tree it points into rather than as a bare `bin` directory.
 *
 * @param {string} realBinPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {'npx' | 'local_node_modules' | 'global' | 'source_checkout'}
 */
export function classifyInvocation(realBinPath, env = process.env) {
  if (isNpxBinPath(realBinPath, env)) return 'npx'
  if (isEphemeralBinPath(realBinPath, env)) return 'local_node_modules'
  if (path.resolve(realBinPath).split(path.sep).includes('node_modules')) return 'global'
  return 'source_checkout'
}

/** Path segments (lowercased) that mark a Node version manager's tree. */
const VERSION_MANAGER_SEGMENTS = new Map([
  ['.nvm', 'nvm'], ['nvm', 'nvm'],
  ['.fnm', 'fnm'], ['fnm', 'fnm'], ['fnm_multishells', 'fnm'],
  ['.volta', 'volta'], ['volta', 'volta'],
  ['.asdf', 'asdf'], ['asdf', 'asdf'],
])

/**
 * Which Node version manager, if any, owns a path (a node binary or an npm
 * prefix). A prefix under one moves whenever the active Node version does,
 * which is a common reason a global `hyp` stops resolving.
 *
 * @param {string | undefined} p
 * @returns {string | undefined} `nvm`, `fnm`, `volta`, `asdf`, or `none`
 */
export function classifyVersionManager(p) {
  if (!p) return undefined
  for (const segment of p.split(/[\\/]/)) {
    const manager = VERSION_MANAGER_SEGMENTS.get(segment.toLowerCase())
    if (manager) return manager
  }
  return 'none'
}

/**
 * The `error_kind` for a failed `npm install -g`, from its output.
 *
 * @param {string} output npm's stderr (or stdout when stderr is empty)
 * @returns {string}
 */
export function classifyNpmInstallError(output) {
  if (/\bspawn npm(\.cmd)? ENOENT\b/.test(output)) return 'npm_not_found'
  if (/\bENOSPC\b|no space left/i.test(output)) return 'npm_disk_full'
  if (/\b(EACCES|EPERM)\b|permission denied|operation not permitted/i.test(output)) return 'npm_permission'
  if (/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|E4\d\d|E5\d\d|ERR_SOCKET_TIMEOUT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_HAS_EXPIRED)\b|socket hang up|network|registry/i.test(output)) {
    return 'npm_network'
  }
  return 'npm_install_failed'
}

/**
 * A bounded, credential-scrubbed head of npm's output for the log. npm's
 * error lines lead with the code and syscall, so the head is the useful end.
 * Scrubbed before it is cut, so a credential the cut would split is still
 * whole when it is matched.
 *
 * @param {string} output
 * @param {number} [max]
 * @returns {string}
 */
export function npmOutputExcerpt(output, max = 500) {
  return redactSecretText(output.trim())
    // A URL password runs to the last @ before the host, so one holding @ is masked whole.
    .replace(/(\/\/[^\s/:@]*:)[^\s/]*@/g, '$1***@')
    .replace(/(_(?:auth|authToken|password)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(/((?:Bearer|Basic)\s+)\S+/gi, '$1***')
    .replace(/([?&](?:token|auth|key|npm_token)=)[^\s&#/]+/gi, '$1***')
    .replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, 'npm_***')
    .slice(0, max)
}

/**
 * The npm version from `npm_config_user_agent` (`npm/10.8.2 node/v22...`),
 * which npm sets for every process it runs, so no spawn is needed.
 *
 * @param {string | undefined} userAgent
 * @returns {string | undefined}
 */
export function npmVersionFromUserAgent(userAgent) {
  return userAgent?.match(/\bnpm\/(\S+)/)?.[1]
}

/**
 * Log attributes for an npm global prefix: the path, whether npm can write
 * where `install -g` puts packages, and the version manager owning it.
 *
 * @param {string | undefined} prefix
 * @param {NodeJS.Platform} platform
 * @returns {Record<string, unknown>}
 */
function describeNpmPrefix(prefix, platform) {
  if (!prefix) return {}
  return {
    npm_global_prefix: prefix,
    npm_prefix_writable: isPrefixWritable(prefix, platform),
    npm_prefix_version_manager: classifyVersionManager(prefix),
  }
}

/**
 * Whether npm can write the global package root, falling back to the prefix
 * itself when that root does not exist yet. `undefined` when neither exists.
 *
 * @param {string} prefix
 * @param {NodeJS.Platform} platform
 * @returns {boolean | undefined}
 */
function isPrefixWritable(prefix, platform) {
  const root = platform === 'win32' ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules')
  for (const dir of [root, prefix]) {
    try {
      accessSync(dir, fsConstants.W_OK)
      return true
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') return false
    }
  }
  return undefined
}

/**
 * The last step boundary: the bin the daemon will be pointed at, what a bare
 * `hyp` resolves to on the shell PATH, and whether they are the same file.
 *
 * @param {ReturnType<typeof getLogger>} log
 * @param {string} daemonBin
 * @param {'already_durable' | 'installed' | 'kept_ephemeral'} outcome
 * @param {NodeJS.ProcessEnv} env
 * @param {Record<string, unknown>} [extra]
 */
function logResolvedBin(log, daemonBin, outcome, env, extra) {
  const hypOnPath = findInstalledHypawareBin(env, process.platform, undefined, 'hyp')
  log.info('global_install.resolved', {
    outcome,
    daemon_bin_path: daemonBin,
    hyp_on_path: hypOnPath !== undefined,
    hyp_path: hypOnPath,
    hyp_matches_daemon_bin: hypOnPath !== undefined && isSameBinFile(hypOnPath, daemonBin),
    ...extra,
  })
}

/**
 * @param {string} p
 * @returns {string}
 */
function realpathOr(p) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * @param {string} prefix
 * @param {NodeJS.Platform} platform
 */
export function globalHypawareBin(prefix, platform = process.platform) {
  if (platform === 'win32') return path.join(prefix, 'hypaware.cmd')
  return path.join(prefix, 'bin', 'hypaware')
}

/**
 * @returns {Promise<{ name: string, version: string }>}
 */
async function readPackageIdentity() {
  const raw = await fs.readFile(PACKAGE_JSON, 'utf8')
  const parsed = JSON.parse(raw)
  const name = typeof parsed.name === 'string' ? parsed.name : ''
  const version = typeof parsed.version === 'string' ? parsed.version : ''
  if (!name || !version) {
    throw new Error(`package identity missing in ${PACKAGE_JSON}`)
  }
  return { name, version }
}

const NPM_GLOBAL_PREFIX_COMMAND = 'node -p process.env.npm_config_global_prefix'

/**
 * The npm arguments that print the prefix `npm install -g` installs under
 * (issue #3097). npm hands a child of `npm exec` its resolved global
 * prefix in `npm_config_global_prefix`, and the child prints it as it is.
 * The two shorter routes both fail on a prefix path with a UUID-like
 * segment: `npm config get prefix` refuses it ("The prefix option is
 * protected"), and from npm 11.6.0 `npm prefix -g` and `npm root -g`
 * print that segment as `***` and exit 0. Run it with the package root as
 * the working directory: a project `.npmrc` with `prefix=` in the working
 * directory changes the value `npm exec` reports, while `npm install -g`
 * ignores it.
 *
 * On Windows both command runners spawn npm through a shell and join the
 * arguments unquoted, so the command is quoted there to stay one argument.
 *
 * @param {NodeJS.Platform} platform
 * @returns {string[]}
 */
export function npmGlobalPrefixArgs(platform = process.platform) {
  return ['exec', '-c', platform === 'win32' ? `"${NPM_GLOBAL_PREFIX_COMMAND}"` : NPM_GLOBAL_PREFIX_COMMAND]
}

/**
 * The prefix from `npmGlobalPrefixArgs` output: its last non-empty line,
 * or undefined when that is empty, `undefined` (an npm that sets no
 * global prefix), not absolute, or redacted, so a later npm that starts
 * redacting here fails loudly instead of naming a wrong directory. npm's
 * redactor replaces only the UUID-like span with `***`, which can leave
 * the rest of a path segment around it (`cache-***`), so any `***` in the
 * path counts.
 *
 * @param {string} stdout
 * @returns {string | undefined}
 */
export function parseNpmGlobalPrefix(stdout) {
  const prefix = stdout.trim().split(/\r?\n/).filter(Boolean).pop()?.trim()
  if (!prefix || prefix === 'undefined' || !path.isAbsolute(prefix)) return undefined
  if (prefix.includes('***')) return undefined
  return prefix
}

/**
 * The prefix `npm install -g` installs under, read through
 * `npmGlobalPrefixArgs` (issue #3097).
 *
 * @param {CommandRunner} run
 * @param {NodeJS.ProcessEnv} env
 */
async function globalPrefix(run, env) {
  const result = await run('npm', npmGlobalPrefixArgs(), { env, cwd: PACKAGE_ROOT })
  if (result.exitCode !== 0) {
    const detail = compactCommandError(result)
    throw new GlobalInstallError(
      `npm global prefix lookup failed${detail ? `: ${detail}` : ''}`,
      { globalBinInstalled: true }
    )
  }
  const prefix = parseNpmGlobalPrefix(result.stdout)
  if (!prefix) {
    throw new GlobalInstallError(
      'npm global prefix lookup returned no usable prefix',
      { globalBinInstalled: true }
    )
  }
  return prefix
}

/** @type {CommandRunner} */
function runCommand(cmd, args, opts) {
  return new Promise((resolve) => {
    // On Windows npm is npm.cmd, and spawn without a shell refuses `.cmd`
    // targets with EINVAL (Node's CVE-2024-27980 fix). A shell means the
    // arguments are not escaped, so callers may pass only fixed, bare
    // tokens (the package name and static npm flags).
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-16384) })
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-16384) })
    child.on('error', (err) => {
      resolve({ exitCode: 1, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

/**
 * @param {CommandResult} result
 */
function compactCommandError(result) {
  return (result.stderr.trim() || result.stdout.trim()).split(/\s+/).slice(0, 40).join(' ')
}

/**
 * @param {string} child
 * @param {string} parent
 */
function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}
