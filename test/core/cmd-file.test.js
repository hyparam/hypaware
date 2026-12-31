// @ts-check

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { cmdFileSpawnPlan, isCmdFile } from '../../src/core/util/cmd_file.js'

test('isCmdFile names exactly what only cmd.exe can run', () => {
  assert.equal(isCmdFile('C:\\apps\\claude.CMD'), true)
  assert.equal(isCmdFile('C:\\apps\\claude.cmd'), true)
  assert.equal(isCmdFile('C:\\apps\\legacy.BAT'), true)
  assert.equal(isCmdFile('C:\\apps\\claude.EXE'), false)
  assert.equal(isCmdFile('C:\\apps\\claude.exe'), false)
  assert.equal(isCmdFile('/usr/local/bin/claude'), false)
  assert.equal(isCmdFile('claude'), false)
  // Windows drops trailing dots and spaces, so cmd.exe still runs these.
  assert.equal(isCmdFile('C:\\apps\\claude.cmd.'), true)
  assert.equal(isCmdFile('C:\\apps\\claude.bat . '), true)
  assert.equal(isCmdFile('C:\\apps\\claude.cmdx'), false)
})

test('cmdFileSpawnPlan hands ComSpec one quoted line under /d /e:on /v:off /s /c, Node quoting off', () => {
  const plan = cmdFileSpawnPlan('C:\\apps\\claude.cmd', ['hello world'], { ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' })
  assert.equal(plan.command, 'C:\\WINDOWS\\system32\\cmd.exe')
  // Extensions on for the `%cd:~,%` trick, delayed expansion off so
  // `!NAME!` stays text whatever the registry says.
  assert.deepEqual(plan.args.slice(0, 5), ['/d', '/e:on', '/v:off', '/s', '/c'])
  assert.equal(plan.args[5], '""C:\\apps\\claude.cmd" "hello world""')
  assert.deepEqual(plan.options, { windowsVerbatimArguments: true })
  // An env without ComSpec falls back to the calling process's own, and a
  // bare name is left for cmd.exe to resolve over PATH and PATHEXT.
  const bare = cmdFileSpawnPlan('opencode', ['export', 'ses_1'], {})
  assert.equal(bare.command, process.env.ComSpec ?? 'cmd.exe')
  assert.match(bare.args[5], /^""opencode" /)
})

test('an argument is quoted, inner quotes doubled, so both cmd parses keep it in one quoted run', () => {
  const plan = cmdFileSpawnPlan('c.cmd', ['amp & echo pwned | x > y', 'say "hi"', 'a\\"b', 'ends\\'], {})
  // No caret escaping: a script's `%*` or `"%~1"` re-parse would see a
  // spent caret's metacharacter bare. The quotes hold in both parses.
  assert.equal(plan.args[5], '""c.cmd" "amp & echo pwned | x > y" "say ""hi""" "a\\\\""b" "ends\\\\""')
  assert.doesNotMatch(plan.args[5], /\^/)
})

test('a percent sign never forms a variable, quoted or caret-escaped', () => {
  const plan = cmdFileSpawnPlan('c.cmd', ['pct %PATH% and 50% done'], {})
  // Each `%` is followed by an empty `%cd:~,%` substring, which breaks
  // `%NAME%` even where an environment defines `NAME^`.
  assert.equal(plan.args[5], '""c.cmd" "pct %%cd:~,%PATH%%cd:~,% and 50%%cd:~,% done""')
})

test('a quote or a line break in the command itself is refused', () => {
  assert.throws(() => cmdFileSpawnPlan('c".cmd', [], {}), /quote or a line break/)
  assert.throws(() => cmdFileSpawnPlan('c\n.cmd', [], {}), /quote or a line break/)
})

test('a line break collapses to a space: cmd ends a command at one, quoted or not', () => {
  const plan = cmdFileSpawnPlan('c.cmd', ['line one\nline two\r\nline three'], {})
  assert.doesNotMatch(plan.args[5], /[\r\n]/)
  assert.match(plan.args[5], /"line one line two line three"/)
})

test('a NUL byte is refused outright, never truncated where an attacker chose', () => {
  assert.throws(() => cmdFileSpawnPlan('c.cmd', ['before\0after'], {}), /NUL/)
  assert.throws(() => cmdFileSpawnPlan('c\0.cmd', [], {}), /NUL/)
})

// The escaping contract is only real against cmd.exe itself: an npm-style
// shim re-expands `%*` into a fresh batch parse, the layer where a missed
// escape turns into expansion or execution.
test('the escaped line survives an npm-style shim byte for byte, and injects nothing', {
  skip: process.platform !== 'win32' && 'drives a real cmd.exe, so win32 only',
}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-cmd-file-'))
  try {
    const captureJs = path.join(dir, 'capture.cjs')
    await fs.writeFile(captureJs, "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))\n")
    // A space in the shim's own path, and `%*` re-expanded, as npm writes it.
    const shim = path.join(dir, 'fake client.cmd')
    const argvFile = path.join(dir, 'argv.json')
    await fs.writeFile(shim, `@ECHO OFF\r\n"${process.execPath}" "${captureJs}" "${argvFile}" %*\r\n`)
    const cases = [
      'plain',
      'has spaces and  double  spaces',
      'ends with backslash\\',
      'quote " in the middle',
      'backslash-quote \\" pair',
      'pct %PATH% and %USERNAME% and 50% done',
      'pct %PATH^% caret-suffixed name',
      'bang !PATH! delayed',
      'amp & echo pwned > pwned.txt',
      'pipe | findstr x && echo also',
      'caret ^ and ^^ carets',
      'parens (a) and ,;= separators',
      'star * and ? glob',
      'Question: which sessions touched auth? (50% & "done")',
    ]
    const plan = cmdFileSpawnPlan(shim, cases)
    const code = await new Promise((resolve, reject) => {
      const child = spawn(plan.command, plan.args, { ...plan.options, stdio: 'ignore' })
      child.on('error', reject)
      child.on('close', resolve)
    })
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(await fs.readFile(argvFile, 'utf8')), cases)
    // The injection probe stayed text: nothing executed the `>` redirect.
    await assert.rejects(fs.access(path.join(dir, 'pwned.txt')))
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})
