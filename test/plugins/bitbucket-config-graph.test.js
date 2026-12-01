// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { makeRowBuilders, nodeId } from '../../hypaware-core/plugins-workspace/context-graph/src/contract-kit.js'
import { createContractRegistry } from '../../hypaware-core/plugins-workspace/context-graph/src/contract-registry.js'
import { createGithubGraphContract } from '../../hypaware-core/plugins-workspace/github/src/graph_contract.js'
import { createLocalObservedReposIndex } from '../../hypaware-core/plugins-workspace/github/src/observed-repos.js'
import { validateBitbucketConfig } from '../../hypaware-core/plugins-workspace/bitbucket/src/config.js'
import { BITBUCKET_EVENTS_COLUMNS } from '../../hypaware-core/plugins-workspace/bitbucket/src/dataset.js'
import { createBitbucketGraphContract } from '../../hypaware-core/plugins-workspace/bitbucket/src/graph_contract.js'
import { OBSERVED_REPO_FORGE } from '../../hypaware-core/plugins-workspace/bitbucket/src/keys.js'
import { discoverBundledPlugins, V1_EXCLUDED_FROM_DEFAULT } from '../../src/core/runtime/bundled.js'

const UUID = '11111111-1111-4111-8111-111111111111'
const SHA = 'a'.repeat(40)

// @ref LLP 0629#scope [tests]: bundled, never default-active, and inert until configured
test('Bitbucket is discoverable but capture remains an explicit plugin choice', async () => {
  const discovery = await discoverBundledPlugins()
  assert.ok(V1_EXCLUDED_FROM_DEFAULT.has('@hypaware/bitbucket'))
  const plugin = discovery.excluded.find((p) => p.manifest.name === '@hypaware/bitbucket')
  assert.ok(plugin)
  assert.equal(plugin.manifest.requires?.plugins?.['@hypaware/context-graph'], '^0.1.0')
  assert.equal(plugin.manifest.requires?.capabilities?.['hypaware.context-graph'], '^1.1.0')
  const validated = validateBitbucketConfig(undefined)
  assert.ok(validated.ok)
  assert.deepEqual(validated.config, { ignore: [], poll_interval: '24h', token_env: 'BITBUCKET_API_TOKEN', email_env: 'BITBUCKET_EMAIL' })
})

test('config normalizes ignore and refuses credentials, unknown keys, and unsafe cadences', () => {
  const valid = validateBitbucketConfig({ ignore: ['Acme/Widgets', 'acme/widgets', 'acme/other'], poll_interval: '10m', token_env: 'BITBUCKET_CI_TOKEN', email_env: 'ATLASSIAN_EMAIL' })
  assert.ok(valid.ok)
  assert.deepEqual(valid.config, { ignore: ['acme/other', 'acme/widgets'], poll_interval: '10m', token_env: 'BITBUCKET_CI_TOKEN', email_env: 'ATLASSIAN_EMAIL' })
  for (const value of [
    null, [], 'x',
    { token: 'secret' }, { inventory: 'all_visible' }, { repos: ['acme/widgets'] },
    { ignore: 'acme/widgets' }, { ignore: ['acme'] }, { ignore: ['a/b/c'] }, { ignore: [7] },
    { poll_interval: '1m' }, { poll_interval: 600 }, { poll_interval: '999999999999h' }, { poll_interval: 'soon' },
    // A pasted secret is a legal env-var name; the prefix is what refuses it.
    { token_env: 'ATATT3xFfGF0abcdefghijklmnop' }, { token_env: 'ATCTT3xFfGF0abcdefghijklmnop' }, { token_env: 'has space' }, { token_env: 7 },
    { email_env: 'dev@example.test' },
    // Only a Bitbucket or Atlassian name: another would send that secret to Bitbucket.
    { token_env: 'GH_TOKEN' }, { token_env: 'AWS_SECRET_ACCESS_KEY' }, { token_env: 'BB_TOKEN' }, { token_env: 'bitbucket_api_token' }, { email_env: 'EMAIL' },
  ]) {
    const result = validateBitbucketConfig(value)
    assert.equal(result.ok, false, JSON.stringify(value))
    assert.ok(!result.ok && result.errors.every((e) => e.errorKind === 'bitbucket_config_invalid'))
  }
  const foreign = validateBitbucketConfig({ token_env: 'GH_TOKEN' })
  assert.ok(!foreign.ok && foreign.errors.some((e) => e.pointer === '/token_env' && /BITBUCKET_ or ATLASSIAN_/.test(e.message)), 'the refusal names the key')
  const secret = validateBitbucketConfig({ token_env: 'ATATT3xFfGF0abcdefghijklmnop' })
  assert.ok(!secret.ok && !JSON.stringify(secret.errors).includes('ATATT3xFfGF0'), 'a rejected credential is not echoed back')
})

