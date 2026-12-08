// @ts-check

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  claudeSessionContextFile,
  claudeTranscriptPathForSession,
  claudeTranscriptPaths,
  computeSessionForkFingerprint,
  forkAncestorIds,
  forkAncestorIdsOfUuids,
  readTranscriptHeadUuids,
  transcriptCarriesNear,
} from '../../src/core/claude/transcript_fingerprint.js'
import {
  SessionIgnoreSet,
  hasSessionForkFingerprint,
  loadSessionForkFingerprints,
  sessionIgnoreLoadError,
  writeSessionForkFingerprint,
} from '../../src/core/control/session_ignore_store.js'

/**
 * The store and transcript half of issue #1891. A fork mints a new session id
 * over a copy of the conversation, so an opt-out keyed on the id alone covers
 * none of it. The fingerprint is the first lines a session wrote ITSELF: a copy
 * of it carries them, the session it was copied from does not.
 *
 * @ref LLP 0637#fingerprint [tests]: own directory, removed with the marker,
 * own lines on the active chain, direction-aware match
 */

const OLD = '2026-01-01T00:00:00.000Z'

test('fingerprints live in their own directory; the marker store loads as before and still refuses a stray file', () => {
  const root = tempRoot()
  try {
    const set = new SessionIgnoreSet(root)
    set.add('session-A')
    assert.equal(writeSessionForkFingerprint(root, 'session-A', print([uuidAt(1)], [uuidAt(2)], 0)), true)
    assert.deepEqual(fs.readdirSync(path.join(root, 'session-ignores')), [markerNameFor('session-A')])
    assert.deepEqual(fs.readdirSync(path.join(root, 'session-fork-fingerprints')), [markerNameFor('session-A')])

    const reloaded = new SessionIgnoreSet(root)
    assert.equal(sessionIgnoreLoadError(reloaded), undefined)
    assert.deepEqual([...reloaded], ['session-A'])

    fs.writeFileSync(path.join(root, 'session-ignores', 'stray.txt'), 'x')
    assert.notEqual(sessionIgnoreLoadError(new SessionIgnoreSet(root)), undefined, 'any other filename is still corruption')
  } finally { cleanup(root) }
})

test('unignore removes the marker and the fingerprint', () => {
  const root = tempRoot()
  try {
    const set = new SessionIgnoreSet(root)
    set.add('session-A')
    writeSessionForkFingerprint(root, 'session-A', print([uuidAt(1)], [uuidAt(2)], 0))
    assert.equal(set.delete('session-A'), true)
    assert.deepEqual(fs.readdirSync(path.join(root, 'session-ignores')), [])
    assert.deepEqual(fs.readdirSync(path.join(root, 'session-fork-fingerprints')), [])
  } finally { cleanup(root) }
})

test('a fingerprint holds canonical uuids and an offset only, bounded in count', () => {
  const root = tempRoot()
  try {
    assert.equal(writeSessionForkFingerprint(root, 'A', print([uuidAt(1)], ['not-a-uuid'], 0)), false)
    assert.equal(writeSessionForkFingerprint(root, 'A', print([uuidAt(1)], [], 0)), false, 'no own line, no fingerprint')
    assert.equal(writeSessionForkFingerprint(root, 'A', print([uuidAt(1)], [uuidAt(2)], -1)), false)
    assert.equal(writeSessionForkFingerprint(root, 'A', print([uuidAt(1)], Array.from({ length: 9 }, (_, i) => uuidAt(i + 2)), 0)), false)
    assert.equal(writeSessionForkFingerprint(root, '', print([uuidAt(1)], [uuidAt(2)], 0)), false)
    assert.equal(writeSessionForkFingerprint(root, 'A', print([uuidAt(1)], [uuidAt(2)], 10)), true)
    const stored = JSON.parse(fs.readFileSync(path.join(root, 'session-fork-fingerprints', markerNameFor('A')), 'utf8'))
    assert.deepEqual(stored, { head: [uuidAt(1)], own: [uuidAt(2)], ownStart: 10, recent: [] })
  } finally { cleanup(root) }
})

test('"is any fingerprint stored" reads only the fingerprint directory, however many markers there are', () => {
  const root = tempRoot()
  try {
    const set = new SessionIgnoreSet(root)
    for (let i = 0; i < 200; i++) set.add(`session-${i}`)
    assert.equal(hasSessionForkFingerprint(root), false)
    writeSessionForkFingerprint(root, 'session-7', print([uuidAt(1)], [uuidAt(2)], 0))
    assert.equal(hasSessionForkFingerprint(root), true)
  } finally { cleanup(root) }
})

