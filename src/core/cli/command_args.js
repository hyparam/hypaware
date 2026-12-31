// @ts-check

import { parseCommandArgv } from './verb_codec.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { CoreCommandArgSpec } from '../../../src/core/cli/types.js'
 */

/**
 * The states a recommendation can be marked with, spelled as the server's
 * recommendation-status RFC spells them. A copy so a typo is refused at the
 * gate before bytes move; the server stays the owner of the vocabulary.
 *
 * @ref LLP 0461#states-are-the-servers [constrained-by]: the CLI repeats the server's states, it does not define them
 */
export const RECOMMENDATION_STATES = ['open', 'in_progress', 'applied', 'dismissed']

export const NOTICE_CLIENTS = ['claude', 'codex', 'pi', 'opencode']

/**
 * One argument-validation contract for the core command set.
 *
 * Before this module a command either declared a schema and rejected
 * unknown input, or hand-read the two tokens it cared about and dropped
 * the rest, so `hyp daemon status --jsn` printed the human table and
 * exited 0 while `hyp sink maintain --jsn` exited 2. A script cannot tell
 * those apart, and around destructive commands the quiet reading is the
 * dangerous one.
 *
 * Each entry below is the whole surface of one command: the schema its
 * parser enforces AND the usage line the registry advertises, so the two
 * are the same authored object rather than two strings kept in step by
 * hand. `core_commands.js` reads `usage` from here.
 *
 * @type {Record<string, CoreCommandArgSpec>}
 * @ref LLP 0293#usage-agreement [implements]: usage line and parser schema are one declaration, so neither can advertise a flag the other rejects
 */
