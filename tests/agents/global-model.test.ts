import assert from 'node:assert/strict'
import test from 'node:test'
import { GLOBAL_CODEX_MODEL, globalModelConnection } from '../../src/main/agents/globalModel.ts'
import { readAccount, validateAgentChoice } from '../../src/shared/orchestration.ts'
import { readCommanderRoster } from '../../src/shared/commander.ts'

const config = { proxyHost: '0.0.0.0', proxyPort: 11434, enableApiKey: false, apiKeys: [], ollamaRouting: { forceModel: true, model: ' kilo-free/kilo-auto/free ' } }

test('the global local model connects to the running local API service and names the forced model', () => {
  assert.deepEqual(globalModelConnection({ running: true, config }), { baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'dailyworkmate-local', forced: 'kilo-free/kilo-auto/free' })
  assert.throws(() => globalModelConnection({ running: false, config }), /start it first/)
  assert.throws(() => globalModelConnection({ running: true, config: { ...config, ollamaRouting: { forceModel: false, model: 'x' } } }), /needs a forced model/)
  assert.throws(() => globalModelConnection({ running: true, config: { ...config, ollamaRouting: undefined } }), /needs a forced model/)
  // Codex asks for a model of its classic catalogue: its newer defaults offer only JavaScript code mode.
  assert.equal(GLOBAL_CODEX_MODEL, 'gpt-5.5')
})

test('the account "global" is kept for every program, always without a model; the built-in agent has no own account', () => {
  assert.deepEqual([readAccount('claude', 'global'), readAccount('codex', 'app'), readAccount('builtin', 'global'), readAccount('builtin', 'own'), readAccount('codex', 'other')], ['global', 'app', 'global', 'app', 'own'])
  assert.deepEqual(validateAgentChoice({ kind: 'codex', account: 'global', model: 'gpt-x' }), { kind: 'codex', account: 'global', model: '' })
  assert.deepEqual(validateAgentChoice({ kind: 'builtin', account: 'global', model: 'stale' }), { kind: 'builtin', account: 'global', model: '' })
  assert.deepEqual(readCommanderRoster([{ kind: 'claude', account: 'global', model: 'stale', name: 'Claude', note: '', mode: 'background' }]),
    [{ kind: 'claude', account: 'global', model: '', name: 'Claude', note: '', mode: 'background' }])
})
