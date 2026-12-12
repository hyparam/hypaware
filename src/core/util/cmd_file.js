// @ts-check

// Launching a `.cmd`/`.bat` target on win32.
//
// Node refuses to spawn a command script directly (EINVAL, the
// CVE-2024-27980 fix): a script only runs through cmd.exe, and cmd.exe has
// no argv - it re-parses the command line as text, twice for a script,
// because the script's own `%*` is read again as batch text. The spawns
// that already go through a shell on win32 (`global_install.js`,
// `self_update.js`) may do so because they pass only fixed bare tokens;
// the launchers this module serves carry free text - `hyp ask`'s framed
// question, `hyp fix`'s server-fetched recommendation title - so
// the line is escaped here instead, the way cross-spawn 7.1.0 escapes a
// batch file's line, and handed to `ComSpec /d /e:on /v:off /s /c` with
// `windowsVerbatimArguments` so Node
// adds no quoting of its own on top.
//
// @ref LLP 0581#decision [implements]: the one escaped cmd.exe transport for .cmd client launches

/**
 * A trailing run of dots and spaces, which Windows drops from a file name:
 * cmd.exe runs `claude.cmd. ` as `claude.cmd` (the CVE-2024-36138 shape).
 */
const TRAILING_DOTS_AND_SPACES = /[. ]+$/

/**
 * Is this a target only cmd.exe can run?
 *
 * @param {string} file
 */
export function isCmdFile(file) {
  return /\.(cmd|bat)$/i.test(String(file).replace(TRAILING_DOTS_AND_SPACES, ''))
}

/**
 * `%NAME%` expands inside double quotes and after a caret alike (a caret
 * only moves the lookup to `NAME^`, which an environment can define), so
 * each `%` becomes `%%cd:~,%`: an empty substring of the `%cd%` dynamic
 * variable sits between the percent and anything after it, and the
 * expansion never forms. Needs command extensions, which the plan turns on
 * with `/e:on`.
 *
 * @param {string} text
 */
function escapePercent(text) {
  return text.replace(/%/g, '%%cd:~,%')
}

/**
 * One argument, escaped to survive cmd.exe's double parse of a script's
 * command line.
 *
 * A script reads its arguments as `%*` or `"%~1"`, so cmd parses them a
 * second time after the first parse has already spent any caret, and a
 * caret-escaped metacharacter comes back bare there. Quoting holds in both
 * parses instead: the argument is wrapped in double quotes by the MSVCRT
 * rules the script's eventual interpreter reads (backslashes double only
 * before a quote and at the end), with each inner quote written as `""`
 * so cmd's quote state stays balanced and every metacharacter stays inside
 * a quoted run. This is the cross-spawn 7.1.0 fix for CVE-2026-137199, the
 * same approach Rust took after BatBadBut (CVE-2024-24576).
 *
 * A line break cannot be carried at all: cmd ends a command at it, quoted
 * or not, and the script's `%*` re-parse ends a batch line there too, so
 * what follows one would run rather than be passed. Each run of them is
 * collapsed to a single space - the launch prompts this module exists for
 * read the same to the client either way - rather than refused, which
 * would leave every multi-line prompt unlaunchable.
 *
 * @param {string} arg
 */
function escapeCmdArgument(arg) {
  const text = String(arg).replace(/[\r\n]+/g, ' ')
  let quoted = '"'
  let backslashes = 0
  for (const char of text) {
    if (char === '\\') {
      backslashes += 1
      continue
    }
    quoted += char === '"'
      ? '\\'.repeat(backslashes * 2) + '""'
      : '\\'.repeat(backslashes) + char
    backslashes = 0
  }
  return escapePercent(`${quoted}${'\\'.repeat(backslashes * 2)}"`)
}

/**
 * How to spawn `binPath` with `args` through cmd.exe: the command to start,
 * the argv to hand it, and the spawn options that keep Node from quoting
 * the line a second time. `binPath` may be a bare name - cmd.exe resolves
 * it over PATH and PATHEXT exactly as a typed command - or an absolute
 * script path; it is quoted, with `%` neutralized, and a quote or a line
 * break in it is refused, since no command name can carry either.
 *
 * `/e:on` keeps command extensions on for the `%cd:~,%` trick even where
 * the registry turns them off, and `/v:off` keeps `!NAME!` from expanding
 * where the registry turns delayed expansion on.
 *
 * A NUL byte is refused outright: no Windows command line can carry one,
 * and truncating at it would launch the client on a prompt silently cut
 * where an attacker chose.
 *
 * @param {string} binPath
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env] where ComSpec is read from; the calling
 *   process's own environment backs an env that does not carry it
 * @returns {{ command: string, args: string[], options: { windowsVerbatimArguments: true } }}
 */
export function cmdFileSpawnPlan(binPath, args, env = process.env) {
  for (const arg of [binPath, ...args]) {
    if (arg.includes('\0')) throw new Error('cannot launch through cmd.exe: an argument carries a NUL byte')
  }
  if (/["\r\n]/.test(binPath)) throw new Error('cannot launch through cmd.exe: the command carries a quote or a line break')
  const line = [`"${escapePercent(String(binPath))}"`, ...args.map(escapeCmdArgument)].join(' ')
  return {
    command: env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  }
}
