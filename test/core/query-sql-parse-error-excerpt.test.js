// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import { executeQuerySql, sqlExcerpt } from '../../src/core/query/sql.js'
import { createQueryRegistry } from '../../src/core/registry/datasets.js'

const storage = /** @type {any} */ ({ cacheRoot: '/tmp/hypaware-test', pendingInfo: async () => ({ pending: false }) })

test('a parse error carries an excerpt of the query around its position', async () => {
  const query = 'select session_id, role, substr(replace(content_text, chr(10), \' \'), 1, 200) t from messages where role = \'user\' and content_text sounds like \'x\''
  await assert.rejects(
    executeQuerySql({ query, registry: createQueryRegistry(), storage }),
    (err) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, / \(near: \.\.\.ole = 'user' and content_text >> sounds like 'x'\)$/)
      return true
    }
  )
})

test('sqlExcerpt marks the position, trims long queries, and folds whitespace', () => {
  assert.equal(sqlExcerpt('describe t', 0), '>> describe t')
  assert.equal(sqlExcerpt('select a\nfrom t where', 21), 'select a from t where >>')
  const long = 'x'.repeat(100)
  assert.equal(sqlExcerpt(long, 50), `...${'x'.repeat(30)} >> ${'x'.repeat(30)}...`)
})
