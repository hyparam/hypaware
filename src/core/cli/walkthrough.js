// @ts-check

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'

import { Attr, getLogger, withSpan } from '../observability/index.js'
import { loadConfigFile } from '../config/schema.js'
import { resolveCentralLayerPath } from '../config/apply.js'
import { isEntryRecording } from '../config/client_recording.js'
import { DEFAULT_GATEWAY_ENDPOINT, configuredGatewayEndpoint } from '../config/gateway_endpoint.js'
import { DurableBinRequiredError, GlobalInstallError } from './global_install.js'
import { probeClientAttachFromDescriptor } from '../daemon/status.js'
import { daemonIncompleteNote, platformIsSupported } from '../daemon/platform.js'
import { ServiceOpError } from '../daemon/service_ops.js'
import { defaultStateRoot, waitForLocalCa } from '../tls/ca.js'
import { readObservabilityEnv } from '../observability/env.js'
import { hypHomeFromEnv } from '../runtime/paths.js'
import { V1_EXCLUDED_FROM_DEFAULT, discoverBundledPlugins } from '../runtime/bundled.js'
import { CLAUDE_SKILL_RELOAD_HINT, copiedClaudeSkills, materializeClientAssets } from '../runtime/client_assets.js'
import { loaderActivationKind } from '../runtime/loader.js'
import { clientAssetStateRoot } from '../runtime/client_asset_ledger.js'
import { buildPluginCatalog } from '../plugin_catalog.js'
import { detectPickerSources } from './detect.js'
import { queuedLineAsker } from './line_asker.js'
import { importProgressStatus, withSpinner } from './spinner.js'
import { joinNames } from './wizard/express.js'
import { groupThousands } from '../util/format_number.js'
import { multiselect, select } from './tui/index.js'
import { PromptBackRequestedError, PromptCancelledError, isPromptCancelledError } from './tui/runtime.js'
import { shouldUseTui } from './tui-router.js'

/**
 * Exit code returned when the user cancels the picker walkthrough
 * (escape / ctrl+c at any TUI prompt). 130 matches the POSIX
 * convention for SIGINT and keeps the dispatcher from reporting the
 * cancel as an unhandled exception.
 */
export const WALKTHROUGH_CANCEL_EXIT_CODE = 130

/**
 * @import { AiGatewayCapability, CapabilityRegistry, ClientPreflight, ClientRegistration, ClientRegistry, CommandActivationOutcome, HypAwareV2Config, PluginConfigInstance, PluginName, SinkConfigInstance } from '../../../hypaware-plugin-kernel-types.js'
 * @import { ClientDescriptor, PickerDescriptor } from '../../../src/core/types.js'
 * @import { DaemonInstallOptions, DaemonInstallPlan } from '../../../src/core/daemon/types.js'
 * @import { restartServiceDaemon as restartServiceDaemonFn, serviceDaemonStatus as serviceDaemonStatusFn } from '../../../src/core/daemon/install.js'
 * @import { ClientAssetInstall, ClientAssetRemoval } from '../../../src/core/runtime/types.js'
 */

/**
 * @import {
 *   AsyncBackfillConsentPrompt,
 *   AsyncConfirmSelectPrompt,
 *   AsyncPickPrompt,
 *   PickerBackfillRunner,
 *   PickerSource,
 *   PickerExport,
 *   PickerFinaleActions,
 *   FinaleSummary,
 *   WalkthroughOptions,
 * } from '../../../src/core/cli/types.js'
 */

// Onboarding never asks for a retention window; these are the pathway
// defaults the wizard applies instead. A team (or managed) install keeps
// the 90-day window because the org server holds the durable copy; a
// local-only install keeps 120 days because the local cache is the only
// copy of history. `hyp init --retention-days <n>` remains the override.
// @ref LLP 0137#pathway-defaults [implements]: no retention question; 90-day team / 120-day local defaults
export const DEFAULT_RETENTION_DAYS = 90
export const LOCAL_INSTALL_RETENTION_DAYS = 120

/**
 * Resolve the HYP_HOME root the same way the kernel does (matches
 * `readObservabilityEnv`). Defaults to `$HOME/.hyp` when not set.
 *
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveHypHome(env) {
  // @ref LLP 0300#home-resolution [implements]: env.HOME wins, os.homedir() is the fallback; '' is never a home (it would make this cwd-relative)
  return hypHomeFromEnv(env, env.HOME)
}

/**
 * How many extra times a prompt may re-ask after an answer that names no
 * row. One: enough to catch a typo, small enough that a pipe of garbage
 * costs a fixed two lines of output and then moves on. Every confirm-select
 * gate re-asks (LLP 0299: only a bare enter may take a default that acts);
 * among the multi-select pick menus, only a question that opted in with
 * `enterKeepsChecked` does, and the rest never re-ask at all.
 *
 * @ref LLP 0190#sync-gate [implements]: the malformed-answer re-ask is capped
 */
const MAX_MALFORMED_REASKS = 1

// `queuedLineAsker` used to live here, module-private. It is now shared
// from `./line_asker.js`: the same EOF defect it was written for exists at
// every readline prompt in the tree (the wizard's fork menu, the y/N
// confirms, a plugin's OAuth paste fallback), and one asker they all read
// through is what keeps the answer in one place.

/**
 * Build the default interactive prompt. Uses Node's `readline` against
 * the provided stdin/stdout. Accepts comma-separated indices (1-based)
 * or "all" for every option; a question with `enterKeepsChecked` also
 * shows each row's checked state, keeps it on a bare enter, takes
 * "none" as the word for a deliberate empty selection, and re-asks once
 * on an answer that names no row before keeping the checked state. A
 * question without the opt-in keeps its historical line and answers,
 * and a closed stdin cancels it rather than answering it.
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout'>} opts
 * @returns {AsyncPickPrompt}
 */
function legacyNumberedPromptFactory(opts) {
  const input = /** @type {NodeJS.ReadableStream} */ (opts.stdin ?? process.stdin)
  const output = /** @type {NodeJS.WritableStream} */ (opts.stdout)
  return async function ask(question) {
    const rl = readline.createInterface({ input, output, terminal: false })
    const askLine = queuedLineAsker(rl, input, output)
    try {
      // The plain-text form of the TUI's dim breadcrumb line: same text,
      // same position (above the title), no styling.
      // @ref LLP 0135#progress [implements]: the non-TUI fallback prints the position too
      if (question.progress) output.write(`\n${question.progress}`)
      output.write(`\n${question.title}\n`)
      question.options.forEach((opt, idx) => {
        // Locked (disabled) rows are shown for context but never selectable
        // by number - they are already in the central layer and are filtered
        // out of the returned picks downstream regardless.
        const box = question.enterKeepsChecked ? (opt.checked ? '[x] ' : '[ ] ') : ''
        output.write(`  ${idx + 1}) ${box}${opt.label}${opt.disabled ? ' (locked)' : ''}\n`)
        if (opt.summary && opt.summary !== opt.label) {
          output.write(`     ${opt.summary}\n`)
        }
      })
      // The opted-in question advertises "none": there, an empty
      // selection is a real answer (enter keeps the checked rows
      // instead), so the word for "yes, nothing" belongs on screen and
      // not only in a re-ask the user may never trigger. Every other
      // question keeps its historical line, byte for byte.
      // @ref LLP 0190#sync-gate [implements]: the opted-in prompt names the explicit empty selection
      const promptLine = question.enterKeepsChecked
        ? question.allowBack
          ? 'select (e.g. 1,3, "all", "none", enter keeps [x], or b to go back): '
          : 'select (e.g. 1,3, "all", "none", or enter to keep [x]): '
        : question.allowBack
          ? 'select (e.g. 1,3, "all", or b to go back): '
          : 'select (e.g. 1,3 or "all"): '
      // The default a question falls back to when there is no answer to
      // read: the rendered checked set where enter keeps it, else the
      // historical empty selection.
      const defaulted = () =>
        question.enterKeepsChecked ? question.options.filter((o) => o.checked).map((o) => o.value) : []
      // Only a question that opted in re-asks, and then only once. Every
      // other caller (the pick menus) asks exactly
      // as many times as it did before: once.
      const attempts = 1 + (question.enterKeepsChecked ? MAX_MALFORMED_REASKS : 0)
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const answer = await askLine(promptLine)
        // Closed or exhausted stdin. The question can no longer be
        // answered either way, so it never waits on it - but "no answer"
        // is not the same as "answered nothing". Where enter keeps the
        // checked rows, keeping them is the stated default and a dropped
        // stdin lands on it. Everywhere else the historical default is
        // the EMPTY selection, and returning it would read a dropped
        // terminal as "the user picked nothing" and carry the wizard on
        // into the daemon install with no sources. That is a cancel, the
        // same one the TUI raises on ctrl+c, handled by the same callers.
        // @ref LLP 0190#sync-gate [implements]: EOF takes the stated default only where enter has one; elsewhere it cancels
        if (answer === null) {
          if (question.enterKeepsChecked) return defaulted()
          throw new PromptCancelledError()
        }
        const trimmed = answer.trim().toLowerCase()
        // The readline form of the TUI's escape (LLP 0191): same signal,
        // same caller handling, so both paths step back identically.
        if (question.allowBack && trimmed === 'b') throw new PromptBackRequestedError()
        // A bare enter keeps the rendered checked set when the question
        // opted in, mirroring the TUI multiselect's enter (checked rows,
        // disabled included; callers filter locked rows regardless).
        // Everywhere else it stays "select none", which scripted non-TTY
        // runs of the picker rely on.
        // @ref LLP 0190#sync-gate [implements]: the numbered fallback's enter keeps the checked defaults too
        if (!trimmed) return defaulted()
        if (trimmed === 'all') return question.options.map((o) => o.value)
        // The explicit empty selection. Every question already read it as
        // one (it names no row), naming it just gives the re-ask below a
        // word that means "yes, nothing".
        if (trimmed === 'none') return []
        const indices = trimmed
          .split(',')
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= question.options.length)
        // A partially valid answer still wins outright.
        if (indices.length > 0) return indices.map((n) => question.options[n - 1].value)
        // An answer that names no row ("y", "0", "9" out of range) reads
        // as "select nothing", which in the sync menu silently opts every
        // candidate out. Say so and give the typo one correction; on the
        // last attempt say what is being kept instead, because a spent
        // budget that printed nothing would be the silence this whole
        // path exists to remove.
        // @ref LLP 0190#sync-gate [implements]: a malformed answer re-asks once, and the last one reports the fallback
        if (attempt < attempts) {
          output.write(`nothing matched '${answer.trim()}' - enter numbers like 1,3, "all", or "none"\n`)
        } else if (question.enterKeepsChecked) {
          const kept = defaulted()
          output.write(
            kept.length > 0
              ? `nothing matched '${answer.trim()}' - keeping the checked rows: ${kept.join(', ')}\n`
              : `nothing matched '${answer.trim()}' - nothing was checked, so nothing is selected\n`
          )
        }
      }
      // The budget is spent and every answer named a row that is not
      // there, so the question falls back rather than asking again: no
      // input can hold a scripted run at this prompt. It falls back to
      // the SAME default a bare enter takes, not to the empty selection,
      // which in the sync menu would opt every candidate out - issue
      // #634 one answer later, and the one thing this loop exists to
      // prevent. Questions without the opt-in still fall back to the
      // historical empty selection, because that is their enter too.
      // @ref LLP 0190#sync-gate [implements]: the spent budget lands on the stated default, not on an empty selection
      return defaulted()
    } finally {
      rl.close()
    }
  }
}

/**
 * Render each pick category through the new TUI multiselect prompt.
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncPickPrompt}
 */
function tuiPromptFactory(opts) {
  return async function ask(question) {
    const result = await multiselect({
      title: question.title,
      ...(question.progress ? { progress: question.progress } : {}),
      ...(question.allowBack ? { allowBack: true } : {}),
      options: question.options.map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.summary && o.summary !== o.label ? { summary: o.summary } : {}),
        ...(o.checked ? { checked: true } : {}),
        ...(o.disabled ? { disabled: true } : {}),
      })),
      ...(question.bounds ? { bounds: question.bounds } : {}),
      clearOnResolve: true,
      stdin: opts.stdin ?? process.stdin,
      stdout: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (opts.stdout)),
      env: opts.env,
    })
    return /** @type {string[]} */ (result)
  }
}

/**
 * Route between the TUI and legacy prompts. Tests and CI keep getting
 * the legacy numbered list, but only real TTYs without `HYP_NO_TUI=1` see
 * the new interactive multiselect.
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncPickPrompt}
 */
export function defaultPromptFactory(opts) {
  if (shouldUseTui(opts)) return tuiPromptFactory(opts)
  return legacyNumberedPromptFactory(opts)
}

/**
 * Build the wizard's defaults-gate prompt (LLP 0190): a single-select
 * between accepting a lane's stated defaults and opening its full menu.
 * Routes to the TUI select on a real TTY, else a numbered readline
 * fallback where a bare enter takes the question's default.
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncConfirmSelectPrompt}
 */
export function defaultConfirmSelectPromptFactory(opts) {
  if (shouldUseTui(opts)) return tuiConfirmSelectPromptFactory(opts)
  return legacyConfirmSelectPromptFactory(opts)
}

/**
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncConfirmSelectPrompt}
 */
function tuiConfirmSelectPromptFactory(opts) {
  return async function ask(question) {
    const choice = await select({
      title: question.title,
      ...(question.progress ? { progress: question.progress } : {}),
      ...(question.items ? { items: question.items } : {}),
      ...(question.allowBack ? { allowBack: true } : {}),
      options: question.options.map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.summary && o.summary !== o.label ? { summary: o.summary } : {}),
      })),
      ...(question.default !== undefined ? { default: question.default } : {}),
      clearOnResolve: true,
      stdin: opts.stdin ?? process.stdin,
      stdout: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (opts.stdout)),
      env: opts.env,
    })
    return String(choice)
  }
}

/**
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout'>} opts
 * @returns {AsyncConfirmSelectPrompt}
 */
