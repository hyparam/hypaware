#!/usr/bin/env node
// @ts-check

// The LLP status guard. A document's `Status` line says how far its work has
// got, and nothing used to hold it to that: code was merged against documents
// that still said Draft, and designs were written on requests nobody had
// accepted. Three rules, from AGENTS.md "LLP steps and status":
//
//   1. status-word. The status is one of six words, with nothing after it.
//   2. built-on-draft. A design or plan does not cite a Draft document: the
//      next step waits until the one before it is Accepted.
//   3. code-cites-draft. Nothing outside `llp/` cites a Draft document: code
//      that realizes a document means the document is past Draft.
//
// Documents that broke a rule before this guard existed are listed in
// scripts/llp-status-baseline.json and excused, so the guard could land
// without first editing hundreds of records. That list only shrinks. An entry
// with nothing left to excuse fails the check until it is removed (`--prune`
// removes them), and with `--base <rev>` an entry the base does not carry
// fails too, so a red check cannot be made green by adding to the list.
// `--write-baseline` rebuilds the list from the tree as it stands. It is for
// the change that introduces the guard, whose base has no list to compare
// with; anywhere else the base comparison catches what it adds.
//
// The base comparison needs git history, which a checkout may not have. It
// never reddens the check for that reason: no baseline at the base is the
// state of the change that introduced this file, and reads the same as a
// shallow clone.

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** The only words a `Status` line may carry. */
export const STATUSES = ['Draft', 'Review', 'Accepted', 'Active', 'Superseded', 'Tombstoned']
/** Where the excused documents are listed, relative to the checkout root. */
export const BASELINE_PATH = 'scripts/llp-status-baseline.json'

// Where the corpus lives, relative to the checkout root.
const LLP_DIR = 'llp'
// Review artifacts are dated notes about documents, not documents.
const EXCLUDED_LLP_DIRS = new Set(['reviews'])
// A document filename: four digits, a slug, a type suffix.
const DOCUMENT = /^(\d{4})-.+\.([a-z]+)\.md$/
// The header line. The value is everything after the label, so a trailing note
// ("Accepted; pending merge") is read whole and fails rule 1.
const STATUS_LINE = /^\*\*Status:\*\*[ \t]*(.*)$/m
// The header ends well inside this many characters; a `**Status:**` further
// down is prose about some other document.
const HEADER_CHARS = 2000
// One citation: the annotation keyword, the corpus name, a four digit number.
const CITATION = /@ref\s+LLP\s+(\d{4})(?!\d)/g
// The document types that are a step built on an earlier document.
const BUILDING_TYPES = new Set(['design', 'plan'])
// A retired document is history: what it once cited is not a step in progress.
const RETIRED = new Set(['Superseded', 'Tombstoned'])
// Only used when the tree is not a git checkout.
const SKIPPED_DIRS = new Set(['.git', 'node_modules'])
// Larger than any source file here; skips bundles and fixtures.
const MAX_FILE_BYTES = 2 * 1024 * 1024

/**
 * @typedef {{ number: string, file: string, type: string, status: string | null, text: string }} LlpDocument
 * @typedef {{ file: string, text: string }} SourceFile
 * @typedef {'status-word' | 'built-on-draft' | 'code-cites-draft'} Rule
 * @typedef {{ rule: Rule, number: string, file: string, by: string | null }} Violation
 */

/**
 * The status a document's header states, or null when it has no status line.
 *
 * @param {string} text
 * @returns {string | null}
 */
export function statusOf(text) {
  const match = STATUS_LINE.exec(text.slice(0, HEADER_CHARS))
  return match ? match[1].trim() : null
}

/**
 * Every citation in a text, with the line it sits on.
 *
 * @param {string} text
 * @returns {{ number: string, line: number }[]}
 */
export function citationsIn(text) {
  /** @type {{ number: string, line: number }[]} */
  const found = []
  for (const match of text.matchAll(CITATION)) {
    const line = text.slice(0, match.index).split('\n').length
    found.push({ number: match[1], line })
  }
  return found
}

/**
 * Every rule a corpus and the files around it break, before any is excused.
 *
 * @param {LlpDocument[]} documents
 * @param {SourceFile[]} sources files outside `llp/`
 * @returns {Violation[]}
 */
