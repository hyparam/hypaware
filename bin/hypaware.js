#!/usr/bin/env node
// @ts-check

import process from 'node:process'
import { withProductInvocation } from '../src/core/product_telemetry/client.js'

// performance.now() is relative to process startup, so zero includes static
// imports and bootstrap as well as dispatch and command-body work.
const invocationStarted = 0

// The leaf modules imported statically, because they are pure - no
// observability, no HYP_HOME, nothing the `__smoke_internal` branch below is
// careful to load late. Two of them the palette needs; `flushStream` is here
// because the boot-failure catch cannot import the flush it needs when a failed
// import is what it reports. Everything else here stays a lazy dynamic import.
// @ref LLP 0189#choke-point [implements]: the entry's own diagnostics get the same colouring dispatch gives commands
import { ANSI, colorizeStderr, paint } from '../src/core/cli/style.js'
import { useColor } from '../src/core/cli/stdio.js'
import { exitWhenIdle, flushStream } from '../src/core/cli/flush-streams.js'
import { handoffTarget, runHandoff } from '../src/core/runtime/entrypoint.js'
import { stateRootFromEnv } from '../src/core/runtime/paths.js'
import { serviceRepairCheckDue } from '../src/core/daemon/service_repair_gate.js'

// Below this Node the CLI half works: most commands run, then one fails on a
// missing builtin with an error that never names the runtime. Refuse here,
// before any command, hook, or hand-off, and say which Node is needed. The
// floor is `engines.node` in package.json; a test holds the two together.
const NODE_FLOOR = [22, 12]
{
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < NODE_FLOOR[0] || (major === NODE_FLOOR[0] && minor < NODE_FLOOR[1])) {
    process.stderr.write(
      `hyp: HypAware requires Node.js ${NODE_FLOOR.join('.')} or newer, but this is Node.js ${process.versions.node}. ` +
      'Upgrade Node.js, then run the command again.\n'
    )
    process.exit(1)
  }
}

const argv = process.argv.slice(2)

// @ref LLP 0399#coexistence: Cursor inherits these Claude hook commands even
// when Claude is inactive. Skip before config/dispatch can reject the command.
// @ref LLP 0588#coexistence: so does Grok Build.
if ((process.env.CURSOR_VERSION || process.env.GROK_HOOK_EVENT) && argv[0] === 'claude-hook' &&
    (argv[1] === 'session-context' || argv[1] === 'classify-cwd') &&
    !argv.includes('--help') && !argv.includes('-h')) process.exit(0)

// When another copy owns this machine, run the command there and nothing
// here: no updater, no dispatch, no product-telemetry record (the owner
// counts the invocation it runs).
// @ref LLP 0621#front-door [implements]: the hand-off precedes every lane that writes the service, the hooks, or the package
{
  const target = handoffTarget(argv, process.env)
  if (target) process.exit(runHandoff(target, argv, process.env))
}

// A service file that names a versioned Homebrew node stops starting at the
// next `brew upgrade node` (issue #3079). Any process may notice and start
// the repair, the Claude hooks included, so nobody has to; after the
// hand-off, so only the copy that owns the machine does. One stat when no
// check is due; the module that reads the file loads at most once an hour.
// @ref LLP 0636#check [implements]: every hyp process, at most once an hour, the repair detached
try {
  if (serviceRepairCheckDue({ argv, platform: process.platform, stateRoot: stateRootFromEnv(process.env), homeDir: process.env.HOME, nowMs: Date.now() })) {
    const { startPinnedNodeRepair } = await import('../src/core/daemon/service_repair.js')
    startPinnedNodeRepair({ platform: process.platform, homeDir: process.env.HOME, env: process.env })
  }
} catch {
  /* a check must never fail the command it rides */
}

const stderr = colorizeStderr(process.stderr, process.env)
const color = useColor(process.stderr, process.env)