function legacyConfirmSelectPromptFactory(opts) {
  const input = /** @type {NodeJS.ReadableStream} */ (opts.stdin ?? process.stdin)
  const output = /** @type {NodeJS.WritableStream} */ (opts.stdout)
  return async function ask(question) {
    const rl = readline.createInterface({ input, output, terminal: false })
    const askLine = queuedLineAsker(rl, input, output)
    try {
      // @ref LLP 0135#progress [implements]: the non-TUI fallback prints the position too
      if (question.progress) output.write(`\n${question.progress}`)
      output.write(`\n${question.title}\n`)
      for (const item of question.items ?? []) output.write(`${item}\n`)
      question.options.forEach((opt, idx) => {
        output.write(`  ${idx + 1}) ${opt.label}\n`)
        if (opt.summary && opt.summary !== opt.label) {
          output.write(`     ${opt.summary}\n`)
        }
      })
      const fallback = question.default ?? question.options[0].value
      const fallbackIdx = question.options.findIndex((o) => o.value === fallback)
      const prompt = question.allowBack
        ? `select [${fallbackIdx + 1}, b back]: `
        : `select [${fallbackIdx + 1}]: `
      // A stdin that cannot answer, and an answer this cannot read, are the
      // same thing here: neither is a person choosing. Both land on
      // `eofValue` where the question named one, else on the printed
      // default. Only the bare enter the prompt advertises takes the default
      // as a choice - an answer that is neither a row number nor empty is
      // re-asked, because rounding it to the default silently picks a row
      // the reader did not, and since LLP 0299 that row can be the one that
      // acts (`hyp leave` at the fork, a send at the sync gate).
      // @ref LLP 0190#sync-gate [implements]: a spent stdin lands on the prompt's stated default
      // @ref LLP 0299#eof-declines [implements]: a stdin that cannot answer declines the gates that would act
      const unanswered = () => (question.eofValue !== undefined ? question.eofValue : fallback)
      // The row values are internal tokens ('stay', 'accept', 'now'), so the
      // line that says which row was taken has to name it the way the menu
      // above it did.
      const labelOf = (/** @type {string} */ value) =>
        question.options.find((o) => o.value === value)?.label ?? value
      const attempts = 1 + MAX_MALFORMED_REASKS
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const line = await askLine(prompt)
        if (line === null) return unanswered()
        const answer = line.trim()
        // The readline form of the TUI's escape (LLP 0191).
        if (question.allowBack && answer.toLowerCase() === 'b') throw new PromptBackRequestedError()
        if (answer === '') return fallback
        const n = Number.parseInt(answer, 10)
        if (Number.isInteger(n) && n >= 1 && n <= question.options.length) {
          return question.options[n - 1].value
        }
        if (attempt < attempts) {
          output.write(`nothing matched '${answer}' - enter a number from 1 to ${question.options.length}\n`)
        } else {
          output.write(`nothing matched '${answer}' - taking '${labelOf(unanswered())}'\n`)
        }
      }
      return unanswered()
    } finally {
      rl.close()
    }
  }
}

/**
 * Build the interactive backfill-consent prompt. Routes to the TUI
 * arrow-navigable yes/no select on a real TTY, else a legacy readline
 * yes/no. Both default to yes, so a bare enter opts in: the design
 * is "default backfill to enabled, but let the user choose no".
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncBackfillConsentPrompt}
 */
// @ref LLP 0174#prompt [implements]: exported so the interactive attach
// flow can ask the identical backfill question instead of re-implementing it
export function defaultBackfillConsentPromptFactory(opts) {
  if (shouldUseTui(opts)) return tuiBackfillConsentPromptFactory(opts)
  return legacyBackfillConsentPromptFactory(opts)
}

/**
 * Render the backfill consent as a `select` so it matches the look and
 * feel of the source picker (arrow keys + pointer) rather than a plain
 * y/n confirm. Cursor defaults to "Yes" so a bare enter opts in.
 *
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout' | 'env'>} opts
 * @returns {AsyncBackfillConsentPrompt}
 */
function tuiBackfillConsentPromptFactory(opts) {
  return async function ({ providers, retentionDays }) {
    const choice = await select({
      title: backfillConsentTitle(providers, retentionDays),
      options: [
        { value: 'yes', label: 'Yes - import it now', summary: 'Includes your existing conversation history.' },
        { value: 'no', label: 'No - skip for now', summary: 'You can import later with hyp backfill.' },
      ],
      default: 'yes',
      clearOnResolve: true,
      stdin: opts.stdin ?? process.stdin,
      stdout: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (opts.stdout)),
      env: opts.env,
    })
    return choice === 'yes'
  }
}

/**
 * @param {Pick<WalkthroughOptions, 'stdin' | 'stdout'>} opts
 * @returns {AsyncBackfillConsentPrompt}
 */
function legacyBackfillConsentPromptFactory(opts) {
  const input = /** @type {NodeJS.ReadableStream} */ (opts.stdin ?? process.stdin)
  const output = /** @type {NodeJS.WritableStream} */ (opts.stdout)
  return async function ({ providers, retentionDays }) {
    const rl = readline.createInterface({ input, output, terminal: false })
    const askLine = queuedLineAsker(rl, input, output)
    try {
      // `askLine` rather than `rl.question`, which never settles at EOF.
      // @ref LLP 0190#sync-gate [implements]: a spent stdin lands on the prompt's stated default
      const answer = await askLine(`${backfillConsentTitle(providers, retentionDays)} [Y/n]: `)
      const trimmed = (answer ?? '').trim().toLowerCase()
      // Default yes: only an explicit no opts out, and EOF is read as the
      // bare Enter the `[Y/n]` advertises rather than as a hang.
      return !(trimmed === 'n' || trimmed === 'no')
    } finally {
      rl.close()
    }
  }
}

/** Friendly names for the backfill question; ids pass through unmapped. */
const BACKFILL_PROVIDER_LABELS = /** @type {Record<string, string>} */ ({
  claude: 'Claude',
  codex: 'Codex',
  openclaw: 'OpenClaw',
  antigravity: 'Antigravity CLI',
  'antigravity-desktop': 'Antigravity Desktop',
})

/**
 * @param {string[]} providers
 * @param {number} retentionDays
 * @returns {string}
 */
export function backfillConsentTitle(providers, retentionDays) {
  const names = providers.map((p) => BACKFILL_PROVIDER_LABELS[p] ?? p)
  const list = names.length > 1
    ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
    : (names[0] ?? '')
  // "up to", not "last N days": the retention window caps the import, but
  // each client keeps far less on disk (Claude prunes after ~30 days), so
  // promising the full window would overstate what the import can deliver.
  return `Import the ${list} history already on this machine (up to ${retentionDays} days)?`
}

/**
 * Presentation order for the manifest-sourced picker rows. The row DATA
 * (label, summary, detection, and composition rules) lives in each
 * plugin's `contributes.picker` manifest now (`@ref LLP 0130#picker-block`);
 * core no longer owns that list. This array fixes only the ORDER the rows
 * are shown in, a UX policy core still keeps: first-class client
 * integrations first, then raw/advanced API-proxy modes, then infra
 * receivers. A descriptor whose id is absent here sorts after all known
 * ids (preserving catalog order among them), so a newly-contributed picker
 * row still appears rather than being dropped.
 *
 * `raw-anthropic` / `raw-openai` are listed here but no longer render:
 * their manifest marks them `hidden` (LLP 0202). Keep the ids in this
 * array and their descriptors in the catalog - see
 * {@link visiblePickerDescriptors} for what still depends on them.
 * Claude Desktop follows Claude Code because LLP 0358 makes it a regular,
 * transcript-only client choice with no privileged configure phase.
 *
 * @type {string[]}
 */
const PICKER_DISPLAY_ORDER = [
  'claude',
  'claude-desktop',
  'codex',
  'opencode',
  'antigravity',
  'antigravity-desktop',
  'raw-anthropic',
  'raw-openai',
  'otel',
]

/**
 * Print the closing run summary: the written config path plus one line
 * per finale action that ran (daemon target, attaches, skills/agents
 * counts), used by the wizard orchestrator.
 *
 * No "next: hyp sql ..." hint: it named the `logs` dataset, which
 * only exists when `@hypaware/otel` is configured, so most installs ended
 * on a command that failed. The wizard now runs real queries instead
 * (LLP 0135 #first-look).
 *
 * @param {{
 *   stdout: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   configPath: string,
 *   finaleSummary?: FinaleSummary | undefined,
 *   dryRun?: boolean,
 * }} args
 */
export function writeWalkthroughRunSummary({ stdout, configPath, finaleSummary, dryRun }) {
  stdout.write('\n')
  stdout.write(dryRun ? `(dry-run) Would write ${configPath}\n` : `✓ Wrote ${configPath}\n`)
  if (finaleSummary?.daemonInstall && !finaleSummary.daemonInstall.skipped) {
    const tag = finaleSummary.daemonInstall.dryRun ? '(dry-run) ' : ''
    if (finaleSummary.daemonInstall.targetPath) {
      stdout.write(`${tag}daemon target: ${finaleSummary.daemonInstall.targetPath}\n`)
    }
    const plan = finaleSummary.daemonInstall.plan
    const planBin = plan && typeof plan === 'object' ? /** @type {Record<string, unknown>} */ (plan).binPath : undefined
    if (typeof planBin === 'string' && planBin.length > 0) {
      stdout.write(`${tag}daemon bin: ${planBin}\n`)
    }
  }
  for (const a of finaleSummary?.attach ?? []) {
    if (a.notRecording) {
      stdout.write(`attach: ${a.client} not recording (detached); run 'hyp client attach ${a.client}' to record it\n`)
      continue
    }
    if (a.skipped) {
      stdout.write(`attach: ${a.client} already attached\n`)
      continue
    }
    // An adapterless client contribution never entered the attach lane, so
    // there is nothing to report ok or failed about (LLP 0180).
    if (a.noAdapter) continue
    const tag = a.dryRun ? '(dry-run) ' : ''
    stdout.write(`${tag}attach: ${a.client} ${a.ok ? 'ok' : 'failed'}\n`)
  }
  if (finaleSummary?.skillsInstalled && finaleSummary.skillsInstalled.length > 0) {
    const tag = finaleSummary.skillsInstalled[0].dryRun ? '(dry-run) ' : ''
    stdout.write(`${tag}skills: ${finaleSummary.skillsInstalled.length} copied\n`)
  }
  if (finaleSummary?.agentsInstalled && finaleSummary.agentsInstalled.length > 0) {
    const tag = finaleSummary.agentsInstalled[0].dryRun ? '(dry-run) ' : ''
    stdout.write(`${tag}agents: ${finaleSummary.agentsInstalled.length} copied\n`)
  }
}

/**
 * Compose a v2 config from Phase 5 picker selections.
 *
 * The source half of composition is a fold over each picked descriptor's
 * own `compose` contribution (`@ref LLP 0130#picker-block`), sourced from
 * the plugin manifests rather than a hardcoded core switch:
 *   - `@hypaware/ai-gateway` is included once when any picked descriptor
 *     sets `requires_gateway`.
 *   - Its `upstreams` are the union of every picked descriptor's requested
 *     `gateway_upstream`(s), deduped by `name` in descriptor iteration
 *     order (so Anthropic precedes OpenAI precedes the ChatGPT
 *     subscription upstream, matching the retired switch's fixed order).
 *   - Each picked descriptor's `plugin` (the adapter plugin instance, e.g.
 *     `@hypaware/claude`, `@hypaware/otel`) is included, followed by any
 *     `plugins[]` it composes beside it (the Claude Desktop row composes the
 *     scheduled Claude reader beside its ownership adapter). Repeated plugin
 *     names are folded once, so selecting Claude Code and Desktop shares the
 *     reader. A
 *     gateway-requiring plugin lands after the export sink plugins; a
 *     gateway-independent one before them, preserving the retired switch's
 *     plugin order.
 *
 * The export half is unchanged (it is the sink-choice layer, not
 * plugin-picker territory): `@hypaware/local-fs` + `@hypaware/format-parquet`
 * plus a `local` sink writing parquet under `<HYP_HOME>/exports` are
 * included when `exportChoice === 'local-parquet'`.
 *
 * `existing` is the local config this composition replaces, supplied only
 * on a reconfigure. With it the result is the composition folded *over*
 * what is already on disk rather than a fresh file: see
 * {@link carryForwardExistingConfig} for the split between what the
 * composer manages and what it merely passes through.
 *
 * Finally, **riders** are folded in: a plugin whose manifest `compose_with`
 * names only plugins the fold has already composed joins them, even though
 * no picker row contributes it. That is how the context graph reaches a
 * default install without being a question the user is asked
 * ([LLP 0213 #d1](../../../llp/0213-graph-plugin-always-active.decision.md)).
 *
 * @param {{
 *   sources: PickerSource[],
 *   descriptors: Map<string, PickerDescriptor>,
 *   exportChoice: PickerExport,
 *   retentionDays: number,
 *   hypHome: string,
 *   existing?: HypAwareV2Config | undefined,
 *   composeWith?: Map<string, string[]> | undefined,
 * }} args
 * @returns {HypAwareV2Config}
 * @ref LLP 0011#no-architectural-names [implements]: user picks what/where; HypAware derives the explicit plugin set, no role labels
 * @ref LLP 0130#picker-block [implements]: composition folds each picked descriptor's manifest `compose` data instead of a hardcoded switch
 */
export function composePickerConfig(args) {
  const picked = /** @type {Set<string>} */ (new Set(args.sources))

  let requiresGateway = false
  let gatewayProxyMode = false
  /** @type {{ name: string, base_url: string, path_prefix: string, provider?: string }[]} */
  const upstreams = []
  // Gateway-independent adapter plugins (e.g. `@hypaware/otel`) land before
  // the export sink plugins; gateway-requiring ones (`@hypaware/claude`,
  // `@hypaware/codex`) land after, matching the retired switch's order.
  /** @type {PluginConfigInstance[]} */
  const preExportPlugins = []
  /** @type {PluginConfigInstance[]} */
  const postExportPlugins = []

  for (const descriptor of args.descriptors.values()) {
    if (!picked.has(descriptor.id)) continue
    const compose = descriptor.compose
    if (!compose) continue
    if (compose.requires_gateway) requiresGateway = true
    if (compose.gateway_proxy_mode === true) gatewayProxyMode = true
    for (const up of requestedUpstreams(compose)) {
      if (!upstreams.some((existing) => existing.name === up.name)) upstreams.push({ ...up })
    }
    // A row may contribute one plugin (`plugin`) or several (`plugins`), all
    // under the same gateway-relative placement. Several is what a row needs
    // when its adapter cannot activate alone: composing only half of a
    // dependency set writes a config whose own `configure_command` fails to
    // resolve, which is a dead end rather than an error (issue: the Desktop
    // row composed nothing and its catch-up command failed identically
    // forever).
    // @ref LLP 0139#compose-the-whole-dependency-set [implements]: a picker row composes every plugin its configure_command needs, not just its own adapter
    for (const plugin of contributedPlugins(compose)) {
      const destination = compose.requires_gateway ? postExportPlugins : preExportPlugins
      if (!destination.some((existing) => existing.name === plugin.name)) destination.push(plugin)
    }
  }

  /** @type {PluginConfigInstance[]} */
  const plugins = []

  if (requiresGateway) {
    // No `listen`: a wizard-written address is indistinguishable from a
    // user-stated one, and an explicit listen is exactly what forfeits the
    // default-only EADDRINUSE fallback (LLP 0114 #explicit-listen-fails-loudly).
    // @ref LLP 0114#init-writes-no-listen [implements]: the picker leaves listen unset so the default install keeps its fallback
    plugins.push({
      name: GATEWAY_PLUGIN,
      // `proxy_mode` stays an explicit key in the written file (LLP 0233);
      // composition writes it when a picked row's client attaches by proxy.
      // The carry-forward merge then lets the prior gateway entry own the
      // key entirely: a hand-written `proxy_mode: false` outranks this, and
      // an entry without the key stays without it (existing installs migrate
      // only through `hyp attach`, LLP 0244). That protection rides
      // `args.existing`, supplied by both guided and unattended reconfiguration.
      // @ref LLP 0243#composed-default [implements]: a picked proxy-attaching row turns the composed gateway into a proxy-mode gateway
      config: {
        upstreams,
        ...(gatewayProxyMode ? { proxy_mode: true } : {}),
      },
    })
  }

  plugins.push(...preExportPlugins)

  /** @type {Record<string, SinkConfigInstance>} */
  const sinks = {}
  if (args.exportChoice === 'local-parquet') {
    plugins.push({ name: LOCAL_FS_PLUGIN })
    plugins.push({ name: PARQUET_PLUGIN })
    sinks['local'] = {
      writer: PARQUET_PLUGIN,
      destination: LOCAL_FS_PLUGIN,
      config: {
        dir: path.join(args.hypHome, 'exports'),
        schedule: '*/5 * * * *',
      },
    }
  }

  plugins.push(...postExportPlugins)

  for (const rider of ridersFor(plugins, args.composeWith)) plugins.push({ name: rider })

  /** @type {HypAwareV2Config} */
  const config = {
    version: 2,
    plugins,
    query: {
      cache: {
        retention: { default_days: args.retentionDays },
      },
    },
  }
  if (Object.keys(sinks).length > 0) config.sinks = sinks
  if (!args.existing) return config
  return carryForwardExistingConfig(config, args.existing, args.descriptors, args.composeWith)
}