export function findViolations(documents, sources) {
  /** @type {Violation[]} */
  const violations = []
  /** @type {Map<string, LlpDocument[]>} */
  const drafts = new Map()
  for (const doc of documents) {
    if (doc.status === null || !STATUSES.includes(doc.status)) {
      violations.push({ rule: 'status-word', number: doc.number, file: doc.file, by: null })
    }
    if (doc.status === 'Draft') drafts.set(doc.number, [...drafts.get(doc.number) ?? [], doc])
  }
  for (const doc of documents) {
    if (!BUILDING_TYPES.has(doc.type) || (doc.status !== null && RETIRED.has(doc.status))) continue
    for (const { number, line } of citationsIn(doc.text)) {
      if (number === doc.number) continue
      for (const target of drafts.get(number) ?? []) {
        violations.push({ rule: 'built-on-draft', number, file: target.file, by: `${doc.file}:${line}` })
      }
    }
  }
  for (const source of sources) {
    for (const { number, line } of citationsIn(source.text)) {
      for (const target of drafts.get(number) ?? []) {
        violations.push({ rule: 'code-cites-draft', number, file: target.file, by: `${source.file}:${line}` })
      }
    }
  }
  return violations
}

/**
 * Split violations into those the baseline excuses and those that fail, and
 * name the baseline entries that no longer excuse anything.
 *
 * @param {Violation[]} violations
 * @param {string[]} baseline document numbers
 * @returns {{ failures: Violation[], excused: Violation[], stale: string[] }}
 */
export function applyBaseline(violations, baseline) {
  const listed = new Set(baseline)
  const used = new Set()
  /** @type {Violation[]} */
  const failures = []
  /** @type {Violation[]} */
  const excused = []
  for (const violation of violations) {
    if (listed.has(violation.number)) {
      used.add(violation.number)
      excused.push(violation)
    } else {
      failures.push(violation)
    }
  }
  return { failures, excused, stale: baseline.filter(number => !used.has(number)) }
}

/**
 * The report a failing run prints: one block per document and rule, each with
 * what to do about it.
 *
 * @param {{ failures: Violation[], stale: string[], grown: string[], documents: LlpDocument[] }} result
 * @returns {string}
 */
export function formatReport({ failures, stale, grown, documents }) {
  /** @type {string[]} */
  const lines = []
  /** @type {Map<string, Violation[]>} */
  const groups = new Map()
  for (const failure of failures) {
    const key = `${failure.rule}\n${failure.file}`
    groups.set(key, [...groups.get(key) ?? [], failure])
  }
  for (const group of groups.values()) {
    const { rule, file } = group[0]
    if (rule === 'status-word') {
      const status = documents.find(doc => doc.file === file)?.status
      lines.push(`${file}: status ${status === null || status === undefined ? 'line is missing' : `is "${status}"`}.`)
      lines.push(`  Fix: use one of ${STATUSES.join(', ')}, with nothing after it.`)
    } else if (rule === 'built-on-draft') {
      lines.push(`${file} says Draft, but a design or plan builds on it:`)
      for (const { by } of group) lines.push(`  ${by}`)
      lines.push('  Fix: the next step waits. Set this document Accepted in its own PR once its review has passed.')
    } else {
      lines.push(`${file} says Draft, but code or docs outside llp/ cite it:`)
      for (const { by } of group.slice(0, 10)) lines.push(`  ${by}`)
      if (group.length > 10) lines.push(`  and ${group.length - 10} more`)
      lines.push('  Fix: set it Accepted before code is written against it, and Active in the PR that lands the last of that code.')
    }
    lines.push('')
  }
  if (stale.length > 0) {
    lines.push(`${BASELINE_PATH} still lists ${stale.join(', ')}, which no longer break a rule.`)
    lines.push('  Fix: remove them. `node scripts/check-llp-status.js --prune` does it.')
    lines.push('')
  }
  if (grown.length > 0) {
    lines.push(`${BASELINE_PATH} lists ${grown.join(', ')}, which the base does not.`)
    lines.push('  Fix: the list only shrinks. Correct the document\'s status and leave the list alone.')
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Every document under `llp/`, tombstones included, reviews excluded.
 *
 * @param {string} root
 * @returns {LlpDocument[]}
 */
export function readDocuments(root) {
  /** @type {LlpDocument[]} */
  const documents = []
  /** @param {string} dir */
  const walk = dir => {
    let entries
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!EXCLUDED_LLP_DIRS.has(entry.name)) walk(file)
        continue
      }
      const match = DOCUMENT.exec(entry.name)
      if (!match) continue
      const text = fs.readFileSync(path.join(root, file), 'utf8')
      documents.push({ number: match[1], file, type: match[2], status: statusOf(text), text })
    }
  }
  walk(LLP_DIR)
  return documents
}

/**
 * The paths to read for citations: what git tracks, or the whole tree when
 * this is not a checkout.
 *
 * @param {string} root
 * @returns {string[]}
 */
