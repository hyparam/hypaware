// @ts-check

// The LLP status guard (scripts/check-llp-status.js): a document's status is
// one of six words, a design or plan does not build on a Draft, and nothing
// outside llp/ cites a Draft. The baseline excuses what was already wrong and
// may only shrink.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { BASELINE_PATH, STATUSES, applyBaseline, findViolations, statusOf } from '../../scripts/check-llp-status.js'

const SCRIPT = fileURLToPath(new URL('../../scripts/check-llp-status.js', import.meta.url))

// The fixtures build their citations from two halves, so this file never
// carries a citation of its own for the guard, or any other reference checker,
// to read.
/** @param {string} number */
const cite = number => `// ${'@'}ref LLP ${number}: fixture`

/**
 * @param {string} number
 * @param {string} type
 * @param {string | null} status
 * @param {string} [body]
 */
function doc(number, type, status, body = '') {
  const header = status === null ? '' : `**Status:** ${status}\n`
  return { number, file: `llp/${number}-fixture.${type}.md`, type, status, text: `# LLP ${number}: Fixture\n\n**Type:** ${type}\n${header}\n${body}\n` }
}

test('the status is read from the header, not from prose further down', () => {
  assert.equal(statusOf('# LLP 0001: A\n\n**Type:** spec\n**Status:** Accepted\n'), 'Accepted')
  assert.equal(statusOf('# LLP 0001: A\n\n**Status:** Accepted; pending merge  \n'), 'Accepted; pending merge')
  assert.equal(statusOf(`# LLP 0001: A\n\n${'x'.repeat(3000)}\n**Status:** Draft\n`), null)
  assert.equal(statusOf('# LLP 0001: A\n'), null)
})

test('only the six status words pass, with nothing after them', () => {
  const documents = [
    ...STATUSES.map((status, i) => doc(`000${i + 1}`, 'spec', status)),
    doc('0010', 'plan', 'Implemented'),
    doc('0011', 'spec', 'Accepted; pending merge'),
    doc('0012', 'spec', null),
  ]
  const found = findViolations(documents, []).filter(violation => violation.rule === 'status-word')
  assert.deepEqual(found.map(violation => violation.number), ['0010', '0011', '0012'])
})

test('a design or plan may not build on a Draft document', () => {
  const documents = [
    doc('0001', 'issue', 'Draft'),
    doc('0002', 'issue', 'Accepted'),
    doc('0003', 'design', 'Draft', `${cite('0001')}\n${cite('0002')}\n${cite('0003')}`),
    doc('0004', 'plan', 'Accepted', cite('0003')),
    doc('0005', 'decision', 'Draft', cite('0001')),
    doc('0006', 'design', 'Superseded', cite('0001')),
  ]
  const found = findViolations(documents, []).filter(violation => violation.rule === 'built-on-draft')
  assert.deepEqual(found.map(({ number, by }) => `${number} <- ${by}`), [
    '0001 <- llp/0003-fixture.design.md:6',
    '0003 <- llp/0004-fixture.plan.md:6',
  ])
})

test('nothing outside llp/ may cite a Draft document', () => {
  const documents = [doc('0001', 'decision', 'Draft'), doc('0002', 'decision', 'Active'), doc('0003', 'plan', 'Accepted')]
  const sources = [{ file: 'src/a.js', text: `const a = 1\n${cite('0001')}\n${cite('0002')}\n${cite('0003')}\n${cite('0999')}\n` }]
  const found = findViolations(documents, sources)
  assert.deepEqual(found, [{ rule: 'code-cites-draft', number: '0001', file: 'llp/0001-fixture.decision.md', by: 'src/a.js:2' }])
})

test('the baseline excuses listed documents and names the entries with nothing left to excuse', () => {
  const documents = [doc('0001', 'decision', 'Draft'), doc('0002', 'decision', 'Draft'), doc('0003', 'decision', 'Active')]
  const sources = [{ file: 'src/a.js', text: `${cite('0001')}\n${cite('0002')}\n${cite('0003')}\n` }]
  const { failures, excused, stale } = applyBaseline(findViolations(documents, sources), ['0001', '0003'])
  assert.deepEqual(failures.map(violation => violation.number), ['0002'])
  assert.deepEqual(excused.map(violation => violation.number), ['0001'])
  assert.deepEqual(stale, ['0003'])
})

/**
 * A checkout on disk: one Draft decision that code cites, one Active decision.
 *
 * @param {string[]} baseline
 * @returns {string}
 */
function checkout(baseline) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llp-status-'))
  fs.mkdirSync(path.join(root, 'llp', 'reviews'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'llp', '0001-draft.decision.md'), doc('0001', 'decision', 'Draft').text)
  fs.writeFileSync(path.join(root, 'llp', '0002-active.decision.md'), doc('0002', 'decision', 'Active').text)
  fs.writeFileSync(path.join(root, 'llp', 'reviews', '0001-note.review.md'), 'A review note carries no status line.\n')
  fs.writeFileSync(path.join(root, 'src', 'a.js'), `${cite('0001')}\n${cite('0002')}\n`)
  fs.writeFileSync(path.join(root, BASELINE_PATH), `${JSON.stringify({ note: 'fixture', documents: baseline }, null, 2)}\n`)
  return root
}

/**
 * @param {string} root
 * @param {string[]} [args]
 */
function run(root, args = []) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' })
}

/**
 * @param {string} root
 * @param {string[]} args
 */
function git(root, args) {
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' })
}

test('the command fails on a new problem, passes once it is excused or fixed, and prunes what is fixed', () => {
  const root = checkout([])
  try {
    const failing = run(root)
    assert.equal(failing.status, 1)
    assert.match(failing.stderr, /llp\/0001-draft\.decision\.md says Draft, but code or docs outside llp\/ cite it:\n {2}src\/a\.js:1/)

    fs.writeFileSync(path.join(root, BASELINE_PATH), `${JSON.stringify({ note: 'fixture', documents: ['0001'] })}\n`)
    assert.equal(run(root).status, 0)

    fs.writeFileSync(path.join(root, 'llp', '0001-draft.decision.md'), doc('0001', 'decision', 'Active').text)
    const stale = run(root)
    assert.equal(stale.status, 1)
    assert.match(stale.stderr, /still lists 0001, which no longer break a rule/)

    assert.equal(run(root, ['--prune']).status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, BASELINE_PATH), 'utf8')), { note: 'fixture', documents: [] })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--write-baseline lists what breaks a rule today, for the change that introduces the guard', () => {
  const root = checkout([])
  try {
    fs.rmSync(path.join(root, BASELINE_PATH))
    assert.equal(run(root, ['--write-baseline']).status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, BASELINE_PATH), 'utf8')).documents, ['0001'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the baseline may not gain an entry the base does not have', () => {
  const root = checkout([])
  try {
    git(root, ['init', '-q'])
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'base'])
    fs.writeFileSync(path.join(root, BASELINE_PATH), `${JSON.stringify({ note: 'fixture', documents: ['0001'] })}\n`)
    assert.equal(run(root).status, 0, 'without a base to compare, the excused document passes')
    const grown = run(root, ['--base', 'HEAD'])
    assert.equal(grown.status, 1)
    assert.match(grown.stderr, /lists 0001, which the base does not/)
    const unknownBase = run(root, ['--base', 'no-such-rev'])
    assert.equal(unknownBase.status, 0, 'a base git cannot read does not redden the check')
    assert.equal(run(root, ['--base', '']).status, 0, 'an event with no base to name passes an empty one')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
