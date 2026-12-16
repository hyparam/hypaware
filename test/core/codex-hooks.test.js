// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { codexHooksPath, installCodexNoticeHook, removeCodexNoticeHook } from '../../src/core/config/codex_hooks.js'
import { detachClientFromDisk } from '../../src/core/config/client_detach_disk.js'

const COMMAND = '/opt/hyp/bin/hypaware.js codex-hook classify-cwd'
const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'hyp-codex-hooks-'))
/** @param {string} file */
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))

test('the Codex notice hook installs once, keeps the user\'s hooks, and detaches cleanly', async () => {
  const root = await temp()
  try {
    const hooksPath = codexHooksPath(path.join(root, 'config.toml'))
    assert.equal(hooksPath, path.join(root, 'hooks.json'))

    // Fresh install creates the file; a second attach is byte-idempotent, so
    // Codex's per-command trust is not invalidated by re-attaching.
    assert.equal((await installCodexNoticeHook({ hooksPath, command: COMMAND })).changed, true)
    const first = await fs.readFile(hooksPath, 'utf8')
    assert.equal((await installCodexNoticeHook({ hooksPath, command: COMMAND })).changed, false)
    assert.equal(await fs.readFile(hooksPath, 'utf8'), first)
    assert.deepEqual(JSON.parse(first).hooks.SessionStart, [{ hooks: [{ type: 'command', command: COMMAND, timeout: 10 }] }])

    // A moved binary replaces the handler instead of stacking a second one.
    await installCodexNoticeHook({ hooksPath, command: COMMAND.replace('/opt/hyp', '/usr/local') })
    assert.equal((await readJson(hooksPath)).hooks.SessionStart.length, 1)

    // Removing the last thing in a file we created removes the file.
    assert.equal((await removeCodexNoticeHook({ hooksPath })).changed, true)
    await assert.rejects(fs.stat(hooksPath), { code: 'ENOENT' })
    assert.equal((await removeCodexNoticeHook({ hooksPath })).changed, false)

    // The user's own hooks, on our event and others, survive both directions.
    const mine = { hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-hook' }] }],
      SessionStart: [{ matcher: 'startup', hooks: [
        { type: 'command', command: 'my-start' },
        { type: 'command', command: 'echo "codex-hook classify-cwd"' },
        { type: 'command', command: COMMAND + ' && my-start' },
      ] }],
    } }
    await fs.writeFile(hooksPath, JSON.stringify(mine))
    await installCodexNoticeHook({ hooksPath, command: "'/opt/my hyp/bin/hypaware.js' codex-hook classify-cwd" })
    const merged = await readJson(hooksPath)
    assert.deepEqual(merged.hooks.UserPromptSubmit, mine.hooks.UserPromptSubmit)
    assert.equal(merged.hooks.SessionStart.length, 2)
    assert.deepEqual(merged.hooks.SessionStart[0], mine.hooks.SessionStart[0])
    await removeCodexNoticeHook({ hooksPath })
    assert.deepEqual(await readJson(hooksPath), mine)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('a hooks.json this code cannot understand is left exactly as it was', async () => {
  const root = await temp()
  try {
    const hooksPath = path.join(root, 'hooks.json')
    for (const body of ['not json', '[]', '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
      await fs.writeFile(hooksPath, body)
      const result = await installCodexNoticeHook({ hooksPath, command: COMMAND })
      assert.equal(result.changed, false)
      assert.ok(result.skipped)
      assert.equal((await removeCodexNoticeHook({ hooksPath })).changed, false)
      assert.equal(await fs.readFile(hooksPath, 'utf8'), body)
    }
    // Dry run reports the change without writing.
    await fs.rm(hooksPath)
    assert.equal((await installCodexNoticeHook({ hooksPath, command: COMMAND, dryRun: true })).changed, true)
    await assert.rejects(fs.stat(hooksPath), { code: 'ENOENT' })
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('the shared disk detach removes the Codex notice hook even with no managed config block', async () => {
  const root = await temp()
  try {
    await fs.mkdir(path.join(root, '.codex'))
    const configPath = path.join(root, '.codex', 'config.toml')
    await fs.writeFile(configPath, 'model = "gpt-5"\n')
    const hooksPath = codexHooksPath(configPath)
    await installCodexNoticeHook({ hooksPath, command: COMMAND })
    const descriptor = /** @type {any} */ ({ name: 'codex', attachProbe: { format: 'toml', settings_file: '.codex/config.toml', marker_header: '# BEGIN hypaware codex provider' } })
    const result = await detachClientFromDisk({ descriptor, homeDir: root, env: {} })
    assert.equal(result.changed, true)
    await assert.rejects(fs.stat(hooksPath), { code: 'ENOENT' })
    assert.match(await fs.readFile(configPath, 'utf8'), /^model = "gpt-5"\n/)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