// `__smoke_internal <flow>` is the in-process entry the registered
// `smoke` command re-execs us with. It bypasses the dispatcher because
// each smoke owns its own observability lifecycle (DEV_RUN_ID,
// HYP_HOME, and exporters set up by the harness against a fresh
// tmpdir). Routing it through the dispatcher would lock the tracer to
// the parent process's HYP_HOME before the harness can change it.
//
// Users never type `__smoke_internal` directly. They run
// `hyp smoke <flow>`, which goes through the dispatcher and spawns us
// here with a clean process state.
if (argv[0] === '__smoke_internal') {
  const flow = argv[1]
  if (!flow) {
    stderr.write('usage: hyp smoke <flow-name>\n')
    process.exit(2)
  }
  try {
    const { runFlow } = await import('../hypaware-core/smoke/lib/harness.js')
    const harness = await runFlow(flow)
    process.stdout.write(`smoke ${flow}: ok (dev_run_id=${harness.devRunId})\n`)
    process.exit(0)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // `FAIL` is the verdict the eye looks for in a scrollback of smoke runs,
    // and it is not a prefix any severity rule recognizes, so paint it here.
    stderr.write(
      `smoke ${flow}: ${paint('FAIL', ANSI.red, color)}\n${message}\n`
    )
    const detail = err && /** @type {{ detail?: string }} */ (err).detail
    if (typeof detail === 'string') stderr.write(`  ${detail}\n`)
    process.exit(1)
  }
}

/**
 * The value of `--config <path>` / `--config=<path>` in argv, matching
 * how `resolveConfigPath` reads the flag the daemon was launched with.
 *
 * @param {string[]} args
 * @returns {string | undefined}
 */
function readConfigFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token.startsWith('--config=')) return token.slice('--config='.length)
    if (token !== '--config') continue
    const next = args[i + 1]
    if (next !== undefined && !next.startsWith('--')) return next
  }
  return undefined
}

// The self-update check runs before dispatch (and so before any kernel
// import) for `daemon run` only: a release broken anywhere past this
// point still reaches the check on every service-manager relaunch, so a
// stuck machine jumps forward when a fixed version is published. When
// an update lands, exit through the restart code so the service manager
// relaunches onto the new code instead of booting the old.
// @ref LLP 0309#unstick-from-the-front [implements]: pre-boot lane; only the import-light updater loads before it runs
if (argv[0] === 'daemon' && argv[1] === 'run') {
  // The win32 scheduled task marks its daemon with `--supervised`, and this
  // lane runs before the dispatch that reads the flag. Without the bridge
  // here the pass sees no supervisor on Windows, installs nothing, and
  // records a refusal a task-launched daemon never made.
  // @ref LLP 0584#supervision [implements]: the task's marker reaches the pre-boot lane, not only the booted daemon
  if (argv.includes('--supervised')) process.env.HYP_SUPERVISED = '1'
  try {
    const { runSelfUpdatePass, SELF_UPDATE_RESTART_EXIT_CODE } = await import(
      '../src/core/update/self_update.js'
    )
    const result = await runSelfUpdatePass({
      // The installed service unit always renders `--config <path>` (both
      // the launchd and the systemd writer do), and that file is where an
      // operator writes `auto_update: false`. Hand it to the lane so the
      // off switch binds on a non-default config too; the parse is inline
      // because the codec lives past the import boundary this lane keeps.
      configPath: readConfigFlag(argv),
      // Routine skips (a dev checkout, auto_update off) stay silent
      // here; only events an operator would act on reach stderr.
      log: (event, fields) => {
        if (event === 'self_update.skipped') return
        try {
          stderr.write(`${event} ${JSON.stringify(fields ?? {})}\n`)
        } catch {
          /* stderr gone */
        }
      }
    })
    if (result.action === 'updated') process.exit(SELF_UPDATE_RESTART_EXIT_CODE)
  } catch {
    /* the updater must never block a boot */
  }
}