/** The gateway plugin every `requires_gateway` row composes behind. */
const GATEWAY_PLUGIN = /** @type {PluginName} */ ('@hypaware/ai-gateway')

/** The two plugins the `local-parquet` export half composes. */
const LOCAL_FS_PLUGIN = /** @type {PluginName} */ ('@hypaware/local-fs')
const PARQUET_PLUGIN = /** @type {PluginName} */ ('@hypaware/format-parquet')

/**
 * The upstreams one descriptor's `compose` contribution requests, as a
 * list whether the manifest wrote one object or an array.
 *
 * @param {NonNullable<PickerDescriptor['compose']>} compose
 * @returns {{ name: string, base_url: string, path_prefix: string, provider?: string }[]}
 */
function requestedUpstreams(compose) {
  if (compose.gateway_upstream === undefined) return []
  return Array.isArray(compose.gateway_upstream) ? compose.gateway_upstream : [compose.gateway_upstream]
}

/**
 * The plugin instances one descriptor's `compose` contribution adds: its
 * own adapter (`plugin`) plus anything it composes beside it (`plugins`).
 *
 * @param {NonNullable<PickerDescriptor['compose']>} compose
 * @returns {PluginConfigInstance[]}
 */
function contributedPlugins(compose) {
  return [
    ...(compose.plugin ? [compose.plugin] : []),
    ...(Array.isArray(compose.plugins) ? compose.plugins : []),
  ]
}

/**
 * Does {@link configuredPickerSources} read this row back off plugins the
 * row itself contributes, rather than off state some other row also
 * composes?
 *
 * This is the derivative-read-back test LLP 0202 #carry-through argued
 * from and LLP 0297 #own-plugins names. A row whose whole `compose`
 * contribution is an upstream (`raw-anthropic`, `raw-openai`) reads as
 * configured whenever *any* row supplying that upstream is picked, so its
 * seeded state is evidence about the config, not about the user. A row
 * that contributes plugins of its own (`claude-desktop`) is in the config
 * only because something put it there deliberately, so its seeded state
 * is a recorded answer and a hidden row may be carried on it.
 *
 * `requires_gateway` alone does not count: every gateway-backed row asks
 * for `@hypaware/ai-gateway`, so its presence separates nothing.
 *
 * @param {PickerDescriptor} descriptor
 * @returns {boolean}
 * @ref LLP 0297#own-plugins [implements]: the read-back is non-derivative exactly when the row contributes plugins of its own
 */
export function readsBackFromOwnPlugins(descriptor) {
  const compose = descriptor.compose
  if (!compose) return false
  return contributedPlugins(compose).length > 0
}

/**
 * Riders to add to an already-composed plugin list: every plugin whose
 * `compose_with` names are all present. Run to a fixpoint, so a rider that
 * waits on another rider still lands and the manifests need no ordering
 * convention between themselves. A plugin already in the list is never
 * added twice, and one whose condition is unmet is simply absent.
 *
 * @param {PluginConfigInstance[]} composed
 * @param {Map<string, string[]> | undefined} composeWith
 * @returns {string[]}
 * @ref LLP 0213#d1 [implements]: derived-data plugins ride a pick rather than contributing one
 */
function ridersFor(composed, composeWith) {
  if (!composeWith || composeWith.size === 0) return []
  const present = new Set(composed.map((p) => p.name))
  /** @type {string[]} */
  const added = []
  let grew = true
  while (grew) {
    grew = false
    for (const [rider, waitsFor] of composeWith) {
      if (present.has(rider)) continue
      if (waitsFor.length === 0) continue
      if (!waitsFor.every((name) => present.has(name))) continue
      present.add(rider)
      added.push(rider)
      grew = true
    }
  }
  return added
}

/**
 * Every plugin name composition is entitled to add or remove: the gateway,
 * the export half's two plugins, every plugin any picker row in the
 * catalog contributes, and every rider that can join them. A plugin outside
 * this set is in the config because someone put it there by hand
 * (`@hypaware/gascity`, `@hypaware/central`), so a reconfigure carries it
 * forward untouched.
 *
 * Riders belong here for the same reason picked plugins do: composition put
 * them in, so composition takes them out when the pick they rode in on goes
 * away. Leaving them out would strand the graph plugins in a config whose
 * gateway had just been unchecked.
 *
 * @param {Map<string, PickerDescriptor>} descriptors
 * @param {Map<string, string[]>} [composeWith]
 * @returns {Set<string>}
 */
function composerManagedPlugins(descriptors, composeWith) {
  const managed = new Set([GATEWAY_PLUGIN, LOCAL_FS_PLUGIN, PARQUET_PLUGIN])
  for (const descriptor of descriptors.values()) {
    if (!descriptor.compose) continue
    for (const plugin of contributedPlugins(descriptor.compose)) managed.add(plugin.name)
  }
  for (const rider of composeWith?.keys() ?? []) managed.add(rider)
  return managed
}

/**
 * Fold a fresh composition over the local config it replaces, so a
 * reconfigure edits the file instead of regenerating it.
 *
 * The split is deliberate rather than a general merge, because a general
 * merge would resurrect exactly what the user just unchecked (issue #603):
 *
 * - **Composer-managed plugins** ({@link composerManagedPlugins}) live and
 *   die by the picks. One the picks no longer compose is dropped, unless a
 *   carried-forward sink names it as its `writer`/`destination` - dropping
 *   a plugin out from under a sink the composer chose to keep would write
 *   a config that cannot activate.
 * - **Every other plugin is passed through** in its existing order. The
 *   composer never chose it, so it is not the composer's to drop.
 * - **Per-plugin config is the user's**, merged over the manifest's
 *   composed values key by key, so a hand-edited otel `listen_port`
 *   survives. The one exception is the gateway's `upstreams`: that list is
 *   derived from the picks, not a preference, so composition owns it
 *   outright and unchecking a row really removes its upstream.
 * - **Sinks** the composition names are merged the same way (a hand-edited
 *   `schedule` or `dir` wins), but only onto the same sink ({@link sameSink});
 *   sinks it does not name are passed through. A composed sink an existing
 *   sink already provides under another id is dropped rather than added
 *   beside it ({@link sinkAlreadyProvided}), and a different sink sitting on
 *   a composed id keeps the id rather than being overwritten.
 * - **Retention** is written at `query.cache.retention.default_days` and
 *   nothing else under `query` is touched.
 * - **Unknown top-level keys are passed through** untouched.
 *
 * @param {HypAwareV2Config} composed
 * @param {HypAwareV2Config} existing
 * @param {Map<string, PickerDescriptor>} descriptors
 * @param {Map<string, string[]>} [composeWith]
 * @returns {HypAwareV2Config}
 * @ref LLP 0183#carry-forward [implements]: a reconfigure keeps what the composer does not own; only the picked set is recomposed
 */
function carryForwardExistingConfig(composed, existing, descriptors, composeWith) {
  preserveOllamaUpstreams(composed, existing, descriptors)
  const existingPlugins = existing.plugins ?? []
  const existingSinks = existing.sinks ?? {}
  const composedSinks = composed.sinks ?? {}

  // Sinks first: which ones survive decides which export plugins are still
  // load-bearing, which decides what may be dropped from the plugin list.
  /** @type {Record<string, SinkConfigInstance>} */
  const sinks = {}
  for (const [id, sink] of Object.entries(composedSinks)) {
    const prior = existingSinks[id]
    // Only the same sink merges: same union member, same plugins. Folding a
    // blob sink over a request sink of the same id keeps `plugin` beside
    // `writer`/`destination`, which matches neither sink shape and which
    // cross-validation rejects outright (`request_sink_invalid_keys`);
    // folding the parquet export over a jsonl one rewrites where the user's
    // data goes and in what format. Both are different sinks that happen to
    // share an id, not two versions of one sink.
    if (prior && sameSink(sink, prior)) {
      sinks[id] = mergeSink(sink, prior)
      continue
    }
    // A different sink at the id is not evicted either: replacing it would
    // silently delete a sink the composer never wrote, the same defect as
    // regenerating the file. And composition always names its export sink
    // `local`, while the config may already run the same writer to the same
    // destination under a name the user chose; adding `local` beside it
    // would export every dataset twice on two schedules. Either way the
    // sinks already on disk win.
    if (prior || sinkAlreadyProvided(sink, existingSinks)) continue
    sinks[id] = sink
  }
  /** @type {Set<string>} */
  const pinnedPlugins = new Set()
  for (const [id, sink] of Object.entries(existingSinks)) {
    if (id in sinks) continue
    sinks[id] = sink
    for (const name of sinkPluginNames(sink)) pinnedPlugins.add(name)
  }

  const managed = composerManagedPlugins(descriptors, composeWith)
  const riders = new Set(composeWith?.keys() ?? [])
  const composedNames = new Set((composed.plugins ?? []).map((p) => p.name))
  const plugins = (composed.plugins ?? []).map((entry) =>
    mergePlugin(entry, existingPlugins.find((p) => p.name === entry.name), riders.has(entry.name))
  )
  for (const prior of existingPlugins) {
    if (composedNames.has(prior.name)) continue
    if (managed.has(prior.name) && !pinnedPlugins.has(prior.name)) continue
    plugins.push(prior)
  }

  const query = {
    ...(existing.query ?? {}),
    cache: {
      ...(existing.query?.cache ?? {}),
      retention: {
        ...(existing.query?.cache?.retention ?? {}),
        default_days: composed.query?.cache?.retention?.default_days,
      },
    },
  }

  /** @type {HypAwareV2Config} */
  const merged = { ...existing, version: 2, plugins, query: /** @type {HypAwareV2Config['query']} */ (query) }
  if (Object.keys(sinks).length > 0) merged.sinks = sinks
  else delete merged.sinks
  return merged
}

// @ref LLP 0474#setup [implements]: the Ollama extension preserves its transport and unmanaged entries, not every preset's list
/**
 * @param {HypAwareV2Config} composed
 * @param {HypAwareV2Config} existing
 * @param {Map<string, PickerDescriptor>} descriptors
 */
function preserveOllamaUpstreams(composed, existing, descriptors) {
  const hasOllama = (/** @type {HypAwareV2Config} */ config) => config.plugins?.some(p => p.name === '@hypaware/ollama')
  if (!hasOllama(composed) && !hasOllama(existing)) return
  const prior = existing.plugins?.find(p => p.name === GATEWAY_PLUGIN)
  if (!Array.isArray(prior?.config?.upstreams)) return
  const owned = new Set([...descriptors.values()].flatMap(d => d.compose ? requestedUpstreams(d.compose).map(u => u.name) : []))
  let gateway = composed.plugins?.find(p => p.name === GATEWAY_PLUGIN)
  const fresh = Array.isArray(gateway?.config?.upstreams) ? gateway.config.upstreams : []
  const old = prior.config.upstreams
  const upstreams = fresh.map(u => {
    if (u && typeof u === 'object' && !Array.isArray(u) && u.name === 'ollama') {
      return old.find(p => p && typeof p === 'object' && !Array.isArray(p) && p.name === 'ollama') ?? u
    }
    return u
  })
  for (const u of old) {
    if (u && typeof u === 'object' && !Array.isArray(u) && typeof u.name === 'string' && !owned.has(u.name)
      && !upstreams.some(p => p && typeof p === 'object' && !Array.isArray(p) && p.name === u.name)) upstreams.push(u)
  }
  if (!gateway && upstreams.length > 0) {
    gateway = { name: GATEWAY_PLUGIN }
    composed.plugins ??= []
    composed.plugins.unshift(gateway)
  }
  if (gateway) gateway.config = { ...gateway.config, upstreams }
}

/**
 * Setup's client preflight (LLP 0532): ask each picked client's adapter, once
 * and before anything is written, whether its attach is known to refuse or
 * to capture less. Each verdict is said once on stderr. The refused clients
 * are returned so the finale skips their attach; every other client is
 * untouched. Only an adapter that defines `preflight` is asked, so a run
 * that picked no such client runs no check at all. A detached client, one
 * whose owner failed to activate, and a preflight that throws give no verdict.
 *
 * @param {{
 *   clientsPicked: string[],
 *   config: HypAwareV2Config,
 *   capabilities: CapabilityRegistry,
 *   clients?: ClientRegistry,
 *   activations?: CommandActivationOutcome[],
 *   stderr: NodeJS.WritableStream | { write(chunk: string): unknown },
 * }} args
 * @returns {Promise<Set<string>>}
 */
export async function preflightPickedClients({ clientsPicked, config, capabilities, clients, activations, stderr }) {
  /** @type {Set<string>} */
  const refused = new Set()
  /** @type {AiGatewayCapability | undefined} */
  const gateway = clientsPicked.length > 0 && capabilities.has('hypaware.ai-gateway')
    ? capabilities.require('hyp-core/walkthrough', 'hypaware.ai-gateway', '^2.0.0')
    : undefined
  const asked = clientsPicked
    .map((client) => ({ client, adapter: clients?.getClient(client) ?? gateway?.getClient(client) }))
    .filter((entry) => typeof entry.adapter?.preflight === 'function')
  if (asked.length === 0) return refused
  const notRecording = await detachedClients(asked.map((entry) => entry.client), config)
  const failedOwners = failedClientOwners(asked.map((entry) => entry.client), activations)
  for (const { client, adapter } of asked) {
    if (notRecording.has(client) || failedOwners.has(client)) continue
    /** @type {ClientPreflight} */
    let verdict
    try {
      verdict = (await adapter?.preflight?.()) ?? {}
    } catch {
      continue
    }
    if (verdict.refuse) {
      stderr.write(`${verdict.refuse}\n`)
      refused.add(client)
    } else if (verdict.warn) {
      stderr.write(`note: ${verdict.warn}\n`)
    }
  }
  return refused
}

/**
 * The picked clients whose plugin entry says `recording: false` (LLP 0466).
 *
 * @param {string[]} clients
 * @param {HypAwareV2Config} config
 * @returns {Promise<Set<string>>}
 */
async function detachedClients(clients, config) {
  const off = new Set((config.plugins ?? []).filter((entry) => !isEntryRecording(entry)).map((entry) => entry.name))
  if (off.size === 0 || clients.length === 0) return new Set()
  const descriptors = await buildWalkthroughClientDescriptorMap()
  return new Set(clients.filter((client) => {
    const plugin = descriptors.get(client)?.plugin
    return plugin !== undefined && off.has(plugin)
  }))
}

