// WP12 review fix 6: the Ollama page loads routing groups with a loading state and reloads them on
// every configuration change (saving groups on the Models page broadcasts config:changed).
// Source wiring only; the rendered flow is covered by scripts/check-ollama-ui.cjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const page = readFileSync('src/renderer/src/pages/OllamaNodes.tsx', 'utf8')

test('a forced group is not judged unavailable before the groups have loaded', () => {
  assert.match(page, /const \[routingGroupsLoaded, setRoutingGroupsLoaded\] = useState\(false\)/)
  const warning = page.split('\n').find(line => line.includes("t('ollama.routing.modelUnavailable')}</p>"))
  assert.ok(warning, 'the unavailable warning is rendered')
  assert.match(warning, /\(routingGroupsLoaded \|\| !isRoutingGroupModel\(routing\.model\)\)/)
  assert.match(page, /finally \{\s*if \(version === routingGroupsVersion\.current\) setRoutingGroupsLoaded\(true\)/)
})

test('routing groups are fetched again on every configuration change, latest fetch wins', () => {
  assert.match(page, /window\.electronAPI\.config\?\.onConfigChanged\?\.\(\(\) => \{ void loadRoutingGroups\(\) \}\)/)
  assert.match(page, /unsubscribe\?\.\(\)/)
  assert.match(page, /const version = \+\+routingGroupsVersion\.current/)
  assert.match(page, /if \(version === routingGroupsVersion\.current\) \{ setRoutingGroups\(groups\)/)
  assert.match(page, /if \(version === routingGroupsVersion\.current\) setRoutingGroupsError\(/)
})