// @ref LLP 0629#graph [tests]: GitHub's vocabulary over host-qualified keys, with no content column
test('the contract mints the GitHub vocabulary from structural rows', () => {
  const kit = { makeRowBuilders, nodeId }
  const contract = createBitbucketGraphContract(kit)
  createContractRegistry().register(contract)
  assert.equal(contract.sourceDataset, 'bitbucket_events')
  const columns = new Set(BITBUCKET_EVENTS_COLUMNS.map((c) => c.name))
  for (const rule of contract.rules) {
    for (const column of rule.columns) assert.ok(columns.has(column), `rule reads a declared column: ${column}`)
  }
  for (const name of ['title', 'body', 'description', 'content', 'message', 'diff']) assert.ok(!columns.has(name), `no content column: ${name}`)

  const github = createGithubGraphContract(/** @type {any} */ (kit))
  /** @param {{ rules: Array<{ kind: string, type: string }> }} c */
  const vocabulary = (c) => new Set(c.rules.map((r) => `${r.kind}:${r.type}`))
  const shared = vocabulary(contract)
  for (const entry of shared) assert.ok(vocabulary(github).has(entry), `${entry} is GitHub vocabulary too`)
  assert.ok(!shared.has('node:Issue'), 'the Bitbucket issue tracker is out of scope')

  const base = Object.fromEntries(BITBUCKET_EVENTS_COLUMNS.map((c) => [c.name, null]))
  /** @param {Record<string, unknown>} row */
  const project = (row) => contract.rules
    .filter((r) => !r.where || r.where.eq.event_type === row.event_type)
    .map((r) => r.toRow({ ...base, ...row }))
    .filter((r) => r !== null)
  /** @param {Record<string, unknown>[]} rows */
  const shape = (rows) => rows.map((r) => r.node_type ? `${r.node_type} ${r.natural_key}` : `${r.src_type} -${r.edge_type}-> ${r.dst_type}`).sort()

  const pr = project({ event_type: 'pull_request', repo: 'Acme/Widgets', number: 7n, state: 'merged', actor_id: UUID, actor_name: 'dev', actor_type: 'user', created_at: '2026-10-01T00:00:00.000Z' })
  assert.deepEqual(shape(pr), [
    'Actor -opened-> PullRequest',
    `Actor bitbucket:${UUID}`,
    'PullRequest -in-> Repo',
    'PullRequest bitbucket.org/acme/widgets#7',
    'Repo bitbucket.org/acme/widgets',
  ])
  const actor = pr.find((r) => r.node_type === 'Actor')
  assert.equal(actor?.label, 'dev')
  assert.deepEqual(actor?.props, { actor_type: 'user' })
  assert.deepEqual(pr.find((r) => r.node_type === 'PullRequest')?.props, { state: 'merged' })

  const review = project({ event_type: 'review', repo: 'acme/widgets', pr_number: 7, review_state: 'APPROVED', actor_id: UUID, created_at: '2026-10-01T12:00:00.000Z' })
  assert.deepEqual(shape(review), [
    'Actor -submitted-> Review',
    `Actor bitbucket:${UUID}`,
    'Repo bitbucket.org/acme/widgets',
    'Review -on-> PullRequest',
    `Review bitbucket.org/acme/widgets#7:review:${UUID}:APPROVED`,
  ])
  assert.equal(review.find((r) => r.edge_type === 'on')?.dst_id, pr.find((r) => r.node_type === 'PullRequest')?.node_id)

  const commit = project({ event_type: 'commit', repo: 'acme/widgets', sha: SHA, pr_number: 7, actor_id: UUID, created_at: '2026-10-01T06:00:00.000Z' })
  assert.deepEqual(shape(commit), [
    'Actor -authored-> Commit',
    `Actor bitbucket:${UUID}`,
    'Commit -in-> Repo',
    `Commit ${SHA}`,
    'PullRequest -references-> Commit',
    'Repo bitbucket.org/acme/widgets',
  ])
  // A default-branch commit references no pull request, and an unmapped author mints no Actor.
  assert.deepEqual(shape(project({ event_type: 'commit', repo: 'acme/widgets', sha: SHA, created_at: '2026-10-01T06:00:00.000Z' })), [
    'Commit -in-> Repo',
    `Commit ${SHA}`,
    'Repo bitbucket.org/acme/widgets',
  ])
  assert.deepEqual(shape(project({ event_type: 'commit_file', repo: 'acme/widgets', sha: SHA, path: 'src/app.js', created_at: null })), [
    'Commit -touched-> File',
    'File -in-> Repo',
    'File bitbucket.org/acme/widgets:src/app.js',
    'Repo bitbucket.org/acme/widgets',
  ])
  assert.deepEqual(shape(project({ event_type: 'pull_request_file', repo: 'acme/widgets', number: 7, path: 'src/app.js', created_at: null })), [
    'File -in-> Repo',
    'File bitbucket.org/acme/widgets:src/app.js',
    'PullRequest -touched-> File',
    'Repo bitbucket.org/acme/widgets',
  ])
  assert.deepEqual(shape(project({ event_type: 'pull_request_comment', repo: 'acme/widgets', number: 7, actor_id: UUID, created_at: null })), [
    'Actor -commented-> PullRequest',
    `Actor bitbucket:${UUID}`,
    'Repo bitbucket.org/acme/widgets',
  ])
  assert.deepEqual(project({ event_type: 'pull_request', repo: 'not a repo', number: 7 }), [], 'a malformed row mints nothing')
})