test('a fingerprint counts only while its session is still ignored, and a damaged one is skipped', () => {
  const root = tempRoot()
  try {
    const set = new SessionIgnoreSet(root)
    set.add('kept')
    writeSessionForkFingerprint(root, 'kept', print([uuidAt(1)], [uuidAt(2)], 0))
    // A fingerprint left with no marker beside it protects nothing.
    writeSessionForkFingerprint(root, 'orphan', print([uuidAt(1)], [uuidAt(3)], 0))
    set.add('damaged')
    fs.writeFileSync(path.join(root, 'session-fork-fingerprints', markerNameFor('damaged')), '{"head":["x"]}')
    assert.deepEqual(loadSessionForkFingerprints(root).map((f) => f.id), ['kept'])
  } finally { cleanup(root) }
})

test('own lines: a root session owns its first lines; a fork owns only what it wrote, on its active chain', async () => {
  const root = tempRoot()
  try {
    const now = new Date().toISOString()
    // A root session: everything in it is its own.
    const rootFile = path.join(root, 'root.jsonl')
    writeLines(rootFile, [[uuidAt(1), null, now], [uuidAt(2), uuidAt(1), now]])
    const rootPrint = await computeSessionForkFingerprint(rootFile)
    assert.deepEqual(rootPrint, { head: [uuidAt(1), uuidAt(2)], own: [uuidAt(1), uuidAt(2)], ownStart: 0, recent: [] })

    // A fork: the copied lines keep their old timestamps. A rewind left one of
    // its own lines off the active chain, and that one is not taken.
    const forkFile = path.join(root, 'fork.jsonl')
    const lines = writeLines(forkFile, [
      [uuidAt(1), null, OLD],
      [uuidAt(2), uuidAt(1), OLD],
      [uuidAt(10), uuidAt(2), now],
      [uuidAt(11), uuidAt(2), now],
      [uuidAt(12), uuidAt(11), now],
    ])
    const forkPrint = await computeSessionForkFingerprint(forkFile)
    assert.ok('own' in forkPrint)
    assert.deepEqual(forkPrint.head, [uuidAt(1), uuidAt(2), uuidAt(10), uuidAt(11), uuidAt(12)])
    assert.deepEqual(forkPrint.own, [uuidAt(11), uuidAt(12)], 'the abandoned line 10 is off the chain')
    assert.equal(forkPrint.ownStart, Buffer.byteLength(lines[0] + '\n' + lines[1] + '\n'))

    // A fork closed before it wrote anything has nothing of its own.
    const emptyFork = path.join(root, 'empty.jsonl')
    writeLines(emptyFork, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD]])
    assert.deepEqual(await computeSessionForkFingerprint(emptyFork), { reason: 'no_own_lines' })
    assert.deepEqual(await computeSessionForkFingerprint(path.join(root, 'missing.jsonl')), { reason: 'no_transcript' })
  } finally { cleanup(root) }
})

