// @ts-check

// Claude Code writes a compaction as a boundary line and a summary line.
// Only the summary becomes a row, so it has to carry what the boundary holds.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  assignTranscriptIdentity,
  indexTranscriptEntries,
  linkCompactionSummaries,
  loadTranscriptFile,
  transcriptEntryFromRow,
} from '../../hypaware-core/plugins-workspace/claude/src/transcripts.js'

/**
 * @import { TranscriptEntry } from '../../hypaware-core/plugins-workspace/claude/src/types.js'
 */

const METADATA = { trigger: 'auto', preTokens: 167464, postTokens: 8003 }

/** One compaction as Claude Code writes it, after a message it continues from. */
const LINES = [
  { type: 'assistant', uuid: 'before', parentUuid: 'earlier', sessionId: 's1', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'last reply' }] } },
  { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, logicalParentUuid: 'before', sessionId: 's1', timestamp: '2026-12-01T10:01:00.000Z', content: 'Conversation compacted', compactMetadata: METADATA },
  { type: 'user', uuid: 'summary', parentUuid: 'boundary', sessionId: 's1', timestamp: '2026-12-01T10:01:00.001Z', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } },
  { type: 'user', uuid: 'next', parentUuid: 'summary', sessionId: 's1', timestamp: '2026-12-01T10:02:00.000Z', message: { role: 'user', content: 'carry on' } },
]

/** @param {unknown[]} lines */
const entriesOf = (lines) => /** @type {TranscriptEntry[]} */ (lines.map(transcriptEntryFromRow).filter(Boolean))

/** @param {TranscriptEntry[]} entries @param {string} uuid */
const find = (entries, uuid) => /** @type {TranscriptEntry} */ (entries.find((e) => e.provider_uuid === uuid))

test('a compaction summary takes its boundary line metadata', () => {
  const entries = linkCompactionSummaries(entriesOf(LINES))
  const summary = find(entries, 'summary')
  assert.deepEqual(summary.compact_metadata, METADATA)
  assert.equal(summary.parent_uuid, 'boundary', 'the native parent is kept as written')
  assert.equal(find(entries, 'next').compact_metadata, undefined, 'other lines are untouched')
  linkCompactionSummaries(entries)
  assert.deepEqual(summary.compact_metadata, METADATA)
})

test('the link does not depend on line order', () => {
  const reversed = linkCompactionSummaries(entriesOf([...LINES].reverse()))
  assert.deepEqual(find(reversed, 'summary').compact_metadata, METADATA)
})

test('a summary whose parent is not a boundary, or that has its own metadata, is left alone', () => {
  const orphan = LINES.map((line) => line.uuid === 'summary' ? { ...line, parentUuid: 'before' } : line)
  assert.equal(find(linkCompactionSummaries(entriesOf(orphan)), 'summary').compact_metadata, undefined)

  const own = LINES.map((line) => line.uuid === 'summary' ? { ...line, compactMetadata: { trigger: 'manual' } } : line)
  assert.deepEqual(find(linkCompactionSummaries(entriesOf(own)), 'summary').compact_metadata, { trigger: 'manual' })
})

test('the index and the file loader both link, so a settled row and a backfilled one agree', async () => {
  const index = indexTranscriptEntries(entriesOf(LINES))
  /** @type {Record<string, unknown>} */
  const row = {}
  assignTranscriptIdentity(row, /** @type {TranscriptEntry} */ (index.byUuid.get('summary')))
  assert.deepEqual(row.compact_metadata, METADATA)
  assert.equal(row.is_compact_summary, true)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-compaction-'))
  try {
    const file = path.join(dir, 's1.jsonl')
    await fs.writeFile(file, LINES.map((line) => JSON.stringify(line)).join('\n') + '\n')
    const summary = find(await loadTranscriptFile(file), 'summary')
    assert.deepEqual(summary.compact_metadata, METADATA)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