// @ref LLP 0629#scope [tests]: one observed-repository index serves both forges, each with its own sidecar and remotes
test('the session inventory admits only export-eligible Bitbucket remotes, beside the GitHub one', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-bitbucket-observed-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  let fingerprint = 'policy-1'
  let withheld = false
  const storage = /** @type {any} */ ({
    exportPolicyFingerprint: () => fingerprint,
    async discoverCachePartitions() {
      return [{ dataset: 'ai_gateway_messages', path: '/cache/messages/a', epoch: 0, rowCount: 5, partition: {} }]
    },
    async *readRowsSince() {
      yield { row: { git_remote: 'https://x-token-auth:secret-token@bitbucket.org/Acme/Widgets.git' }, after: { v: 1, seq: '1' } }
      yield { row: { git_remote: 'git@github.com:Acme/Widgets.git' }, after: { v: 1, seq: '2' } }
      yield { row: { git_remote: 'git@gitlab.com:acme/widgets.git' }, after: { v: 1, seq: '3' } }
      // A local-only or opted-out session is withheld at the export seam.
      yield { dropped: true, after: { v: 1, seq: '4' } }
      if (withheld) yield { dropped: true, after: { v: 1, seq: '5' } }
      else yield { row: { git_remote: 'ssh://git@altssh.bitbucket.org:443/acme/secrets.git' }, after: { v: 1, seq: '5' } }
    },
  })
  /** @type {string[]} */
  const events = []
  const log = /** @type {any} */ ({ info: (body) => events.push(body) })
  const bitbucket = () => createLocalObservedReposIndex({ storage, stateDir, log, forge: OBSERVED_REPO_FORGE })
  assert.deepEqual(await bitbucket().list(), ['acme/secrets', 'acme/widgets'])
  assert.deepEqual(await createLocalObservedReposIndex({ storage, stateDir, log }).list(), ['acme/widgets'], 'the GitHub index is unchanged and separate')

  const sidecar = fs.readFileSync(path.join(stateDir, 'bitbucket-observed-repos.json'), 'utf8')
  assert.doesNotMatch(sidecar, /secret-token|bitbucket\.org|github\.com/, 'only slugs are persisted, never a raw remote')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'github-observed-repos.json'), 'utf8')).repos, ['acme/widgets'])

  // Withholding the only evidence for a repository retires it (LLP 0367).
  withheld = true
  fingerprint = 'policy-2'
  assert.deepEqual(await bitbucket().list(), ['acme/widgets'])
  assert.ok(events.includes('bitbucket.observed_repos_revalidation_started'))
  assert.ok(events.includes('bitbucket.observed_repos_revalidation_completed'))
})