/**
 * Merge one composed plugin instance with the entry of the same name
 * already in the config: the user's keys win, except the gateway's
 * pick-derived `upstreams`.
 *
 * `isRider` marks a plugin composed by `compose_with` rather than by a
 * pick, which changes what a prior `enabled: false` means (see below).
 *
 * @param {PluginConfigInstance} composed
 * @param {PluginConfigInstance | undefined} prior
 * @param {boolean} [isRider]
 * @returns {PluginConfigInstance}
 */
function mergePlugin(composed, prior, isRider = false) {
  if (!prior) return composed
  const config = { ...(composed.config ?? {}), ...(prior.config ?? {}) }
  const upstreams = composed.config?.upstreams
  if (composed.name === GATEWAY_PLUGIN && upstreams !== undefined) config.upstreams = upstreams
  // An existing gateway entry gains `proxy_mode` only through the LLP 0244
  // migration, so carry-forward preserves the key's *absence*, not just an
  // explicit `false`: a reconfigure is a picker run, not the consented
  // migration verb, and the composed default applies only where composition
  // creates the gateway entry.
  // @ref LLP 0243#user-key-wins [implements]: the prior entry owns the key entirely; absence carries forward like a value
  if (composed.name === GATEWAY_PLUGIN && prior.config?.proxy_mode === undefined) {
    delete config.proxy_mode
  }
  const merged = { ...prior, ...composed }
  if (Object.keys(config).length > 0) merged.config = config
  // Composing a plugin is what picking its row means, so a prior
  // `enabled: false` does not carry over: the pick would otherwise write a
  // config whose row reads picked and whose plugin never activates.
  //
  // A rider is the exception, and it inverts the argument rather than
  // bending it. Nothing picked it: it has no picker row to read as picked
  // (LLP 0213 #derived-data-plugins), so `enabled: false` is not a
  // contradiction the user left behind, it is the *only* way the user can
  // decline a plugin composition adds unasked. Deleting it would make every
  // later `hyp init` silently re-enable a plugin its owner switched off.
  // @ref LLP 0213#derived-data-plugins [constrained-by]: a rider has no picker row, so `enabled: false` is the user's only opt-out and outranks the fold
  if (isRider) return merged
  if (merged.enabled === false && composed.enabled === undefined) delete merged.enabled
  return merged
}

/**
 * The plugin names one sink entry depends on, across both sink shapes: a
 * blob sink names a `writer` and a `destination`, a request sink a single
 * `plugin`.
 *
 * @param {SinkConfigInstance} sink
 * @returns {string[]}
 */
function sinkPluginNames(sink) {
  if ('plugin' in sink) return [sink.plugin]
  return [sink.writer, sink.destination]
}

/**
 * A sink entry's identity for carry-forward: which plugins it runs, in the
 * per-shape canonical order {@link sinkPluginNames} yields (a blob sink's
 * `writer` then `destination`, a request sink's single `plugin`). Two
 * entries with the same signature do the same job, whatever id they sit
 * under.
 *
 * @param {SinkConfigInstance} sink
 * @returns {string}
 */
function sinkSignature(sink) {
  return sinkPluginNames(sink).join(',')
}

/**
 * Whether two sink entries are the same sink: the same union member of
 * `SinkConfigInstance` (blob: `writer` + `destination`; request: `plugin`)
 * running the same plugins. Entries that disagree are different sinks that
 * happen to share an id rather than two versions of one sink, so neither
 * the shape check nor the plugin check may be dropped: merging across
 * shapes writes a config cross-validation rejects, and merging a parquet
 * export over a jsonl one silently rewrites the format and destination of
 * data the composer never chose.
 *
 * @param {SinkConfigInstance} a
 * @param {SinkConfigInstance} b
 * @returns {boolean}
 */
function sameSink(a, b) {
  if (('plugin' in a) !== ('plugin' in b)) return false
  return sinkSignature(a) === sinkSignature(b)
}

/**
 * Whether the config already runs this composed sink's plugins under some
 * id. Sink ids are the user's to choose, so the composer's `local` export
 * and a hand-renamed `exports` running the same writer to the same
 * destination are one export, not two: composing both would write every
 * dataset twice, on two schedules, into the same tree.
 *
 * @param {SinkConfigInstance} composed
 * @param {Record<string, SinkConfigInstance>} existingSinks
 * @returns {boolean}
 */
function sinkAlreadyProvided(composed, existingSinks) {
  const signature = sinkSignature(composed)
  return Object.values(existingSinks).some((sink) => sinkSignature(sink) === signature)
}

/**
 * Merge one composed sink with the same sink already at that id in the
 * config: the user's `config` keys (a hand-edited `schedule`, a moved
 * `dir`) win over the composed defaults. Callers must have checked
 * {@link sameSink} first.
 *
 * @param {SinkConfigInstance} composed
 * @param {SinkConfigInstance | undefined} prior
 * @returns {SinkConfigInstance}
 */
function mergeSink(composed, prior) {
  if (!prior) return composed
  return { ...prior, ...composed, config: { ...(composed.config ?? {}), ...(prior.config ?? {}) } }
}

/**
 * The picker rows an existing local config already collects: the inverse
 * of {@link composePickerConfig}'s per-descriptor fold. A row counts as
 * configured when everything its `compose` contribution asks for is
 * already there - its contributed plugins present, the gateway present if
 * it requires one, and every upstream it requests already configured.
 *
 * This is what a reconfigure's checkboxes are seeded from. Detection
 * cannot stand in for it: detection answers "is this client installed on
 * the machine", which is neither what an undetectable row (otel, the raw
 * API rows) collects today nor what a deliberately excluded client should
 * come back as.
 *
 * Composition is lossy for a row whose whole contribution is an upstream
 * some other row also contributes (`raw-anthropic` beside `claude`): the
 * two compose to the same bytes, so such a row reads as configured
 * whenever its upstream is. Its checked state is then cosmetic - checking
 * or clearing it composes the identical config.
 *
 * An `enabled: false` plugin does not count: the row is off, whichever
 * way it was turned off.
 *
 * @param {HypAwareV2Config} config
 * @param {Map<string, PickerDescriptor>} descriptors
 * @returns {Set<string>}
 * @ref LLP 0183#seed-from-config [implements]: the reconfigure picker's checked rows are read back out of the config, not re-detected
 */
export function configuredPickerSources(config, descriptors) {
  const active = (config.plugins ?? []).filter((p) => p.enabled !== false)
  const pluginNames = new Set(active.map((p) => p.name))
  const gateway = active.find((p) => p.name === GATEWAY_PLUGIN)
  const upstreams = /** @type {{ name?: string }[]} */ (gateway?.config?.upstreams ?? [])
  const upstreamNames = new Set(upstreams.map((u) => u.name))

  /** @type {Set<string>} */
  const configured = new Set()
  for (const descriptor of descriptors.values()) {
    const compose = descriptor.compose
    if (!compose) continue
    const contributed = contributedPlugins(compose)
    const requested = requestedUpstreams(compose)
    // A row that composes nothing at all can never be read back; leaving it
    // unchecked is the conservative answer.
    if (contributed.length === 0 && requested.length === 0 && !compose.requires_gateway) continue
    if (!contributed.every((p) => pluginNames.has(p.name))) continue
    if (compose.requires_gateway && !pluginNames.has(GATEWAY_PLUGIN)) continue
    if (!requested.every((u) => upstreamNames.has(u.name))) continue
    configured.add(descriptor.id)
  }
  return configured
}

/**
 * The export choice an existing local config already expresses. The wizard
 * stopped asking about export (LLP 0137's sibling default), so on a
 * reconfigure it must read the answer back rather than re-decide it: a
 * cache-only install stays cache-only, and an install exporting somewhere
 * else keeps its own sinks instead of gaining a second, unasked-for one.
 *
 * @param {HypAwareV2Config} config
 * @returns {PickerExport}
 * @ref LLP 0183#carry-forward [implements]: export is carried forward, not re-defaulted, on a reconfigure
 */
export function configuredExportChoice(config) {
  const sinks = Object.values(config.sinks ?? {})
  const hasLocalParquet = sinks.some((sink) => {
    const names = sinkPluginNames(sink)
    return names.includes(PARQUET_PLUGIN) && names.includes(LOCAL_FS_PLUGIN)
  })
  return /** @type {PickerExport} */ (hasLocalParquet ? 'local-parquet' : 'keep-local')
}

/**
 * Resolve the plugin dependency set a single picker descriptor's `compose`
 * contribution requires, without the multi-descriptor union / upstream-merge
 * machinery {@link composePickerConfig}'s fold needs across a whole picked
 * set. This is the "same composition the picker uses (`requires_gateway`
 * and friends)" the manual-attach enable prompt reuses to list what
 * enabling a single client's adapter would add
 * (`buildAttachPluginCatalog(ctx).pickerDescriptors.get(name)` supplies the
 * descriptor).
 *
 * @param {PickerDescriptor} descriptor
 * @returns {{ requiresGateway: boolean, pluginNames: string[], entries: PluginConfigInstance[] }}
 * @ref LLP 0174#prompt [implements]: "the dependency list comes from the
 * same composition the picker uses (`requires_gateway` and friends)",
 * as a one-descriptor slice of composePickerConfig's per-descriptor fold
 * rather than a re-derivation of it.
 */
export function resolveSingleSourceEnablement(descriptor) {
  const compose = descriptor.compose
  const requiresGateway = compose?.requires_gateway === true

  /** @type {PluginConfigInstance[]} */
  const entries = [
    ...(requiresGateway ? [{ name: /** @type {PluginName} */ ('@hypaware/ai-gateway') }] : []),
    ...(compose?.plugin ? [compose.plugin] : []),
    ...(Array.isArray(compose?.plugins) ? compose.plugins : []),
  ]

  return {
    requiresGateway,
    pluginNames: entries.map((entry) => entry.name),
    entries,
  }
}

/**
 * Wait for the proxy CA before the finale attaches clients, when the config
 * that will govern the freshly installed daemon runs the gateway in proxy
 * mode. Adapters pick their mode by whether the CA file exists (LLP 0232
 * #proxy-attach-preflight) and the daemon mints it asynchronously on gateway
 * start, so attaching without waiting races the mint and silently lands
 * every client back on base-URL mode. Bounded, and a timeout degrades to a
 * warning: base-URL attach still captures, and a re-run of `hyp attach`
 * repairs the mode.
 *
 * "Will govern" is the effective view, not the just-written local file: on a
 * fleet-joined machine the central layer names the gateway and the LLP 0031
 * merge drops the local entry, so a local `proxy_mode: true` is dead and
 * waiting on it could only time out. When the central layer names the
 * gateway, its own `proxy_mode` value decides the wait instead.
 * @ref LLP 0243#composed-default [implements]: a fresh proxy-mode install must attach in proxy mode, not lose the race to the CA mint
 * @ref LLP 0244#central-managed [constrained-by]: the central layer owning the gateway block decides the mode, locally written keys prove nothing
 *
 * @param {{
 *   config: HypAwareV2Config,
 *   env: NodeJS.ProcessEnv,
 *   stderr: { write(chunk: string): unknown },
 *   stdout?: { write(chunk: string): unknown, columns?: number },
 *   waitForCaFn?: (args: {
 *     stateRoot: string,
 *     timeoutMs?: number,
 *     sleep?: (ms: number) => Promise<void>,
 *     now?: () => number,
 *   }) => Promise<{ ready: boolean, certPath?: string }>,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ waited: boolean, ready: boolean }>}
 */
