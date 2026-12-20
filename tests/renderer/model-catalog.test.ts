import test from 'node:test'
import assert from 'node:assert/strict'
import { groupModels } from '../../src/renderer/src/lib/modelCatalog.ts'

test('models are grouped as the model pages show them: providers, mappings, routing groups, then the free pools', () => {
  const owners = { 'deepseek-chat': 'DeepSeek', 'glm-4.6': 'GLM', 'deepseek-reasoner': 'DeepSeek', 'my-alias': 'model-mapping', 'group/coding': 'Routing Group' }
  const groups = groupModels(['kilo-free/kilo-auto/free', 'opencode-free/big-pickle', 'group/coding', 'deepseek-chat', 'my-alias', 'glm-4.6', 'unknown-model', 'deepseek-reasoner', 'deepseek-chat'], owners,
    { groups: 'Routing Groups', mappings: 'Mappings', other: 'Other models' })
  assert.deepEqual(groups.map(group => [group.label, group.models]), [
    ['DeepSeek', ['deepseek-chat', 'deepseek-reasoner']], ['GLM', ['glm-4.6']], ['Mappings', ['my-alias']], ['Routing Groups', ['group/coding']],
    ['OpenCode Free', ['opencode-free/big-pickle']], ['Kilo Free', ['kilo-free/kilo-auto/free']], ['Other models', ['unknown-model']]])
  assert.deepEqual(groupModels([], owners, { groups: 'g', mappings: 'm', other: 'o' }), [])
})