export const CORE_COMMAND_ARGS = {
  'telemetry': {
    usage: 'hyp telemetry [status|preview|off|enable local|enable organization]',
    schema: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'preview', 'off', 'enable'] }, destination: { type: 'string', enum: ['local', 'organization'] } }, positional: ['action', 'destination'] },
  },
  'version': {
    usage: 'hyp version',
    schema: { type: 'object', properties: {} },
  },
  'update': {
    usage: 'hyp update',
    schema: { type: 'object', properties: {} },
  },
  'entrypoint': {
    usage: 'hyp entrypoint [show|claim|release] [--node <path>] [--owner <label>] [--config <path>] [--force] [--json]',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'claim', 'release'] },
        node: { type: 'string' },
        owner: { type: 'string' },
        config: { type: 'string' },
        force: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      positional: ['action'],
    },
  },
  'status': {
    usage: 'hyp status [--verbose] [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false }, verbose: { type: 'boolean', default: false } } },
  },
  'client notice': {
    usage: 'hyp client notice <on|off> [client]',
    schema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['on', 'off'] },
        client: { type: 'string', enum: NOTICE_CLIENTS },
      },
      required: ['mode'],
      positional: ['mode', 'client'],
    },
  },
  'client status': {
    usage: 'hyp client status [client] [--json]',
    schema: {
      type: 'object',
      properties: {
        client: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      positional: ['client'],
    },
  },
  'ask': {
    usage: 'hyp ask ["question"]',
    schema: {
      type: 'object',
      properties: {
        question: { type: 'string', greedy: true },
      },
      positional: ['question'],
    },
  },
  'usage': {
    usage: 'hyp usage [--page] [instructions]',
    schema: {
      type: 'object',
      properties: {
        page: { type: 'boolean', default: false },
        instructions: { type: 'string' },
      },
      positional: ['instructions'],
    },
  },
  'backfill list': {
    usage: 'hyp backfill list [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false } } },
  },
  'bitbucket connect': {
    usage: 'hyp bitbucket connect [--email <address>]',
    schema: { type: 'object', properties: { email: { type: 'string' } } },
  },
  'github connect': {
    usage: 'hyp github connect [--no-browser]',
    schema: { type: 'object', properties: { 'no-browser': { type: 'boolean' } } },
  },
  'linear connect': {
    usage: 'hyp linear connect [--no-browser] [--team <key-or-uuid> ...]',
    schema: { type: 'object', properties: { 'no-browser': { type: 'boolean' }, team: { type: 'array', items: { type: 'string' } } } },
  },
  'daemon status': {
    usage: 'hyp daemon status [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false } } },
  },
  'daemon start': {
    usage: 'hyp daemon start',
    schema: { type: 'object', properties: {} },
  },
  'daemon stop': {
    usage: 'hyp daemon stop',
    schema: { type: 'object', properties: {} },
  },
  'daemon restart': {
    usage: 'hyp daemon restart [--processing]',
    schema: { type: 'object', properties: { processing: { type: 'boolean', default: false } } },
  },
  'daemon uninstall': {
    usage: 'hyp daemon uninstall',
    schema: { type: 'object', properties: {} },
  },
  'plugin list': {
    usage: 'hyp plugin list [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false } } },
  },
  'plugin info': {
    usage: 'hyp plugin info <plugin>',
    schema: {
      type: 'object',
      properties: { plugin: { type: 'string' } },
      positional: ['plugin'],
      required: ['plugin'],
    },
  },
  'plugin outdated': {
    usage: 'hyp plugin outdated [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false } } },
  },
  'plugin remove': {
    usage: 'hyp plugin remove <plugin>',
    schema: {
      type: 'object',
      properties: { plugin: { type: 'string' } },
      positional: ['plugin'],
      required: ['plugin'],
    },
  },
  'query schema': {
    usage: 'hyp query schema <dataset> [--format <fmt>] [--json] [--output <file>] [--remote [<target>] [--org <label|*>]]',
    schema: {
      type: 'object',
      properties: {
        dataset: { type: 'string' },
        format: { type: 'string', enum: ['table', 'json', 'jsonl', 'markdown'], default: 'table' },
        json: { type: 'boolean', default: false },
        output: { type: 'string' },
        remote: { type: 'string' },
        org: { type: 'string' },
      },
      positional: ['dataset'],
      required: ['dataset'],
    },
  },
  'cache status': {
    usage: 'hyp cache status',
    schema: { type: 'object', properties: {} },
  },
  'cache refresh': {
    usage: 'hyp cache refresh [dataset]',
    schema: {
      type: 'object',
      properties: { dataset: { type: 'string' } },
      positional: ['dataset'],
    },
  },
  'remote add': {
    usage: 'hyp remote add <name> <url>',
    schema: {
      type: 'object',
      properties: { name: { type: 'string' }, url: { type: 'string' } },
      positional: ['name', 'url'],
      required: ['name', 'url'],
    },
  },
  'remote list': {
    usage: 'hyp remote list [--json]',
    schema: { type: 'object', properties: { json: { type: 'boolean', default: false } } },
  },
  'remote remove': {
    usage: 'hyp remote remove <name>',
    schema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      positional: ['name'],
      required: ['name'],
    },
  },
  'remote login': {
    // `<name>` in the old line, but a bare `hyp remote login` signs in to
    // the default target (LLP 0062 #bare-remote), so the target is optional.
    usage: 'hyp remote login [name] [--token-file <path>] [--org <org>] [--host <label>] [--browser] [--no-browser] [--no-forward] [--no-daemon] [--force]',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        'token-file': { type: 'string' },
        org: { type: 'string' },
        host: { type: 'string' },
        browser: { type: 'boolean', default: false },
        'no-browser': { type: 'boolean', default: false },
        'no-forward': { type: 'boolean', default: false },
        'no-daemon': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
      },
      positional: ['name'],
    },
  },
  'remote mint': {
    // Bare `hyp remote mint` mints against the default target, the same
    // resolution as bare `remote login` (LLP 0062 #bare-remote).
    usage: 'hyp remote mint [name] [--scope query] [--label <label>] [--expires-days <n>]',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        // `query` is a CLI word, not a server scope: it selects the agent
        // token mint, whose scope is the session's own.
        scope: { type: 'string', enum: ['query'] },
        label: { type: 'string' },
        // The expiry bound is declared here, not re-checked in the runner: the
        // schema is the whole surface of the command, so a bad value fails at
        // the gate with the usage line like every other argument error.
        // @ref LLP 0494#cli-mint [implements]: no schema default, so the runner can tell a given --expires-days from none; the enrollment branch applies its own 365 days and the agent mint sends nothing
        'expires-days': { type: 'integer', minimum: 1 },
      },
      positional: ['name'],
    },
  },
  'remote tokens': {
    usage: 'hyp remote tokens [name] [--json]',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      positional: ['name'],
    },
  },
  'remote tokens revoke': {
    usage: 'hyp remote tokens revoke <jti> [--remote <name>]',
    schema: {
      type: 'object',
      properties: {
        jti: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['jti'],
      required: ['jti'],
    },
  },
  'report generate': {
    usage: 'hyp report generate [instructions]',
    schema: {
      type: 'object',
      properties: { instructions: { type: 'string' } },
      positional: ['instructions'],
    },
  },
  'report save': {
    usage: 'hyp report save <dir> [--keep]',
    schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        // The default moves: the folder the skill drafted in the caller's
        // directory is the clutter the store exists to end. `--keep` leaves it.
        keep: { type: 'boolean', default: false },
      },
      positional: ['source'],
    },
  },
  'report publish': {
    usage: 'hyp report publish <file-or-dir-or-saved-name> --kind <kind> --period <period> [--title <title>] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        kind: { type: 'string' },
        period: { type: 'string' },
        title: { type: 'string' },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['source'],
    },
  },
  'recommendation publish': {
    usage: 'hyp recommendation publish <file.md> [--title <title>] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        title: { type: 'string' },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['source'],
    },
  },
  'report list': {
    usage: 'hyp report list [--local] [--kind <kind>] [--period <period>] [--limit <n>] [--before <publishedAt>] [--recommendations] [--status <state,...>] [--org <org>] [--json] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        // Saved reports only, no remote read. The remote's selectors and
        // filters have no local meaning, so the handler refuses them together.
        local: { type: 'boolean', default: false },
        kind: { type: 'string' },
        period: { type: 'string' },
        limit: { type: 'string' },
        before: { type: 'string' },
        // The flat form: the recommendations themselves, across reports. A
        // status filter implies it, since only that route joins status.
        recommendations: { type: 'boolean', default: false },
        status: { type: 'array', items: { type: 'string', enum: RECOMMENDATION_STATES } },
        org: { type: 'string' },
        json: { type: 'boolean', default: false },
        remote: { type: 'string' },
      },
    },
  },
  'recommendation mark': {
    usage: 'hyp recommendation mark <id> <open|in_progress|applied|dismissed> [--reason <text>] [--link <url>]... [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        state: { type: 'string', enum: RECOMMENDATION_STATES },
        reason: { type: 'string' },
        // Repeatable; the codec also splits one value on commas, so a URL
        // that carries a literal comma must percent-encode it.
        link: { type: 'array', items: { type: 'string' } },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['id', 'state'],
    },
  },
  'recommendation list': {
    usage: 'hyp recommendation list [--status <state,...>] [--standalone] [--kind <kind>] [--period <period>] [--limit <n>] [--before <publishedAt>] [--org <org>] [--json] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        status: { type: 'array', items: { type: 'string', enum: RECOMMENDATION_STATES } },
        // Only the ones published on their own, with no report around them.
        standalone: { type: 'boolean', default: false },
        // Report properties: with either, only recommendations inside
        // matching reports are listed.
        kind: { type: 'string' },
        period: { type: 'string' },
        limit: { type: 'string' },
        before: { type: 'string' },
        org: { type: 'string' },
        json: { type: 'boolean', default: false },
        remote: { type: 'string' },
      },
    },
  },
  'recommendation get': {
    usage: 'hyp recommendation get <id> [--output <file>] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        output: { type: 'string' },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['id'],
    },
  },
  'recommendation delete': {
    usage: 'hyp recommendation delete <id> [--yes] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        yes: { type: 'boolean', default: false },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['id'],
    },
  },
  'insight get': {
    usage: 'hyp insight get <id> [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['id'],
    },
  },
  'insight mark': {
    usage: 'hyp insight mark <id> <open|fixed|dismissed> [--reason <text>] [--link <url>]... [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        state: { type: 'string', enum: ['open', 'fixed', 'dismissed'] },
        reason: { type: 'string' },
        // Repeatable; a URL with a literal comma must percent-encode it, as in `recommendation mark`.
        link: { type: 'array', items: { type: 'string' } },
        remote: { type: 'string' },
      },
      positional: ['id', 'state'],
    },
  },
  'report get': {
    usage: 'hyp report get <kind> <period> <id> [path] | <rec-id> [--output <file>] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        period: { type: 'string' },
        id: { type: 'string' },
        // One artifact path, but a shell splits nothing here: the greedy
        // array keeps every trailing token so `runReportGet` can rebuild
        // the '/'-separated suffix exactly as it did before.
        path: { type: 'array', items: { type: 'string' }, greedy: true },
        output: { type: 'string' },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['kind', 'period', 'id', 'path'],
    },
  },
  'fix': {
    usage: 'hyp fix [id] [--kind <kind>] [--period <period>] [--limit <n>] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        // The picker's filters, the listing's own: they narrow which reports
        // the recommendations are drawn from when no id is given.
        kind: { type: 'string' },
        period: { type: 'string' },
        limit: { type: 'string' },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['id'],
    },
  },
  'report delete': {
    usage: 'hyp report delete <kind> <period> <id> | <rec-id> [--yes] [--org <org>] [--remote <target>]',
    schema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        period: { type: 'string' },
        id: { type: 'string' },
        yes: { type: 'boolean', default: false },
        org: { type: 'string' },
        remote: { type: 'string' },
      },
      positional: ['kind', 'period', 'id'],
    },
  },
}

