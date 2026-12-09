// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyBaseUrl,
  classifyClaudeAttachEnv,
  claudeManagedSettingsPath,
  jsonParseErrorPosition,
} from '../../hypaware-core/plugins-workspace/claude/src/attach_diagnostics.js'

test('classifyBaseUrl keeps only the host, and tells loopback apart', () => {
  assert.deepEqual(classifyBaseUrl(undefined), { set: false, loopback: false, host: null })
  assert.deepEqual(classifyBaseUrl('  '), { set: false, loopback: false, host: null })
  assert.deepEqual(classifyBaseUrl('http://127.0.0.1:8787'), { set: true, loopback: true, host: '127.0.0.1' })
  assert.deepEqual(classifyBaseUrl('http://localhost:1'), { set: true, loopback: true, host: 'localhost' })
  assert.deepEqual(
    classifyBaseUrl('https://user:sk-secret@llm.example.com/v1?key=abc'),
    { set: true, loopback: false, host: 'llm.example.com' }
  )
  // Unparseable: set, but no host to report.
  assert.deepEqual(classifyBaseUrl('not a url sk-secret'), { set: true, loopback: false, host: null })
})

test('classifyClaudeAttachEnv reports routing as context and warns only on capture risks', () => {
  const quiet = classifyClaudeAttachEnv({}, { managedSettingsPresent: false })
  assert.deepEqual(quiet.findings, [])
  assert.equal(quiet.routing.anthropic_base_url_set, false)
  assert.equal(quiet.routing.claude_code_use_bedrock, false)

  const busy = classifyClaudeAttachEnv({
    ANTHROPIC_BASE_URL: 'https://gw.example.com',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '0',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://collector.example.com',
  }, { managedSettingsPresent: true })
  assert.equal(busy.routing.anthropic_base_url_host, 'gw.example.com')
  assert.equal(busy.routing.anthropic_base_url_loopback, false)
  assert.equal(busy.routing.claude_code_use_bedrock, true)
  assert.equal(busy.routing.claude_code_use_vertex, false)
  assert.deepEqual(busy.findings.map((f) => f.error_kind), ['managed_settings_present', 'otlp_endpoint_override'])
  assert.equal(busy.findings[1].env_keys, 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT')
  // No value reaches the log record.
  assert.ok(!JSON.stringify(busy).includes('collector.example.com'))
})

test('claudeManagedSettingsPath names the per-platform file', () => {
  assert.equal(claudeManagedSettingsPath('darwin'), '/Library/Application Support/ClaudeCode/managed-settings.json')
  assert.equal(claudeManagedSettingsPath('linux'), '/etc/claude-code/managed-settings.json')
  assert.equal(claudeManagedSettingsPath('aix'), undefined)
})

test('jsonParseErrorPosition reads the position and never the snippet', () => {
  /** @type {unknown} */
  let err
  try { JSON.parse('{"env": {"ANTHROPIC_API_KEY": "sk-secret",}}') } catch (e) { err = e }
  const pos = jsonParseErrorPosition(err)
  assert.equal(typeof pos.position, 'number')
  assert.ok(!JSON.stringify(pos).includes('sk-secret'))
  assert.deepEqual(jsonParseErrorPosition(undefined), { position: null, line: null, column: null })
})