/**
 * The failure text for an error caught outside dispatch: the stack the runtime
 * built, then every `cause` behind it. The catch below is the only report on
 * stderr such a failure gets, because the invocation-counting wrapper has to
 * see the boot fail rather than let the rejection escape to Node. The wrapper
 * still records the failure in the product-telemetry outbox.
 *
 * Most of what reaches it is a bootstrap import failure, where the frames are
 * the only thing naming the module that would not load. Observability setup and
 * shutdown reach it too, and there the actionable text is still the first line.
 *
 * The depth cap keeps a self-referential `cause` from spinning, and the
 * fallback keeps a thrown `undefined` or `null` from printing nothing at all.
 *
 * @param {unknown} error
 * @returns {string}
 */
function describeBootFailure(error) {
  const parts = []
  let current = error
  for (
    let depth = 0;
    depth < 8 && current !== undefined && current !== null;
    depth += 1
  ) {
    const text =
      current instanceof Error
        ? current.stack || `${current.name}: ${current.message}`
        : String(current)
    parts.push(depth === 0 ? text : `caused by: ${text}`)
    current = current instanceof Error ? current.cause : undefined
  }
  return parts.join('\n') || String(error)
}

/**
 * Best effort: leave a `cli.command_failed` line for a boot that failed outside
 * dispatch. A failed import of the observability modules themselves cannot be
 * logged, and the stderr report above stays the one that always lands.
 *
 * @param {unknown} error
 */
async function logBootFailure(error) {
  try {
    const { createCommandLog, isClientHookCommand } = await import('../src/core/cli/command_log.js')
    if (isClientHookCommand(argv)) return
    const { installObservability } = await import('../src/core/observability/index.js')
    const obs = installObservability()
    createCommandLog(argv, invocationStarted).failed(error)
    await obs.shutdown()
  } catch {
    /* the stderr report is the one that must land */
  }
}

const result = await withProductInvocation(
  argv,
  process.env,
  async () => {
    try {
      const { dispatch } = await import('../src/core/cli/dispatch.js')
      const { installObservability } = await import(
        '../src/core/observability/index.js'
      )
      const { cliLogWanted } = await import('../src/core/observability/cli_log.js')
      const { installStreamErrorHandlers } = await import(
        '../src/core/cli/stream_errors.js'
      )

      // Before anything writes: an asynchronous stdout/stderr failure (EPIPE when
      // a reader like `head` walks away mid-write) is delivered as an 'error'
      // event, which bypasses the try/catch below and every one inside the
      // commands. Unlistened, it crashes a run that had already succeeded.
      installStreamErrorHandlers(
        [process.stdout, process.stderr],
        (message) => {
          try {
            stderr.write(message)
          } catch {
            /* the stream is what failed */
          }
        }
      )

      const obs = installObservability(cliLogWanted(argv) ? { cliLogCommand: argv[0] ?? '' } : {})
      let exitCode = 1
      try {
        exitCode = await dispatch(argv)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        stderr.write(`hyp: ${message}\n`)
        exitCode = 1
      } finally {
        await obs.shutdown()
      }

      // Flush stdout/stderr before exiting: `process.exit()` is synchronous and
      // would drop output still buffered in a pipe (the >64KiB truncation).
      await Promise.all([
        flushStream(process.stdout),
        flushStream(process.stderr)
      ])
      return exitCode
    } catch (error) {
      try {
        stderr.write(`hyp: ${describeBootFailure(error)}\n`)
        // The same flush the success path takes: `process.exit` below would
        // drop whatever of this report is still buffered in a pipe.
        await flushStream(process.stderr)
      } catch {}
      await logBootFailure(error)
      return 1
    }
  },
  { startedAt: invocationStarted, outer: true }
)
// On Windows `process.exit()` here can abort a run that already succeeded
// (see `exitWhenIdle`), so that platform leaves through an empty event loop.
if (process.platform === 'win32') exitWhenIdle(result)
else process.exit(result)