/**
 * The usage line registered for a core command, read from the one place
 * it is authored.
 *
 * @param {string} name
 * @returns {string}
 */
export function coreUsage(name) {
  const spec = CORE_COMMAND_ARGS[name]
  if (!spec) throw new Error(`no argument spec for core command '${name}'`)
  return spec.usage
}

/**
 * Parse a core command's argv against its declared spec, reporting the
 * refusal itself: an unknown flag (long or short), an unexpected positional,
 * or a missing required one is a usage error (exit 2) on stderr, never a
 * quiet fall-through. A non-leading `--help` prints usage on stdout and exits 0
 * (a leading one never reaches the command; dispatch renders registry
 * help for it).
 *
 * @param {string} name registered command name, e.g. `daemon status`
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {{ ok: true, params: Record<string, unknown> } | { ok: false, code: number }}
 * @ref LLP 0293#one-contract [implements]: one refusal, written once, so a misspelled flag cannot mean exit 2 on one command and a different output mode on the next
 */
export function parseCoreCommandArgv(name, argv, ctx) {
  const spec = CORE_COMMAND_ARGS[name]
  if (!spec) throw new Error(`no argument spec for core command '${name}'`)
  const parsed = parseCommandArgv(argv, spec.schema, {
    ...(spec.aliases ? { aliases: spec.aliases } : {}),
    // A short flag no alias claims is a typo, not a value: without this
    // `hyp query refresh -f` reads '-f' as the dataset name and exits 1, and
    // `hyp report get k p id -o out.html` fetches the artifact 'out.html'.
    strictShortFlags: true,
  })
  if ('help' in parsed) {
    ctx.stdout.write(`usage: ${spec.usage}\n`)
    return { ok: false, code: 0 }
  }
  if (!parsed.ok) {
    ctx.stderr.write(`hyp ${name}: ${parsed.error}\n`)
    ctx.stderr.write(`usage: ${spec.usage}\n`)
    return { ok: false, code: 2 }
  }
  return { ok: true, params: parsed.params }
}

/**
 * The refusal a bundled `hyp setup <preset>` owes for argv it cannot honor:
 * a setup choice its fixed plugin list never reads (`--client`, `--source`,
 * `--export`, `--retention-days`, `--bin`), `--from-file`, or a positional.
 * Each would otherwise be dropped while the preset reports a successful
 * write (#2468). The preset calls this before any write or backup. It is not
 * applied in `runInit`, because a third-party preset may honor these and
 * reads its own argv.
 *
 * @param {string[]} argv the argv after the preset name
 * @param {string} preset
 * @returns {string | null} the stderr line, or null when nothing is refused
 */
export function presetUnhonoredArgError(argv, preset) {
  for (const token of argv) {
    if (/^--from-file(=|$)/.test(token)) {
      return `hyp setup: --from-file is not supported with preset '${preset}'; run hyp setup --from-file <path> without a preset name`
    }
    if (/^--(client|source|export|retention-days|bin)(=|$)/.test(token)) {
      return `hyp setup: ${token.split('=')[0]} is not supported with preset '${preset}'; run hyp setup --yes without a preset name to set it`
    }
    if (!token.startsWith('-')) return `hyp setup: unexpected argument '${token}' after preset '${preset}'`
  }
  return null
}