test('the match is direction-aware: a copy of an ignored session matches; its parent, a sibling and a copy of only the inherited part do not', () => {
  const root = tempRoot()
  try {
    const set = new SessionIgnoreSet(root)
    set.add('S')
    // S was forked from P after line 2, then wrote 3 and 4 itself.
    const S = path.join(root, 'S.jsonl')
    const sLines = writeLines(S, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD], [uuidAt(3), uuidAt(2), OLD], [uuidAt(4), uuidAt(3), OLD]])
    const ownStart = Buffer.byteLength(sLines[0] + '\n' + sLines[1] + '\n')
    writeSessionForkFingerprint(root, 'S', print([uuidAt(1), uuidAt(2), uuidAt(3), uuidAt(4)], [uuidAt(3), uuidAt(4)], ownStart))

    const P = path.join(root, 'P.jsonl')
    writeLines(P, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD], [uuidAt(20), uuidAt(2), OLD]])
    const sibling = path.join(root, 'sibling.jsonl')
    writeLines(sibling, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD], [uuidAt(30), uuidAt(2), OLD]])
    const copy = path.join(root, 'copy.jsonl')
    writeLines(copy, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD], [uuidAt(3), uuidAt(2), OLD], [uuidAt(4), uuidAt(3), OLD], [uuidAt(40), uuidAt(4), OLD]])
    const rewound = path.join(root, 'rewound.jsonl')
    writeLines(rewound, [[uuidAt(1), null, OLD], [uuidAt(2), uuidAt(1), OLD], [uuidAt(3), uuidAt(2), OLD], [uuidAt(50), uuidAt(3), OLD]])
    const inherited = path.join(root, 'inherited.jsonl')
    writeLines(inherited, [[uuidAt(1), null, OLD], [uuidAt(60), uuidAt(1), OLD]])

    assert.deepEqual(forkAncestorIds(root, P), [], 'the parent of an ignored fork is not its copy')
    assert.deepEqual(forkAncestorIds(root, sibling), [], 'nor is a sibling')
    assert.deepEqual(forkAncestorIds(root, copy), ['S'], 'a copy of all of S matches')
    assert.deepEqual(forkAncestorIds(root, rewound), ['S'], 'a copy from an earlier point inside S\'s own lines matches')
    assert.deepEqual(forkAncestorIds(root, inherited), [], 'a copy of only what S inherited carries nothing of S')
    assert.deepEqual(forkAncestorIds(root, S, 'S'), [], 'never itself')

    const fingerprints = loadSessionForkFingerprints(root)
    assert.deepEqual(forkAncestorIdsOfUuids(fingerprints, new Set([uuidAt(1), uuidAt(2), uuidAt(4)])), ['S'])
    assert.deepEqual(forkAncestorIdsOfUuids(fingerprints, new Set([uuidAt(1), uuidAt(2), uuidAt(20)])), [])
  } finally { cleanup(root) }
})

test('a compaction neither cuts the chain short nor hides a copy of the conversation since it', async () => {
  const root = tempRoot()
  try {
    const now = new Date().toISOString()
    // S: two lines, then a compaction (a boundary with a null parentUuid and a
    // logicalParentUuid back to the last line), its summary, and one more line.
    const S = path.join(root, 'S.jsonl')
    // Ten lines before the compaction, so the first own lines and the lines
    // since the compaction are different sets.
    const sLines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ sessionId: 'S', uuid: uuidAt(i + 1), parentUuid: i === 0 ? null : uuidAt(i), timestamp: now, type: 'user' }))
    sLines.push(
      JSON.stringify({ sessionId: 'S', uuid: uuidAt(11), parentUuid: null, logicalParentUuid: uuidAt(10), timestamp: now, type: 'system', subtype: 'compact_boundary' }),
      JSON.stringify({ sessionId: 'S', uuid: uuidAt(12), parentUuid: uuidAt(11), timestamp: now, type: 'user', isCompactSummary: true }),
      JSON.stringify({ sessionId: 'S', uuid: uuidAt(13), parentUuid: uuidAt(12), timestamp: now, type: 'user' }),
    )
    fs.writeFileSync(S, sLines.join('\n') + '\n')
    const fingerprint = await computeSessionForkFingerprint(S)
    assert.ok('own' in fingerprint)
    assert.deepEqual(fingerprint.own, Array.from({ length: 8 }, (_, i) => uuidAt(i + 1)), 'the chain is followed across the boundary to the first own lines')
    assert.equal(fingerprint.ownStart, 0)
    assert.deepEqual(fingerprint.recent, [uuidAt(11), uuidAt(12), uuidAt(13)], 'and the lines since the compaction are kept')

    const set = new SessionIgnoreSet(root)
    set.add('S')
    writeSessionForkFingerprint(root, 'S', fingerprint)
    // A copy of the whole file, and a copy of only the conversation since the
    // compaction, are both copies of S.
    const whole = path.join(root, 'whole.jsonl')
    fs.writeFileSync(whole, sLines.join('\n') + '\n' + JSON.stringify({ sessionId: 'W', uuid: uuidAt(90), parentUuid: uuidAt(13) }) + '\n')
    const segment = path.join(root, 'segment.jsonl')
    // The segment copy is written without the boundary's link back, so only
    // the lines since the compaction can identify it.
    const boundary = JSON.parse(sLines[10])
    delete boundary.logicalParentUuid
    fs.writeFileSync(segment, [JSON.stringify(boundary), ...sLines.slice(11)].join('\n') + '\n' + JSON.stringify({ sessionId: 'G', uuid: uuidAt(91), parentUuid: uuidAt(13) }) + '\n')
    assert.deepEqual(forkAncestorIds(root, whole), ['S'])
    assert.deepEqual(forkAncestorIds(root, segment), ['S'])
  } finally { cleanup(root) }
})

