// WP12 review fix 6, moved with the forced model: the global forced model (now on API service →
// basic configuration) loads its model list, routing groups included, with a loading state and
// reloads it on every configuration change (saving groups on the Models page broadcasts config:changed).
// Source wiring only; the rendered flow is covered by the UI check scripts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const panel = readFileSync('src/renderer/src/components/proxy/ForcedModelConfig.tsx', 'utf8')
const options = readFileSync('src/renderer/src/lib/forcedModel.ts', 'utf8')
const ollamaPage = readFileSync('src/renderer/src/pages/OllamaNodes.tsx', 'utf8')
const proxyPage = readFileSync('src/renderer/src/pages/ProxySettings.tsx', 'utf8')

test('a saved forced model is not judged unavailable before the model list has loaded', () => {
  assert.match(panel, /const \[loaded, setLoaded\] = useState\(false\)/)
  assert.match(panel, /const unavailable = Boolean\(routing\.model\) && loaded && !loading && !selected/)
  const warning = panel.split('\n').find(line => line.includes("t('ollama.routing.modelUnavailable')") && line.includes('role="status"'))
  assert.ok(warning, 'the unavailable warning is rendered')
  assert.match(warning, /unavailable \?/)
  assert.match(panel, /finally \{\s*if \(version === loadVersion\.current\) \{ setLoading\(false\); setLoaded\(true\) \}/)
})

test('the model list is fetched again on every configuration change, latest fetch wins', () => {
  assert.match(panel, /window\.electronAPI\.config\?\.onConfigChanged\?\.\(\(\) => \{ void load\(\) \}\)/)
  assert.match(panel, /unsubscribe\?\.\(\)/)
  assert.match(panel, /const version = \+\+loadVersion\.current/)
  assert.match(panel, /if \(version !== loadVersion\.current\) return/)
  // Groups, free pools, Ollama models and configured provider models each fail on their own.
  assert.match(options, /Promise\.allSettled\(\[/)
  assert.match(options, /api\.routingGroups\.get\(\)/)
  assert.match(options, /api\.ollama\.routingModels\(refreshFree\)/)
  assert.match(options, /api\.providers\.getEffectiveModels\(provider\.id\)/)
})

test('the forced model lives in the basic proxy settings; the Ollama page only points there', () => {
  assert.match(proxyPage, /<ForcedModelConfig \/>/)
  assert.doesNotMatch(ollamaPage, /toggleForceModel/)
  assert.doesNotMatch(ollamaPage, /selectRoutingModel/)
  assert.match(ollamaPage, /<JumpLink to=\{FORCED_MODEL_SETTING\}/)
  // Route original model and the node choice stay on the Ollama page.
  assert.match(ollamaPage, /toggleOriginalModel/)
  assert.match(ollamaPage, /aria-label=\{t\('ollama\.routing\.selectNode'\)\}/)
  // The page follows configuration changes, e.g. a forced model set on the API service page.
  assert.match(ollamaPage, /onConfigChanged\?\.\(next => \{ setConfig\(next\) \}\)/)
})