function listSourcePaths(root) {
  const git = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (git.status === 0 && git.stdout.length > 0) return git.stdout.split('\0').filter(Boolean)
  /** @type {string[]} */
  const paths = []
  /** @param {string} dir */
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(file)
      } else if (entry.isFile()) {
        paths.push(file)
      }
    }
  }
  walk('')
  return paths
}

/**
 * Every text file outside `llp/` that could carry a citation.
 *
 * @param {string} root
 * @returns {SourceFile[]}
 */
export function readSources(root) {
  /** @type {SourceFile[]} */
  const sources = []
  for (const file of listSourcePaths(root).sort()) {
    if (file === LLP_DIR || file.startsWith(`${LLP_DIR}/`) || file === BASELINE_PATH) continue
    const full = path.join(root, file)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue
    const text = fs.readFileSync(full, 'utf8')
    if (!text.includes('@ref') || text.includes('\0')) continue
    sources.push({ file, text })
  }
  return sources
}

/**
 * The document numbers a baseline file's text lists.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseBaseline(text) {
  const parsed = JSON.parse(text)
  const listed = parsed && Array.isArray(parsed.documents) ? parsed.documents : []
  return listed.filter((/** @type {unknown} */ entry) => typeof entry === 'string')
}

/**
 * The baseline a revision carries, or null when it has none or git cannot say.
 *
 * @param {string} root
 * @param {string} rev
 * @returns {string[] | null}
 */
function baselineAt(root, rev) {
  const git = spawnSync('git', ['show', `${rev}:${BASELINE_PATH}`], { cwd: root, encoding: 'utf8' })
  if (git.status !== 0) return null
  try {
    return parseBaseline(git.stdout)
  } catch {
    return null
  }
}

/**
 * @param {string[]} argv
 * @returns {number} the exit code
 */
export function main(argv) {
  let root = process.cwd()
  /** @type {string | null} */
  let base = null
  let prune = false
  let write = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) root = path.resolve(argv[++i])
    else if (argv[i] === '--base' && i + 1 < argv.length) base = argv[++i] || null
    else if (argv[i] === '--prune') prune = true
    else if (argv[i] === '--write-baseline') write = true
    else {
      console.error('usage: check-llp-status.js [--root <dir>] [--base <rev>] [--prune] [--write-baseline]')
      return 2
    }
  }
  const baselineFile = path.join(root, BASELINE_PATH)
  /** @type {{ documents?: unknown } & Record<string, unknown>} */
  let stored = {}
  /** @type {string[]} */
  let baseline = []
  if (fs.existsSync(baselineFile)) {
    const text = fs.readFileSync(baselineFile, 'utf8')
    stored = JSON.parse(text)
    baseline = parseBaseline(text)
  }
  const documents = readDocuments(root)
  const violations = findViolations(documents, readSources(root))
  if (write) {
    baseline = [...new Set(violations.map(violation => violation.number))].sort()
    const note = typeof stored.note === 'string' ? stored.note : 'LLP documents whose status broke a rule before scripts/check-llp-status.js existed. They are excused until fixed. This list only shrinks: never add a number, correct the document instead.'
    stored = { ...stored, note }
    fs.writeFileSync(baselineFile, `${JSON.stringify({ ...stored, documents: baseline }, null, 2)}\n`)
    console.log(`Wrote ${baseline.length} documents to ${BASELINE_PATH}.`)
  }
  let { failures, excused, stale } = applyBaseline(violations, baseline)
  if (prune && stale.length > 0) {
    const gone = new Set(stale)
    baseline = baseline.filter(number => !gone.has(number))
    fs.writeFileSync(baselineFile, `${JSON.stringify({ ...stored, documents: baseline }, null, 2)}\n`)
    console.log(`Removed ${stale.length} from ${BASELINE_PATH}: ${stale.join(', ')}`)
    stale = []
  }
  /** @type {string[]} */
  let grown = []
  if (base !== null) {
    const before = baselineAt(root, base)
    if (before === null) {
      console.error(`No ${BASELINE_PATH} readable at ${base}; not comparing the list against it.`)
    } else {
      const known = new Set(before)
      grown = baseline.filter(number => !known.has(number))
    }
  }
  const excusedDocuments = new Set(excused.map(violation => violation.number)).size
  if (failures.length === 0 && stale.length === 0 && grown.length === 0) {
    console.log(`LLP status: ${documents.length} documents, no new problems (${excusedDocuments} older documents excused by ${BASELINE_PATH}).`)
    return 0
  }
  console.error(formatReport({ failures, stale, grown, documents }))
  console.error(`LLP status: ${new Set(failures.map(failure => `${failure.rule} ${failure.file}`)).size} problems. The rules are in AGENTS.md, "LLP steps and status".`)
  return 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