test('the copy is looked for near the offset, not across the whole file', () => {
  const root = tempRoot()
  try {
    const file = path.join(root, 't.jsonl')
    fs.writeFileSync(file, 'x'.repeat(2 * 1024 * 1024) + uuidAt(9) + '\n')
    assert.equal(transcriptCarriesNear(file, [uuidAt(9)], 2 * 1024 * 1024), true)
    assert.equal(transcriptCarriesNear(file, [uuidAt(9)], 0), false, 'far outside the window')
    assert.equal(transcriptCarriesNear(path.join(root, 'missing'), [uuidAt(9)], 0), false)
  } finally { cleanup(root) }
})

test('transcript head uuids are read in order, past malformed lines, and never past the file', () => {
  const root = tempRoot()
  try {
    const file = path.join(root, 'transcript.jsonl')
    fs.writeFileSync(file, [
      JSON.stringify({ sessionId: 'A', uuid: uuidAt(1), message: 'private text' }),
      'not json at all',
      JSON.stringify({ sessionId: 'A', message: 'no uuid here' }),
      JSON.stringify({ sessionId: 'A', uuid: uuidAt(2) }),
    ].join('\n') + '\n')
    assert.deepEqual(readTranscriptHeadUuids(file), [uuidAt(1), uuidAt(2)])
    assert.deepEqual(readTranscriptHeadUuids(file, 1), [uuidAt(1)])
    assert.deepEqual(readTranscriptHeadUuids(path.join(root, 'missing.jsonl')), [])
    assert.deepEqual(readTranscriptHeadUuids(''), [])
  } finally { cleanup(root) }
})

test('the session-context channel names the transcript of an id, and nothing for an id it never saw', () => {
  const root = tempRoot()
  try {
    const stateRoot = path.join(root, 'hypaware')
    const channel = claudeSessionContextFile(stateRoot)
    fs.mkdirSync(path.dirname(channel), { recursive: true })
    fs.writeFileSync(channel, [
      JSON.stringify({ session_id: 'A', cwd: '/repo', transcript_path: '/t/old-A.jsonl' }),
      JSON.stringify({ session_id: 'B', cwd: '/repo', transcript_path: '/t/B.jsonl' }),
      JSON.stringify({ session_id: 'A', cwd: '/repo', transcript_path: '/t/A.jsonl' }),
    ].join('\n') + '\n')

    assert.equal(claudeTranscriptPathForSession(stateRoot, 'A'), '/t/A.jsonl', 'newest record wins')
    assert.equal(claudeTranscriptPathForSession(stateRoot, 'B'), '/t/B.jsonl')
    assert.equal(claudeTranscriptPathForSession(stateRoot, 'codex-container'), undefined)
    assert.equal(claudeTranscriptPathForSession(path.join(root, 'nowhere'), 'A'), undefined)
    assert.deepEqual([...claudeTranscriptPaths(stateRoot)].sort(), [['A', '/t/A.jsonl'], ['B', '/t/B.jsonl']])
  } finally { cleanup(root) }
})

/** A transcript line uuid, in the shape Claude actually writes. @param {number} n */
function uuidAt(n) {
  return `0000000a-0000-4000-8000-${String(n).padStart(12, '0')}`
}

/** @param {string[]} head @param {string[]} own @param {number} ownStart */
function print(head, own, ownStart) {
  return { head, own, ownStart }
}

/**
 * Write transcript lines `[uuid, parentUuid, timestamp]`, returning the lines.
 * @param {string} file
 * @param {Array<[string, string | null, string]>} rows
 */
function writeLines(file, rows) {
  const lines = rows.map(([uuid, parentUuid, timestamp]) => JSON.stringify({ sessionId: 'x', uuid, parentUuid, timestamp, type: 'user', message: 'conversation text' }))
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return lines
}

/** @param {string} id */
function markerNameFor(id) {
  return `${createHash('sha256').update(JSON.stringify(id)).digest('hex')}.json`
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fork-fingerprint-'))
}

/** @param {string} root */
function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true })
}