export async function waitForProxyCaBeforeAttach({ config, env, stderr, stdout, waitForCaFn, timeoutMs }) {
  const stateRoot = defaultStateRoot(env)

  /** @type {PluginConfigInstance | undefined} */
  let centralGateway
  try {
    const centralPath = resolveCentralLayerPath({ stateRoot })
    if (centralPath) {
      const loaded = await loadConfigFile(centralPath, { allowUnknownKeys: true })
      if (loaded.ok) {
        centralGateway = (loaded.config.plugins ?? []).find(
          (p) => p.name === GATEWAY_PLUGIN
        )
      }
    }
  } catch {
    // An unreadable central layer proves nothing; the local config decides.
  }

  const governing = centralGateway
    ?? (config.plugins ?? []).find((p) => p.name === GATEWAY_PLUGIN)
  if (governing?.config?.proxy_mode !== true) {
    getLogger('walkthrough').info('walkthrough.proxy_ca_wait', {
      [Attr.COMPONENT]: 'walkthrough',
      [Attr.OPERATION]: 'walkthrough.proxy_ca_wait',
      outcome: 'skipped',
      reason: 'proxy_mode_off',
      exit_status: 'skipped',
    })
    return { waited: false, ready: false }
  }

  const waitFn = waitForCaFn ?? waitForLocalCa
  const startedAt = Date.now()
  const wait = () => waitFn({
    stateRoot,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  // Up to 15 seconds with nothing on screen otherwise.
  const caWait = stdout
    ? await withSpinner({ stdout, env, label: 'Waiting for the daemon to start…', quietWhenPlain: true }, wait)
    : await wait()
  const caFields = {
    [Attr.COMPONENT]: 'walkthrough',
    [Attr.OPERATION]: 'walkthrough.proxy_ca_wait',
    waited_ms: Date.now() - startedAt,
    governed_by: centralGateway ? 'central' : 'local',
  }
  if (caWait.ready) {
    getLogger('walkthrough').info('walkthrough.proxy_ca_wait', { ...caFields, outcome: 'ready', exit_status: 'ok' })
  } else {
    getLogger('walkthrough').warn('walkthrough.proxy_ca_wait', {
      ...caFields,
      outcome: 'timeout',
      error_kind: 'proxy_ca_not_minted',
      exit_status: 'degraded',
    })
    stderr.write(
      'warning: the daemon did not mint the proxy CA in time; clients may attach by ' +
      "base URL. Re-run 'hyp client attach <client>' once the daemon is up to switch them.\n"
    )
  }
  return { waited: true, ready: caWait.ready }
}

/**
 * Run the picker finale: daemon install, attach, client-asset install
 * (skills and subagents together, LLP 0138), daemon restart. Each step
 * emits its own span (`daemon.install`, `client.attach` (via the
 * adapter), `skills.install`).
 *
 * Exported for the wizard orchestrator (LLP 0135 #finale), which wraps
 * it with the team-pathway skips: `finale.skipDaemonInstall` skips only
 * the install step (the restart still runs so the just-written local
 * config takes effect), and `skipAttachClients` names picked clients the
 * join lane already attached.
 *
 * `checkBoundary` is that same caller's boundary check (LLP 0341
 * #dead-surface), threaded in because the finale is one *step* but
 * several acts, and the backfill consent question sits behind three of
 * them. A caller that has a consent surface to lose passes it; the
 * direct finale caller may omit it.
 *
 * @param {{
 *   finale: PickerFinaleActions,
 *   clientsPicked: string[],
 *   capabilities: CapabilityRegistry,
 *   clients?: ClientRegistry,
 *   sources?: { stopAll?: () => Promise<void> },
 *   skills?: { list(): { name: string, clients: string[], sourceDir: string }[] },
 *   agents?: { list(): { name: string, clients: string[], sourceFile: string }[] },
 *   failedPlugins?: string[],
 *   activations?: CommandActivationOutcome[],
 *   config: HypAwareV2Config,
 *   configPath: string,
 *   env: NodeJS.ProcessEnv,
 *   stdout: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   stderr: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   retentionDays: number,
 *   interactive: boolean,
 *   platform?: NodeJS.Platform,
 *   force?: boolean,
 *   stdin?: NodeJS.ReadableStream,
 *   backfill?: PickerBackfillRunner,
 *   backfillConsentPrompt?: AsyncBackfillConsentPrompt,
 *   checkBoundary?: () => Promise<boolean>,
 *   autoAccept?: boolean,
 *   skipAttachClients?: Set<string>,
 *   preflightRefused?: Set<string>,
 *   clientLabels?: Map<string, string>,
 *   installDaemonFn?: (options: DaemonInstallOptions) => Promise<DaemonInstallPlan>,
 *   daemonService?: {
 *     restartServiceDaemon: typeof restartServiceDaemonFn,
 *     serviceDaemonStatus: typeof serviceDaemonStatusFn,
 *   },
 *   waitForCaFn?: (args: {
 *     stateRoot: string,
 *     timeoutMs?: number,
 *     sleep?: (ms: number) => Promise<void>,
 *     now?: () => number,
 *   }) => Promise<{ ready: boolean, certPath?: string }>,
 * }} args
 * @returns {Promise<FinaleSummary>}
 */
export async function runPickerFinale(args) {
  const { finale, clientsPicked, capabilities, sources, skills, agents, config, configPath, env, stdout, stderr } = args
  // Platform seam, the one DispatchOptions/runInitWizard carry (#975 tests):
  // decides only which incomplete-daemon note is printed and whether a
  // restart is attempted; everything else runs on the real host.
  const platform = args.platform ?? process.platform
  const dryRun = finale.dryRun === true
  // Each act is reported in one line, by the names the user picked from
  // (LLP 0437 #finish).
  const label = (/** @type {string} */ client) => args.clientLabels?.get(client) ?? client
  // `?? ''`, not os.homedir(): '' is the "no home, stay inert" sentinel this
  // whole finale keys on - the materialize/prune guards, the attach probe,
  // and the conditional homeDir spreads below all read it as "write
  // nothing". Same seam as attachedAssetOptions in action_attach.js;
  // LLP 0300's homedir fallback is for read-side resolution, not here.
  const homeDir = env.HOME ?? ''
  const skipInstall = finale.skipDaemon === true || finale.skipDaemonInstall === true

  // The attach/start cutoff: backfill imports history strictly before
  // this instant so it never overlaps with live gateway capture, which
  // takes over once clients are attached and the daemon (re)starts below.
  const backfillUntil = new Date().toISOString()

  /** @type {FinaleSummary} */
  const summary = {
    daemonInstall: { skipped: skipInstall, dryRun },
    globalInstall: { skipped: true, installed: false },
    attach: [],
    skillsInstalled: [],
    agentsInstalled: [],
    daemonRestart: { skipped: true, dryRun, ok: false },
    backfill: [],
  }

  // A failed install must not take the finale steps that need no service
  // manager down with it. The config is already committed by the time the
  // finale starts, so attach, client assets and backfill still run and the
  // note names what is missing. The team pathway lands in the same place via
  // `skipDaemonInstall`, which only a join sets, leaving the local pathway to
  // run headlong into the throw (#1383).
  //
  // Reactive rather than a `platformIsSupported` gate: an absent service
  // manager is one of several ways `installDaemon` throws, and a
  // launchd/systemd failure on a supported platform strands the same steps
  // after the same config commit. All are caught, as three distinct classes:
  // `DaemonInstallError` for the platform `installDaemon` itself rejects,
  // which is every `DaemonInstallError` in `install.js` and nothing else,
  // `ServiceOpError` for what the platform installers raise: when no pid
  // appears (LLP 0317 D1), when the host refuses the plist/unit write, and
  // when the service manager cannot be spawned at all (no `systemctl` on a
  // container or a non-systemd distro), and
  // `GlobalInstallError` for the durable-bin upgrade npm refused, which every
  // `npx hypaware setup` first run passes through (#1386). Nothing wider: a
  // bug in this lane is not an install failure, so it still propagates, and
  // the span records the exception either way.
  //
  // Catching them is what puts the local pathway where the team pathway
  // already stands. `runDaemonInstall` turns every install failure into exit
  // 1, which the login lane reads as `daemon_incomplete` and carries on from
  // (#978), so a launchd failure has never ended a team run.
  // @ref LLP 0317#install-means-running [constrained-by]: a raise is an install that could not prove a pid, so the CA wait below is skipped with it
  let installFailed = false
  if (!skipInstall) {
    if (!dryRun) await stopFinaleStartedSources(sources)
    const installMod = await import('../daemon/install.js')
    await withSpan(
      'daemon.install',
      {
        [Attr.COMPONENT]: 'walkthrough',
        [Attr.OPERATION]: 'daemon.install',
        dry_run: dryRun,
        config_path: configPath,
        status: 'ok',
      },
      async (span) => {
        const binPath = finale.binPath ?? (process.argv[1] ?? '')
        /** @type {DaemonInstallOptions} */
        const options = {
          binPath,
          configPath,
          // The npx->durable global-bin upgrade now lives inside
          // installDaemon so every enrollment path inherits it; the
          // walkthrough only signals whether binPath came from an
          // explicit --bin and reads the result back off the plan.
          binExplicit: finale.binPath !== undefined,
          force: args.force,
          durableBin: { env, stdout, stderr, stdin: args.stdin, interactive: args.interactive },
          ...(homeDir ? { homeDir } : {}),
        }
        if (dryRun) {
          const plan = installMod.renderDaemonInstall(options)
          summary.daemonInstall = {
            skipped: false,
            dryRun: true,
            targetPath: plan.targetPath,
            plan: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (plan)),
          }
          if (span && typeof span.setAttribute === 'function') {
            span.setAttribute('target_path', plan.targetPath)
            span.setAttribute('bin_path', plan.binPath)
            span.setAttribute('platform', plan.platform)
          }
        } else {
          // Injectable so the open-gate finale path (install -> CA wait ->
          // attach) is testable at all: the real installDaemon refuses to
          // spawn a service manager under the test runner (LLP 0181).
          const installFn = args.installDaemonFn ?? installMod.installDaemon
          const plan = await installFn(options)
          summary.daemonInstall = {
            skipped: false,
            dryRun: false,
            targetPath: plan.targetPath,
          }
          const durable = plan.globalInstall
          if (durable) {
            summary.globalInstall = {
              skipped: durable.skipped,
              installed: durable.installed,
              binPath: durable.binPath,
              ...(durable.packageSpec ? { packageSpec: durable.packageSpec } : {}),
            }
          }
          if (span && typeof span.setAttribute === 'function') {
            span.setAttribute('target_path', plan.targetPath)
            span.setAttribute('bin_path', plan.binPath)
            span.setAttribute('platform', plan.platform)
            if (durable) {
              span.setAttribute('global_install_skipped', durable.skipped)
              span.setAttribute('global_install_installed', durable.installed)
            }
          }
        }
      },
      { component: 'walkthrough' }
    ).catch((err) => {
      // @ref LLP 0404#install-policy [implements]: no attach after refusing a fragile daemon path
      if (err instanceof DurableBinRequiredError) throw err
      const diagnosed = err instanceof ServiceOpError || err instanceof GlobalInstallError
      if (!diagnosed && !(err instanceof installMod.DaemonInstallError)) throw err
      installFailed = true
      summary.daemonInstall = { skipped: false, dryRun, failed: true }
      // The service manager's own diagnosis, which LLP 0317 #context is
      // written around: "bootstrapped the LaunchAgent but launchd never
      // started it - ask launchd itself: launchctl print <target>" is the one
      // string that tells a person what to do next, and printing only the
      // generic note would leave it on the span and nowhere they can read it.
      // Every class but `DaemonInstallError`, which says "unsupported
      // platform" and nothing the note does not already restate. An npm or
      // filesystem refusal names a path and a repair the note cannot know.
      if (diagnosed) stderr.write(`daemon install failed: ${err.message}\n`)
      // `hyp daemon install`, the note's remediation, exists on an `npx hypaware setup`
      // first run only if the global install landed. An npm refusal of that install is
      // exactly the case where it did not, and the message just printed already names
      // the runnable repair, so the note would only add a command that is not there
      // (#1395). The same class raised after the install succeeded does have a `hyp`,
      // so the flag decides rather than `instanceof`.
      const noHypOnPath = err instanceof GlobalInstallError && !err.globalBinInstalled
      if (!noHypOnPath) stderr.write(daemonIncompleteNote(platform))
    })
  }

  // The intrinsic registry is the superset of attachable clients: gateway
  // adapters delegate their registration into it, and an endpoint-free adapter
  // registers only there. Resolving through the gateway capability alone hid
  // every endpoint-free client from this lane - a solo pick skipped attach
  // outright, and a mixed pick reported the adapterless success that LLP 0115
  // means for a plugin with no runtime adapter at all.
  // @ref LLP 0306#endpoint-free-clients [implements]: the finale resolves adapters through the intrinsic registry, not the gateway capability
  /** @type {AiGatewayCapability | undefined} */
  const gateway = capabilities.has('hypaware.ai-gateway')
    ? capabilities.require('hyp-core/walkthrough', 'hypaware.ai-gateway', '^2.0.0')
    : undefined
  /** @param {string} name @returns {ClientRegistration | undefined} */
  const resolveAdapter = (name) => args.clients?.getClient(name) ?? gateway?.getClient(name)
  const anyAdapterPicked = clientsPicked.some((client) => resolveAdapter(client) !== undefined)
  // A plugin whose `activate()` threw is left in the registry with whatever
  // it registered before the throw, or with nothing. Neither is "this client
  // has no adapter by design", so the owner's outcome is read first. A caller
  // that passed no activations has said nothing about owners: that is
  // unknown, so the lane neither invents a failure nor records a success
  // beyond the reading it always had.
  const failedOwners = failedClientOwners(clientsPicked, args.activations)

  if (clientsPicked.length > 0 && (anyAdapterPicked || gateway || failedOwners.size > 0)) {
    // Skipped when no daemon was installed (the join lane restarts only
    // after attach, so no CA can appear before it) and on dry runs; the
    // wait-or-skip decision itself lives in the helper. Also skipped when no
    // gateway is active at all: there is no proxy CA to wait for.
    if (!dryRun && !skipInstall && !installFailed && gateway) {
      await waitForProxyCaBeforeAttach({
        config,
        env,
        stderr,
        stdout,
        ...(args.waitForCaFn ? { waitForCaFn: args.waitForCaFn } : {}),
      })
    }
    // A client the user detached stays detached through a reconfigure: the
    // carried-forward plugin entry keeps its `recording: false`, and only an
    // explicit `hyp client attach` turns it back on.
    // @ref LLP 0466#reattach-paths [implements]: setup never silently re-attaches a detached client
    const notRecording = await detachedClients(clientsPicked, config)
    for (const client of clientsPicked) {
      if (notRecording.has(client)) {
        summary.attach.push({ client, dryRun, ok: true, skipped: true, notRecording: true })
        logAttachOutcome(client, 'detached', dryRun)
        continue
      }
      if (args.skipAttachClients?.has(client)) {
        summary.attach.push({ client, dryRun, ok: true, skipped: true })
        logAttachOutcome(client, 'already_attached', dryRun)
        continue
      }
      const failedOwner = failedOwners.get(client)
      // Checked before the adapter lookup: a plugin that registered its
      // adapter and then threw is never attached through.
      // @ref LLP 0522#decision [implements]: a client whose owner threw is a failed attach, not an adapterless skip
      if (failedOwner) {
        reportFailedOwnerAttach({ client, owner: failedOwner, dryRun, stderr, summary })
        logAttachOutcome(client, 'owner_failed', dryRun)
        continue
      }
      // The preflight already said why and how to retry; attaching would
      // only repeat the refusal it predicted.
      // @ref LLP 0532#refusal [implements]: a refused client is not attached, and the rest of the run goes on
      if (args.preflightRefused?.has(client)) {
        summary.attach.push({ client, dryRun, ok: false })
        logAttachOutcome(client, 'preflight_refused', dryRun)
        continue
      }
      const adapter = resolveAdapter(client)
      if (!adapter) {
        // Not attachable, not failed: `contributes.client` also covers plugins
        // that own skill/agent dirs but deliberately register no runtime
        // adapter (Claude Desktop, LLP 0115#no-attach-on-join). Desktop's
        // scheduled transcript lane needs no attach or configure phase.
        // That reading holds only for an owner that activated: one that threw
        // was taken out above.
        // @ref LLP 0180#decision [implements]: an adapterless client contribution skips the attach lane as not applicable
        summary.attach.push({ client, dryRun, ok: true, noAdapter: true })
        logAttachOutcome(client, 'no_adapter', dryRun)
        continue
      }
      // The walkthrough attaches before the finale restarts the daemon, so the
      // gateway is usually not bound in this process yet. With no configured
      // `listen` the daemon's gateway will bind the fixed default, which is a
      // usable address where the old `:0` placeholder was not; a fallback boot
      // is corrected by the LLP 0086 drift re-attach on the next start.
      // @ref LLP 0114#fixed-default-port [implements]: an unpinned install attaches at the known default rather than a port nothing can bind
      let endpoint = configuredGatewayEndpoint(config) ?? DEFAULT_GATEWAY_ENDPOINT
      try {
        if (gateway) endpoint = gateway.localEndpoint()
      } catch {}
      // An endpoint-free adapter writes a managed file rather than pointing a
      // client at a bound port, so it is handed no endpoint at all, the same
      // way the reconciler's attach action calls it.
      const attachEndpoint = adapter.requiresEndpoint === false ? undefined : endpoint
      try {
        // The adapter's own report names files and capture modes; the
        // finale says the one thing the user acts on instead. A dry run
        // keeps the report: the files it would touch are what it is for.
        let report = ''
        await adapter.attach({
          ...(attachEndpoint ? { endpoint: attachEndpoint } : {}),
          config: {},
          stdout: dryRun ? stdout : { write: (/** @type {string} */ chunk) => { report += chunk; return true } },
          stderr,
          dryRun,
        })
        if (dryRun) {
          summary.attach.push({ client, dryRun, ok: true })
          logAttachOutcome(client, 'attached', dryRun)
        } else {
          // @ref LLP 0474#routes [implements]: a probe-less Ollama attach is a next-launch recipe, not a changed running client
          // @ref LLP 0548#onboarding: LangGraph setup must show the application callback recipe
          if (client === 'ollama' || client === 'langgraph') {
            stdout.write(report)
            summary.attach.push({ client, dryRun, ok: true })
            logAttachOutcome(client, 'attached', dryRun)
            continue
          }
          const outcome = attachReportOutcome(report)
          summary.attach.push({ client, dryRun, ok: outcome.applied })
          logAttachOutcome(client, outcome.applied ? 'attached' : 'not_applied', dryRun)
          const name = label(client)
          if (outcome.applied) {
            stdout.write(outcome.restart
              ? `✓ ${name} attached\n`
              : `✓ ${name} attached (restart open ${name} sessions to start recording)\n`)
          }
          for (const line of outcome.kept) stdout.write(`${line}\n`)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        stderr.write(`attach ${client} failed: ${message}\n`)
        summary.attach.push({ client, dryRun, ok: false })
        logAttachOutcome(client, 'attach_failed', dryRun, err)
      }
    }
  }

  const descriptorMap = clientsPicked.length > 0 && (skills || agents)
    ? await buildWalkthroughClientDescriptorMap()
    : new Map()
  // Skills and agents are part of the attach wiring a detach removed.
  const notRecordingAssets = await detachedClients(clientsPicked, config)
  const assetClients = clientsPicked.filter((client) => !notRecordingAssets.has(client))

  if (assetClients.length > 0 && (skills || agents)) {
    // Span name kept from when skills and agents were two steps: this is now
    // the one client-asset materialization, and it is what the release smoke
    // battery asserts on.
    // @ref LLP 0138#one-materializer [implements]: the finale materializes both
    //   kinds through the shared routine instead of two hand-rolled copy loops.
    await withSpan(
      'skills.install',
      {
        [Attr.COMPONENT]: 'walkthrough',
        [Attr.OPERATION]: 'skills.install',
        dry_run: dryRun,
        client_count: clientsPicked.length,
        status: 'ok',
      },
      async (span) => {
        // No `stdout` here on purpose: the materializer's per-copy line is the
        // right output for `hyp skills install`, where the copies are the
        // command's subject, but in the finale a dozen path lines bury the one
        // fact the step reports. One line goes out instead; the paths stay
        // available in the run summary and the span.
        //
        // Withholding the stream is exactly why the removals have to come back
        // as data. `pruneOneAsset` reports a deletion on stdout and nowhere
        // else, so this call site - the one with a human watching - was the one
        // that deleted a skill and said nothing, while the withheld candidates
        // it did *not* delete were visible on stderr.
        // @ref LLP 0219#automatic-not-gated [implements]: the finale counts its
        //   removals out loud rather than reporting them down a stream it withholds
        const { installed, pruned } = await materializeClientAssets({
          clients: assetClients,
          descriptors: descriptorMap,
          homeDir,
          stateRoot: clientAssetStateRoot(env, homeDir),
          ...(skills ? { skills } : {}),
          ...(agents ? { agents } : {}),
          // A boot with a broken plugin contributes a partial asset set; the
          // finale copies it, and removes nothing on the strength of it.
          ...(args.failedPlugins?.length ? { failedPlugins: args.failedPlugins } : {}),
          dryRun,
          stderr,
        })
        for (const line of clientAssetLines(installed, pruned, dryRun, label)) stdout.write(`${line}\n`)
        // Said here and not again in the scripted run summary, so one setup
        // prints it once.
        if (copiedClaudeSkills(installed)) stdout.write(`${CLAUDE_SKILL_RELOAD_HINT}\n`)
        for (const item of installed) {
          const entry = {
            name: item.name,
            client: item.client,
            dest: item.dest,
            dryRun: item.dryRun,
          }
          if (item.kind === 'skill') summary.skillsInstalled.push(entry)
          else summary.agentsInstalled.push(entry)
        }

        if (span && typeof span.setAttribute === 'function') {
          span.setAttribute('installed_count', installed.length)
        }
      },
      { component: 'walkthrough' }
    )
  }

  // Backfill: import each picked client's local history after the config
  // write and before the daemon (re)start that resumes live capture.
  // Runs independent of the daemon (`--no-daemon` still backfills, since
  // it is a local file import) and is bounded by the retention window and
  // the `backfillUntil` cutoff so it never double-counts live rows.
  await runFinaleBackfill({
    ...(args.backfill ? { backfill: args.backfill } : {}),
    ...(args.backfillConsentPrompt ? { backfillConsentPrompt: args.backfillConsentPrompt } : {}),
    ...(args.checkBoundary ? { checkBoundary: args.checkBoundary } : {}),
    ...(args.autoAccept ? { autoAccept: true } : {}),
    clientsPicked,
    interactive: args.interactive,
    dryRun,
    retentionDays: args.retentionDays,
    until: backfillUntil,
    ...(args.stdin ? { stdin: args.stdin } : {}),
    stdout,
    stderr,
    env,
    summary,
    label,
  })

  // Re-running the picker regenerates the config from the picks alone, so a
  // client the previous run attached and this run left unchecked keeps routing
  // through the gateway that no longer collects it. Nothing here undoes that:
  // the finale only attaches, and the reconciler's reverse lane covers only the
  // config-named org/central keys, never a wizard attach on the local layer.
  // Naming the stranded clients before the restart is what keeps the breakage
  // visible; the undo stays the user's to run.
  // @ref LLP 0185#warn-do-not-detach [implements]: the finale names what it left attached and stops there
  summary.attachedNotConfigured = await findAttachedNotConfiguredClients({
    clientsPicked,
    config,
    env,
    homeDir,
  })
  if (summary.attachedNotConfigured.length > 0) {
    writeAttachedNotConfiguredWarning({ clients: summary.attachedNotConfigured, stdout, dryRun })
  }

  // A failed install can withhold the restart the way the proxy-CA wait
  // above does: running it printed a `daemon restart failed:` line directly
  // under the note that had just said the install did not finish, two lines
  // for one fault (#1393). What decides that is not which failure it was but
  // whether anything is left running. An install that reached the service
  // manager can still leave a live daemon: a reinstall that raises partway
  // through has not necessarily stopped the process it was replacing. That
  // pid makes the restart run, so a `daemon restart failed:` line can follow
  // the install note here, one line per fault rather than two for one. The npx
  // durable-bin upgrade throws before either platform installer is called and
  // so says nothing about the service: on a machine that already had one,
  // gating on the failure alone left that daemon serving the config this run
  // had just replaced, privacy picks included (#1400). So the failed-install
  // branch asks the daemon rather than the error, and a pid is the answer, not
  // "loaded": a job the service manager still holds with no process behind it
  // is serving no config. The probe cannot break the finale in turn, degrading
  // to `{ loaded: false }` rather than raising (LLP 0017
  // #status-queries-never-raise). The dry-run branch keeps the plain gate: it
  // restarts nothing, so a plan that could not be rendered must not go on to
  // claim it would. A withheld restart keeps the summary's initial
  // `skipped: true` record, and `daemonInstall.failed` is where the run says
  // why.
  //
  // A platform with no service manager has nothing to restart either. A join
  // that ended `daemon_incomplete` skips the install rather than failing it,
  // so `installFailed` is false and the restart used to run straight into
  // `unsupported platform`, printing `daemon restart failed:` under the note
  // that had just said there is no background service to install (#1382).
  // @ref LLP 0317#install-means-running [constrained-by]: a pid, not "loaded", is what says a daemon is running
  if (!finale.skipDaemon && !finale.skipDaemonRestart && !dryRun) {
    const serviceOptions = { ...(homeDir ? { homeDir } : {}) }
    // The module load and the probe sit inside the `try` with the restart,
    // not ahead of it: by here the config is committed and the clients are
    // attached, so a throw out of this block would abandon a finished run
    // with no summary. The load is the reason it is not merely belt and
    // braces, because a join skips the install block above and this is its
    // first `daemon/install.js`.
    try {
      const service = args.daemonService ?? await import('../daemon/install.js')
      let restartable = platformIsSupported(platform) && !installFailed
      if (platformIsSupported(platform) && installFailed) {
        const status = await service.serviceDaemonStatus(serviceOptions)
        restartable = status.pid !== undefined
        // A probe that could not reach the service manager has no pid to give
        // whether or not a daemon is serving the old config, and the restart
        // would drive the same manager that just failed to answer. The restart
        // stays withheld, and the summary says why rather than reading as "no
        // daemon to restart" (#1406). No line is printed: the install failure
        // above already holds this fault's one diagnosis (#1393).
        // @ref LLP 0545#withheld [implements]: an unreachable service manager is recorded on the summary, not printed
        if (status.unreachable) {
          summary.daemonRestart = { skipped: true, dryRun: false, ok: false, withheld: 'service_manager_unreachable' }
        }
      }
      if (restartable) {
        await withSpinner({ stdout, env, label: 'Restarting the daemon…', quietWhenPlain: true }, () => service.restartServiceDaemon(serviceOptions))
        summary.daemonRestart = { skipped: false, dryRun: false, ok: true }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      stderr.write(`daemon restart failed: ${message}\n`)
      summary.daemonRestart = { skipped: false, dryRun: false, ok: false }
    }
  } else if (dryRun && !finale.skipDaemon && !finale.skipDaemonRestart && !installFailed) {
    summary.daemonRestart = { skipped: false, dryRun: true, ok: true }
    stdout.write(`(dry-run) Would restart the daemon\n`)
  }

  return summary
}

/**
 * The plugin names the org's central layer declares, read-only and
 * best-effort. A centrally named client is attached and reversed by the
 * reconciler, not by the wizard, so it must never be counted as stranded by
 * the local layer's picks. Any failure to read the layer degrades to "no
 * central plugins", which can only cost an extra warning, never a wrong undo.
 *
 * Deliberately *not* filtered by `enabled`, unlike the local set the caller
 * builds: what matters here is that the org named the plugin at all, because a
 * name is what makes the attach the reconciler's to reverse. Adding the filter
 * would hand the operator a detach for an org-owned client.
 *
 * @ref LLP 0185#scope [constrained-by]: a centrally named adapter is never counted stranded, whatever its enabled flag says
 * @ref LLP 0031#central-layer-is-sacrosanct [constrained-by]: the central layer is read here, never written or interpreted beyond its plugin names
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Set<string>>}
 */
async function readCentralPluginNames(env) {
  try {
    const { stateDir } = readObservabilityEnv(env)
    const centralPath = resolveCentralLayerPath({ stateRoot: stateDir })
    if (!centralPath) return new Set()
    const loaded = await loadConfigFile(centralPath, { allowUnknownKeys: true })
    if (!loaded.ok) return new Set()
    return new Set((loaded.config.plugins ?? []).map((entry) => entry.name))
  } catch {
    return new Set()
  }
}

/**
 * The clients this run leaves stranded: their settings still carry a HypAware
 * attach marker, they are not among this run's picks, and neither the config
 * the finale just wrote nor the org's central layer enables their adapter. The
 * marker is read through the same descriptor-driven probe `hyp status` uses, so
 * "still attached" means exactly what the status surface means by it.
 *
 * @param {{
 *   clientsPicked: string[],
 *   config: HypAwareV2Config,
 *   env: NodeJS.ProcessEnv,
 *   homeDir: string,
 * }} args
 * @returns {Promise<string[]>} stranded client names, in catalog order
 * @ref LLP 0045#part-3-reverse-runs-from-disk-the-marker-is-a-self-describing-undo-record [constrained-by]: the on-disk marker is the only evidence of a prior attach, so it is what the check reads
 */
export async function findAttachedNotConfiguredClients({ clientsPicked, config, env, homeDir }) {
  if (!homeDir) return []
  const picked = new Set(clientsPicked)
  // `enabled: false` is what `hyp status` reads as "not active" when it builds
  // the same set, and an entry left in the file with the switch off collects
  // exactly as little as an absent one. Reading it as configured here would
  // make the two surfaces disagree about the same config.
  // @ref LLP 0185#not-configured-means-not-active [implements]: a disabled plugin entry strands its client exactly as an absent one does
  const configured = new Set(
    (config.plugins ?? []).filter((entry) => entry.enabled !== false).map((entry) => entry.name)
  )
  for (const name of await readCentralPluginNames(env)) configured.add(name)

  const descriptors = await buildWalkthroughClientDescriptorMap()
  /** @type {string[]} */
  const stranded = []
  for (const [clientName, descriptor] of descriptors) {
    if (picked.has(clientName) || configured.has(descriptor.plugin)) continue
    if (!descriptor.attachProbe) continue
    const probe = await probeClientAttachFromDescriptor({ descriptor, homeDir, env })
    if (probe.attached) stranded.push(clientName)
  }
  return stranded
}

/**
 * Refuse a setup write that would leave a client attached through a proxy
 * the new config turns off.
 *
 * A machine set up before LLP 0262 can still have Claude attached by proxy
 * (its marker says `mode: "proxy"`), and no setup path composes `proxy_mode`
 * any more, so a from-scratch re-init under `--force` would quietly turn the
 * proxy off and capture would stop. The evidence is the client's own attach
 * marker, read through the probe `hyp status` uses; the config's
 * `proxy_mode` key proves nothing about what is attached. A refusal writes
 * nothing, names the client and the commands that fix it, and runs neither.
 *
 * Bounded: one settings-file read per client whose probe is a JSON marker
 * (the only marker that records a mode), and none at all for a fresh install,
 * a config that keeps the proxy on, or a centrally governed gateway.
 *
 * @ref LLP 0524#check [implements]: refuse only when a config exists, the new one turns the proxy off, central does not own the gateway, and a marker says proxy
 * @ref LLP 0524#unreadable [implements]: a settings file that cannot be read where it matters refuses rather than guesses, without quoting its contents
 * @param {{
 *   config: HypAwareV2Config,
 *   configPath: string,
 *   env: NodeJS.ProcessEnv,
 *   stderr: NodeJS.WritableStream | { write(chunk: string): unknown },
 * }} args
 * @returns {Promise<boolean>} true when the write may proceed
 */
export async function preflightLegacyProxyAttach({ config, configPath, env, stderr }) {
  try {
    await fs.access(configPath)
  } catch {
    return true
  }
  const gateway = (config.plugins ?? []).find((entry) => entry.name === GATEWAY_PLUGIN)
  if (gateway && gateway.enabled !== false && gateway.config?.proxy_mode === true) return true
  // @ref LLP 0524#central [implements]: a centrally named gateway is not the local write's to change, so there is nothing to refuse
  if ((await readCentralPluginNames(env)).has(GATEWAY_PLUGIN)) return true
  const homeDir = env.HOME ?? ''
  if (!homeDir) return true

  for (const [client, descriptor] of await buildWalkthroughClientDescriptorMap()) {
    if (descriptor.attachProbe?.format !== 'json' || !descriptor.attachProbe.marker_key) continue
    const probe = await probeClientAttachFromDescriptor({ descriptor, homeDir, env })
    /** @type {string | undefined} */
    let reason
    /** @type {string} */
    let message = ''
    if (probe.error) {
      reason = 'attach_state_unreadable'
      message =
        `cannot read ${client}'s settings${probe.settingsPath ? ` (${probe.settingsPath})` : ''} to check ` +
        `whether ${client} is still attached through the HypAware proxy, which this config turns off. ` +
        `Nothing was changed. Fix that file, or run 'hyp client detach ${client}', then run setup again.`
    } else if (probe.mode === 'proxy') {
      reason = 'legacy_proxy_attachment'
      message =
        `${client} is still attached through the HypAware proxy, and this config turns the proxy off, ` +
        `so ${client} would stop being captured. Nothing was changed. Move ${client} off the proxy ` +
        `with 'hyp client attach ${client}', or remove the attach with 'hyp client detach ${client}', ` +
        `then run setup again.`
    }
    if (!reason) continue
    stderr.write(`hyp setup: ${message}\n`)
    await withSpan(
      'wizard.pick.write_config',
      {
        [Attr.COMPONENT]: 'wizard',
        [Attr.OPERATION]: 'wizard.pick.write_config',
        config_path: configPath,
        status: 'aborted',
        hyp_reason: reason,
        hyp_client: client,
      },
      async () => {},
      { component: 'wizard' }
    )
    return false
  }
  return true
}

/**
 * Name the stranded clients and the one command that clears each. The wizard
 * says what it found and what to run; it does not run it, because rewriting a
 * client's settings is not something a menu confirm asked for.
 *
 * A dry run carries the same tag the rest of the finale uses: the clients
 * really are attached, but the config that strands them was not written.
 *
 * @param {{
 *   clients: string[],
 *   stdout: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   dryRun: boolean,
 * }} args
 */
function writeAttachedNotConfiguredWarning({ clients, stdout, dryRun }) {
  stdout.write('\n')
  stdout.write(`${dryRun ? '(dry-run) ' : ''}Still attached, no longer collected: ${clients.join(', ')}\n`)
  stdout.write('These tools still send their requests through the HypAware gateway,\n')
  stdout.write('but this setup no longer collects them, so their requests can start\n')
  stdout.write('failing. Point each one back at its provider with:\n')
  for (const client of clients) stdout.write(`  hyp client detach ${client}\n`)
}

/**
 * The closing repeat of the stranded-attach warning, for an entry point whose
 * finale is not the last thing it writes.
 *
 * The finale's own warning stays exactly where LLP 0185 put it, before the
 * daemon restart that is the point of no return. This is a second, compact
 * print for the caller that keeps writing afterwards: the wizard follows the
 * finale with a run summary, a first look that is roughly sixty lines of real
 * query output, and on the team path a privacy narration, none of which pause,
 * so on a real terminal the original warning is scrolled away by the time the
 * run ends. It matters most on a managed host, where the finale's print is the
 * only signal there is because `hyp status`'s mirror diagnostic is gated to
 * hosts with no central layer (LLP 0185 #status-backstop).
 *
 * Only a caller that printed something substantial in between calls this.
 *
 * @ref LLP 0230#repeat-at-the-end [implements]: the repeat belongs to the caller whose own output buried the first print
 * @param {{
 *   clients: string[],
 *   stdout: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   dryRun: boolean,
 * }} args
 */
export function writeAttachedNotConfiguredReminder({ clients, stdout, dryRun }) {
  stdout.write('\n')
  stdout.write(`${dryRun ? '(dry-run) ' : ''}Still attached, no longer collected: ${clients.join(', ')}\n`)
  stdout.write('Their requests can start failing until you run:\n')
  for (const client of clients) stdout.write(`  hyp client detach ${client}\n`)
}

/**
 * Run the onboarding backfill step. For each picked client that has a
 * registered backfill provider (intersection of `clientsPicked` and
 * `backfill.available`), import its local history into the query cache.
 *
 * Consent rules mirror the bead contract:
 *   - interactive (no pre-baked picks): prompt, defaulting to yes;
 *   - `--yes` / `--dry-run` (picks supplied): run automatically;
 *   - `--dry-run`: scan and report a plan but write nothing;
 *   - `--no-daemon`: still backfill (it is a local file import).
 *
 * Each provider's outcome is pushed onto `summary.backfill` and a
 * one-line status is written to stdout, except the skip forced by a
 * consent surface that died inside the finale: that one goes to stderr,
 * because stdout is the stream it is reporting the death of
 * (LLP 0341 #dead-surface). Wrapped in a `walkthrough.backfill` span so
 * the step is observable even when no provider runs.
 *
 * @param {{
 *   backfill?: PickerBackfillRunner,
 *   backfillConsentPrompt?: AsyncBackfillConsentPrompt,
 *   checkBoundary?: () => Promise<boolean>,
 *   autoAccept?: boolean,
 *   clientsPicked: string[],
 *   interactive: boolean,
 *   dryRun: boolean,
 *   retentionDays: number,
 *   until: string,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   stderr: NodeJS.WritableStream | { write(chunk: string): unknown },
 *   env: NodeJS.ProcessEnv,
 *   summary: FinaleSummary,
 *   label?: (client: string) => string,
 * }} args
 * @returns {Promise<void>}
 */
async function runFinaleBackfill(args) {
  const { backfill, clientsPicked, interactive, dryRun, retentionDays, until, stdout, stderr, env, summary } = args
  const label = args.label ?? ((/** @type {string} */ client) => client)
  if (!backfill) return
  const available = new Set(backfill.available)
  const providers = clientsPicked.filter((c) => available.has(c))
  if (providers.length === 0) return

  // A sweep-backed provider is never asked: the pick already enabled the
  // daemon sweep that imports its history on schedule (LLP 0170), so a
  // "skip for now" answer would promise a control the wizard does not
  // have. It gets a disclosure and its first import runs below instead.
  // @ref LLP 0180#decision [implements]: only non-sweep providers reach the consent question
  const sweeping = new Set(backfill.sweeping ?? [])
  const asked = providers.filter((p) => !sweeping.has(p))

  let consent = true
  let cancelled = false
  // Told apart from a decline because they leave the user in different
  // places: a decline was read and answered, while this one was never
  // asked and its own "skipped" line goes to the stream that just died.
  let surfaceDead = false
  // An express accept already said yes to the import (LLP 0201 #finale-import), so
  // it runs as a scripted run's does, with no question to open.
  if (interactive && !args.autoAccept && asked.length > 0) {
    // The last consent question in the run, and the only one inside the
    // finale: the install, the attach, and the asset copy above it have
    // each narrated first, so the surface can die between the caller's
    // pre-finale boundary and this line. Both default prompts answer an
    // unreadable question with yes (the select's cursor starts on "Yes";
    // the `[Y/n]` line reads EOF as the bare enter it advertised), and
    // what that yes buys is an import of the user's local transcript
    // history. A surface nobody can read declines it instead.
    // @ref LLP 0341#dead-surface [implements]: the backfill consent does not open on a dead surface, and a dead surface is a decline rather than the default it never printed
    if (args.checkBoundary && !(await args.checkBoundary())) {
      consent = false
      surfaceDead = true
    } else {
      const ask = args.backfillConsentPrompt ?? defaultBackfillConsentPromptFactory({
        ...(args.stdin ? { stdin: args.stdin } : {}),
        stdout,
        env,
      })
      try {
        consent = await ask({ providers: asked, retentionDays })
      } catch (err) {
        if (!isPromptCancelledError(err)) throw err
        cancelled = true
        consent = false
        summary.cancelled = true
      }
    }
  }

  await withSpan(
    'walkthrough.backfill',
    {
      [Attr.COMPONENT]: 'walkthrough',
      [Attr.OPERATION]: 'walkthrough.backfill',
      provider_count: providers.length,
      providers: providers.join(','),
      dry_run: dryRun,
      interactive,
      auto_accept: args.autoAccept === true,
      consent,
      consent_cancelled: cancelled,
      consent_surface_dead: surfaceDead,
      retention_days: retentionDays,
      until,
      ...(cancelled ? { exit_code: WALKTHROUGH_CANCEL_EXIT_CODE } : {}),
      status: cancelled ? 'cancelled' : 'ok',
    },
    async (span) => {
      // A cancel means "stop the wizard", not "skip the question", so it
      // takes the sweep-backed providers down with it; a decline skips
      // only what was actually asked.
      if (cancelled) {
        stdout.write('Import skipped.\n')
        return
      }
      // The one thing that outlives a run whose surface died inside the
      // finale: the import did not happen, and it names the one command
      // that does it rather than the whole wizard, which would re-run the
      // install and the attach to redo one import.
      // Said on stderr because stdout is the stream that just went, so
      // the decline's own line would be written into nothing - and
      // "declined" is not what happened anyway. It names `asked` rather
      // than every provider because a sweep-backed sibling still imports
      // a few lines below (LLP 0180), so a bare "the import was skipped"
      // would claim more than was skipped.
      //
      // Guarded, like the two cancel notices it is modelled on
      // (the wizard's post-finale cancel):
      // a terminal that took stdout with it can have taken stderr too,
      // and this arm's whole contract is to warn and let the finale
      // finish - a warning that cannot be written must not cost the run
      // the sweep import and the daemon restart that follow it.
      // @ref LLP 0341#warnings [implements]: a warn-and-continue arm guards its own warning write, so the contract holds for direct callers of the exported finale too
      // @ref LLP 0341#dead-surface [implements]: what outlives the run is attempted on the surviving stream, as the post-commit cancel already does
      if (surfaceDead) {
        try {
          stderr.write(
            `hyp setup: output closed - the local history import for ${asked.join(', ')} was skipped; ` +
            `run 'hyp backfill ${asked.join(' ')}' to import it\n`
          )
        } catch {
          // best-effort: whatever took stdout may have taken stderr too
        }
      } else if (!consent) {
        // Names what was declined, for the reason the dead-surface notice
        // above names it: a sweep-backed sibling imports a few lines below
        // whatever the answer was, so a bare "backfill: skipped" is
        // contradicted by the next line on screen. The manual path's own
        // decline line already names its client (`clients.js`).
        // @ref LLP 0391#decision [implements]: with the sweep announce line gone, the decline is what has to say whose import it covers
        stdout.write(`backfill ${asked.join(', ')}: skipped (declined)\n`)
      }
      const toRun = providers.filter((p) => consent || sweeping.has(p))
      // Guard each provider so one failure neither aborts sibling
      // providers nor the daemon (re)start that resumes live capture.
      // This matches the attach/restart resilience above.
      // No announce line for a sweep-backed provider: the spinner below
      // already says an import is running. Nothing else announces it: the
      // pick is the consent, and the picker row no longer states the import.
      // @ref LLP 0391#decision [implements]: the finale prints no sweep disclosure, so this loop treats sweep-backed and asked providers alike
      // @ref LLP 0627#no-history [constrained-by]: no picker row states the import, so the pick alone is the consent
      for (const provider of toRun) {
        try {
          // Importing local history reads and writes potentially
          // thousands of rows with no other output. Without this the
          // resolved consent frame is the last thing on screen, so a
          // multi-second import looks like the prompt is stuck. On a TTY
          // the announce line animates with elapsed time and clears when
          // the result line below replaces it; elsewhere it prints once.
          const startTag = dryRun ? '(dry-run) ' : ''
          const { status, onProgress } = importProgressStatus()
          const entry = await withSpinner(
            {
              stdout,
              env,
              label: `${startTag}Importing ${label(provider)} history…`,
              status,
            },
            () => backfill.run({ provider, dryRun, retentionDays, until, onProgress })
          )
          summary.backfill.push(entry)
          const tag = entry.dryRun ? '(dry-run) ' : ''
          // Only an import that wrote rows, failed, or could not run is news;
          // a zero means there was nothing to do, and the scan counts go to
          // the span.
          // @ref LLP 0437#finish [implements]: an import reports only what it imported or a failure
          // @ref LLP 0538#note [implements]: an import that could not run says so rather than reading as empty
          if (!entry.ok || (entry.note && entry.scanned === 0)) {
            stdout.write(`${tag}${label(provider)} import ${describeBackfillResult(entry)}\n`)
          } else if (entry.rowsWritten > 0) {
            const rows = entry.rowsWritten === 1 ? 'row' : 'rows'
            stdout.write(entry.dryRun
              ? `(dry-run) would import ${groupThousands(entry.rowsWritten)} ${rows} of ${label(provider)} history\n`
              : `✓ Imported ${groupThousands(entry.rowsWritten)} ${rows} of ${label(provider)} history\n`)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          // Guarded for the same reason the dead-surface notice above is,
          // and for the same callers: this arm exists so one provider's
          // failure costs neither its siblings nor the daemon restart, and
          // an unwritable warning must not cost them instead - nor drop
          // the failed entry the summary is still owed.
          // @ref LLP 0341#warnings [implements]: the per-provider warn-and-continue arm guards its own write too
          try {
            stderr.write(`backfill ${provider} failed: ${message}\n`)
          } catch {
            // best-effort: the provider failure is the news, not this line
          }
          summary.backfill.push({ provider, dryRun, ok: false, scanned: 0, rowsWritten: 0, skipped: 0 })
        }
      }
      if (span && typeof span.setAttribute === 'function') {
        span.setAttribute('providers_run', summary.backfill.length)
        span.setAttribute(
          'rows_written',
          summary.backfill.reduce((acc, r) => acc + r.rowsWritten, 0)
        )
      }
    },
    { component: 'walkthrough' }
  )
}

/**
 * One line for a finished import, shared with `hyp client attach`'s own
 * backfill report. Full counts only where they carry news: a failure, or a
 * run that wrote rows. A clean zero says so plainly instead of printing a
 * three-number scan report.
 *
 * The one zero that is still news is a nonzero scan that wrote nothing.
 * "no history on disk" and "history found and none of it imported" are
 * different faults with different fixes (a wrong path or an unreadable
 * home, against a projection or dedupe that swallowed every row), and on
 * this surface the scan count is the only thing that tells them apart, so
 * that arm keeps it. A nonzero `skipped` does not move a run out of that
 * arm: a skip is an item that yielded no rows, so the re-run whose every
 * item is already committed skips all of them, and an item that genuinely
 * failed fails its whole provider and lands on the failure arm above.
 *
 * A dry run writes nothing by construction, so its zero is not a fact
 * about the history on disk and must not be reported as one. It states
 * what the scan found and claims no import outcome.
 *
 * A run that scanned nothing because the importer could not run at all
 * (no `opencode` on PATH) carries the provider's note, and says that
 * instead, dry run or not: "nothing to import" would claim an empty history
 * nobody read.
 *
 * @param {{ ok: boolean, scanned: number, rowsWritten: number, skipped: number, dryRun?: boolean, note?: string }} entry
 * @returns {string}
 */
export function describeBackfillResult(entry) {
  if (!entry.ok) return `failed (scanned ${entry.scanned}, wrote ${entry.rowsWritten}, skipped ${entry.skipped})`
  if (entry.note && entry.scanned === 0) return `unavailable: ${entry.note}`
  if (entry.dryRun) return entry.scanned === 0 ? 'nothing to import' : `scanned ${entry.scanned}`
  if (entry.rowsWritten === 0) {
    return entry.scanned === 0 ? 'nothing to import' : `nothing new to import (scanned ${entry.scanned})`
  }
  const rows = entry.rowsWritten === 1 ? 'row' : 'rows'
  return `imported ${entry.rowsWritten} ${rows} (scanned ${entry.scanned}, skipped ${entry.skipped})`
}

/**
 * Init boots bundled plugins so it can discover clients and presets.
 * Some plugins bind listeners during activation; release those before
 * launchd starts the freshly installed daemon or the daemon can race
 * the init process for the same configured ports.
 *
 * @param {{ stopAll?: () => Promise<void> } | undefined} sources
 */
async function stopFinaleStartedSources(sources) {
  if (typeof sources?.stopAll !== 'function') return
  try {
    await sources.stopAll()
  } catch {
    // Best-effort. The dispatcher cleanup will make the same call on
    // command exit; this early stop is only to avoid daemon port races.
  }
}

/**
 * Default detector for the interactive picker: builds a catalog from
 * bundled plugins and runs the descriptor-driven `detectPickerSources`
 * (`@ref LLP 0130#picker-block [implements]`) against it in place of
 * the old hardcoded `detectClientSources` table. Detected ids are cast
 * to `PickerSource`; the descriptor-sourced picker table filters any
 * unrecognized id back out downstream, so a picker-only id the current
 * descriptors do not recognize is silently dropped rather than surfaced.
 *
 * @param {{ env: NodeJS.ProcessEnv }} opts
 * @returns {Promise<Set<PickerSource>>}
 */
export async function defaultPickerDetect(opts) {
  const bundled = await discoverBundledPlugins()
  const catalog = buildPluginCatalog([...bundled.loaded, ...bundled.excluded])
  const detected = await detectPickerSources(catalog, opts.env)
  return /** @type {Set<PickerSource>} */ (detected)
}

/**
 * The picker descriptors plus the `compose_with` riders, read in one
 * discovery pass. `composePickerConfig` needs both: the descriptors to fold
 * the picked rows, the riders to add the plugins that ride those picks
 * ([LLP 0213 #d1](../../../llp/0213-graph-plugin-always-active.decision.md)).
 * Discovery failure yields empty maps rather than blocking init, which
 * degrades to "no riders" instead of a config that cannot be written.
 *
 * The catalog is built from the excluded manifests too (config validation
 * and descriptor resolution both need them), but the riders are filtered
 * back down to the default-activated set: see {@link ridersInDefaultSet}.
 *
 * @returns {Promise<{ descriptors: Map<string, PickerDescriptor>, composeWith: Map<string, string[]> }>}
 */
export async function loadPickerCatalog() {
  try {
    const bundled = await discoverBundledPlugins()
    const catalog = buildPluginCatalog([...bundled.loaded, ...bundled.excluded])
    return {
      descriptors: orderPickerDescriptors(catalog.pickerDescriptors),
      composeWith: ridersInDefaultSet(catalog.composeWith ?? new Map()),
    }
  } catch {
    return { descriptors: new Map(), composeWith: new Map() }
  }
}

/**
 * Drop the riders that are excluded from default activation.
 *
 * `compose_with` composes a plugin with no pick and no prompt, so left
 * unfiltered it is a way around `V1_EXCLUDED_FROM_DEFAULT` - the boundary
 * that says a plugin activates only if someone asked for it by name. The
 * excluded set is not a display preference: `@hypaware/embedder-openai` is
 * out because enabling an API-backed embedder is the opt-in that lets
 * captured text leave the machine. A one-line manifest edit on any of them would
 * otherwise compose it into every gateway config.
 *
 * The filter reads `V1_EXCLUDED_FROM_DEFAULT` itself rather than a list of
 * loaded manifests handed in by the caller. That is deliberate: the riders
 * reach composition from three catalog sources (the wizard's own
 * `loadWizardCatalog`, an injected `opts.catalog`, and `loadPickerCatalog`'s
 * discovery), and only one of them has a `loaded` array to inject. A filter
 * that depends on what the caller passes is a filter one caller can skip,
 * which is how the first version of this guard came to protect the legacy
 * walkthrough while the shipped `hyp init` path routed around it.
 *
 * Filtering here rather than in `buildPluginCatalog` keeps the catalog a
 * faithful read of the manifests; it is composition, not cataloguing, that
 * the allowlist constrains.
 *
 * @param {Map<string, string[]>} composeWith
 * @returns {Map<string, string[]>}
 * @ref LLP 0213#d1 [constrained-by]: riding a pick is not a route around the explicit-opt-in boundary
 */
export function ridersInDefaultSet(composeWith) {
  /** @type {Map<string, string[]>} */
  const kept = new Map()
  for (const [rider, waitsFor] of composeWith) {
    if (V1_EXCLUDED_FROM_DEFAULT.has(rider)) continue
    kept.set(rider, waitsFor)
  }
  return kept
}

/**
 * The descriptors the interactive picker menu renders: everything except
 * the rows whose manifest marks them `hidden` (`@ref LLP 0202#hidden-rows`)
 * and the rows whose manifest `platforms` gate does not name the platform
 * we are running on.
 *
 * The gate does what `detect` cannot. A probe may only pre-check (LLP 0011
 * #autodetect-vs-default), and an unchecked box is still an offer, so a row
 * whose integration has no path on this operating system is withheld rather
 * than merely left unticked.
 *
 * Display is the ONLY thing this filters. A hidden row keeps every other
 * property of a picker source, and each one is load-bearing somewhere:
 * `hyp init --source raw-anthropic` still composes it, `configuredPickerSources`
 * still reads it back off a config that collects it, and - the one that
 * bites hardest if the row is deleted outright rather than hidden - its id
 * still reaches `datasetOwnedSourceIdsFromCatalog`, which folds picker
 * descriptors into the dataset-owner map that arms the export seam's
 * unattributed-row withholding (LLP 0192 #fail-closed). Drop the
 * descriptors and `ai_gateway_messages` gets an empty owner list, which
 * both withhold rules read as "never withhold": a privacy guard turned off
 * by what looks like a UI cleanup.
 *
 * @ref LLP 0368#display-only [implements]: the platform gate filters this menu and nothing else, so a gated row keeps its `--source`, read-back, and dataset-owner identity
 * @param {Iterable<PickerDescriptor>} descriptors
 * @param {string} [platform] defaults to the running `process.platform`
 * @returns {PickerDescriptor[]}
 */
export function visiblePickerDescriptors(descriptors, platform = process.platform) {
  return [...descriptors].filter((d) => {
    if (d.hidden === true) return false
    return d.platforms === undefined || d.platforms.includes(platform)
  })
}

/**
 * Sort picker descriptors into `PICKER_DISPLAY_ORDER`, keeping any
 * unlisted id after the known ones in catalog order (Array.prototype.sort
 * is stable). Returns a fresh insertion-ordered map so both the prompt
 * option list and `composePickerConfig`'s fold iterate the same order.
 *
 * @param {Map<string, PickerDescriptor>} descriptors
 * @returns {Map<string, PickerDescriptor>}
 */
export function orderPickerDescriptors(descriptors) {
  const rank = (/** @type {string} */ id) => {
    const i = PICKER_DISPLAY_ORDER.indexOf(id)
    return i === -1 ? PICKER_DISPLAY_ORDER.length : i
  }
  const ordered = [...descriptors.values()].sort((a, b) => rank(a.id) - rank(b.id))
  return new Map(ordered.map((d) => [d.id, d]))
}


/**
 * Map each picked client to the owning plugin whose `activate()` threw, read
 * from the boot's own activation results: the owner is the plugin whose
 * manifest contributes that client name. Built once per finale, and only over
 * the picked names, so the cost is one pass over the activated plugins.
 *
 * A client no failed owner claims is absent from the map. That covers a
 * healthy owner, a caller that passed no activations, and an owner that never
 * reached activation (dep-graph elimination, profile withholding): none of
 * those is a thrown `activate()`, and the attach lane keeps its existing
 * reading for them.
 *
 * @param {string[]} clientsPicked
 * @param {CommandActivationOutcome[] | undefined} activations
 * @returns {Map<string, { plugin: string, errorKind: string }>}
 */
function failedClientOwners(clientsPicked, activations) {
  /** @type {Map<string, { plugin: string, errorKind: string }>} */
  const failed = new Map()
  if (!activations || clientsPicked.length === 0) return failed
  const picked = new Set(clientsPicked)
  for (const outcome of activations) {
    if (outcome.ok) continue
    const client = outcome.plugin.manifest.contributes?.client?.name
    if (typeof client !== 'string' || !picked.has(client) || failed.has(client)) continue
    failed.set(client, {
      plugin: outcome.plugin.manifest.name,
      // Printed and logged, so only a kind the loader assigned itself.
      errorKind: loaderActivationKind(outcome.errorKind),
    })
  }
  return failed
}

/**
 * The setup finale's attach decision for one client, one line each, so a
 * customer's onboarding can be read back from the log: which clients were
 * attached, and for each one that was not, which existing path skipped or
 * failed it. A failure logs the error's class and code, never its message,
 * which can quote a settings file.
 *
 * @param {string} client
 * @param {'detached' | 'already_attached' | 'owner_failed' | 'preflight_refused' | 'no_adapter' | 'attached' | 'not_applied' | 'attach_failed'} reason
 * @param {boolean} dryRun
 * @param {unknown} [err]
 */
function logAttachOutcome(client, reason, dryRun, err) {
  const failed = reason === 'owner_failed' || reason === 'preflight_refused' || reason === 'not_applied' || reason === 'attach_failed'
  const code = /** @type {{ code?: unknown }} */ (err ?? {}).code
  const attrs = {
    [Attr.COMPONENT]: 'walkthrough',
    [Attr.OPERATION]: 'client.attach',
    [Attr.STATUS]: failed ? 'failed' : 'ok',
    hyp_client: client,
    reason,
    dry_run: dryRun,
    ...(err !== undefined
      ? { [Attr.ERROR_KIND]: typeof code === 'string' ? code : err instanceof Error ? err.name : 'unknown' }
      : {}),
  }
  const log = getLogger('walkthrough')
  if (failed) log.warn('walkthrough.attach_outcome', attrs)
  else log.info('walkthrough.attach_outcome', attrs)
}

/**
 * Record and say that a picked client was not attached because its owning
 * plugin did not activate. The line names the client, the plugin, and the
 * error kind, then the repair: `hyp status` shows why the plugin failed, and
 * `hyp client attach` attaches the client once it loads. The thrown message
 * itself is never printed or logged: it is plugin text and may carry anything.
 *
 * @param {{
 *   client: string,
 *   owner: { plugin: string, errorKind: string },
 *   dryRun: boolean,
 *   stderr: { write(chunk: string): unknown },
 *   summary: FinaleSummary,
 * }} args
 */
function reportFailedOwnerAttach({ client, owner, dryRun, stderr, summary }) {
  summary.attach.push({
    client,
    dryRun,
    ok: false,
    activationFailed: true,
    plugin: owner.plugin,
    errorKind: owner.errorKind,
  })
  getLogger('walkthrough').warn('walkthrough.attach_owner_not_active', {
    [Attr.COMPONENT]: 'walkthrough',
    [Attr.OPERATION]: 'client.attach',
    [Attr.PLUGIN]: owner.plugin,
    [Attr.ERROR_KIND]: owner.errorKind,
    [Attr.STATUS]: 'failed',
    hyp_client: client,
    dry_run: dryRun,
  })
  stderr.write(
    `${dryRun ? '(dry-run) ' : ''}attach ${client} failed: plugin ${owner.plugin} did not activate (${owner.errorKind}). ` +
      `Run 'hyp status' to see why, then 'hyp client attach ${client}' once it loads.\n`
  )
}
/**
 * Derive the finale's client list from the picked rows: a picked source
 * is a client pick iff its row's owning plugin contributes a client, and
 * the finale then works in that client's name. Replaces the hardcoded
 * claude/codex pair whose staleness dropped a picked OpenClaw from the
 * attach lane (LLP 0177); a future adapter joins the finale by declaring
 * `contributes.client`, with no edit here.
 *
 * @param {string[]} sources  picked picker source ids
 * @param {Map<string, PickerDescriptor>} pickerDescriptors
 * @param {Map<string, ClientDescriptor>} clientDescriptors
 * @returns {string[]}
 * @ref LLP 0177 [implements]: the picker enabled OpenClaw and left it unattached, because
 *   this list was a hardcode the manifest could not reach
 * @ref LLP 0180#decision [implements]: derivation from client contributions, not enumeration
 */
export function derivePickedClients(sources, pickerDescriptors, clientDescriptors) {
  /** @type {Set<string>} */
  const pickedPlugins = new Set()
  for (const id of sources) {
    const row = pickerDescriptors.get(id)
    if (row) pickedPlugins.add(row.plugin)
  }
  /** @type {string[]} */
  const clients = []
  for (const descriptor of clientDescriptors.values()) {
    if (pickedPlugins.has(descriptor.plugin)) clients.push(descriptor.name)
  }
  return clients
}

/**
 * @returns {Promise<Map<string, ClientDescriptor>>}
 */
export async function buildWalkthroughClientDescriptorMap() {
  /** @type {Map<string, ClientDescriptor>} */
  const map = new Map()
  try {
    const bundled = await discoverBundledPlugins()
    const catalog = buildPluginCatalog([...bundled.loaded, ...bundled.excluded])
    for (const [clientName, descriptor] of catalog.clientDescriptors) {
      map.set(clientName, descriptor)
    }
  } catch { /* discovery failure → empty map */ }
  return map
}

/**
 * One line naming the clients that got skills (and agents), and one per
 * client naming how many retired ones were taken off the machine. The
 * install counts are left out: they describe our packaging, not anything
 * the user chose. The removals keep their count, since the materializer's
 * own stream is withheld here and a deletion must still be said.
 *
 * @ref LLP 0219#automatic-not-gated [implements]: the finale counts its removals out loud rather than reporting them down a stream it withholds
 * @param {ClientAssetInstall[]} installed
 * @param {ClientAssetRemoval[]} pruned
 * @param {boolean} dryRun
 * @param {(client: string) => string} label
 * @returns {string[]}
 */
function clientAssetLines(installed, pruned, dryRun, label) {
  /** @type {string[]} */
  const lines = []
  if (installed.length > 0) {
    const clients = [...new Set(installed.map((i) => label(i.client)))]
    const what = installed.some((i) => i.kind === 'agent') ? 'skills and agents' : 'skills'
    lines.push(`${dryRun ? '(dry-run) would install' : '✓ Installed'} ${what} for ${joinNames(clients)}`)
  }
  /** @type {Map<string, { skills: number, agents: number }>} */
  const removed = new Map()
  for (const item of pruned) {
    let entry = removed.get(item.client)
    if (!entry) removed.set(item.client, (entry = { skills: 0, agents: 0 }))
    if (item.kind === 'skill') entry.skills += 1
    else entry.agents += 1
  }
  for (const [client, entry] of removed) {
    const gone = []
    if (entry.skills > 0) gone.push(plural(entry.skills, 'retired skill'))
    if (entry.agents > 0) gone.push(plural(entry.agents, 'retired agent'))
    lines.push(`${dryRun ? '(dry-run) would remove' : 'Removed'} ${gone.join(' and ')} for ${label(client)}`)
  }
  return lines
}

/**
 * @param {number} count
 * @param {string} noun
 * @returns {string}
 */
function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * What the finale keeps from an adapter's attach report, which it otherwise
 * withholds. The adapter contract returns nothing, so the report is the only
 * signal: a line opening with `!` at column 0 says the attach did not apply,
 * an indented `!` line is a warning on one that did, and a line opening with
 * `restart` is the adapter's own next step, which replaces the finale's
 * generic one. Those lines are kept verbatim; the rest (paths, settings
 * values) stays withheld.
 *
 * @param {string} report
 * @returns {{ applied: boolean, restart: boolean, kept: string[] }}
 */
export function attachReportOutcome(report) {
  let applied = true
  let restart = false
  /** @type {string[]} */
  const kept = []
  for (const line of report.split('\n')) {
    const text = line.trim()
    if (text.startsWith('!')) {
      if (line.startsWith('!')) applied = false
      kept.push(line)
    } else if (/^restart\b/i.test(text)) {
      restart = true
      kept.push(line)
    }
  }
  return { applied, restart, kept }
}
