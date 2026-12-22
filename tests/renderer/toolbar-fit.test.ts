import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stepList, stepsNeeded, TOOLBAR_STEPS } from '../../src/renderer/src/lib/toolbarFit.ts'

test('the toolbar gives up only as much text as it must', () => {
  assert.equal(stepsNeeded(() => true), 0, 'everything is shown when it fits')
  assert.equal(stepsNeeded(steps => steps >= 3), 3)
  const tried: number[] = []
  assert.equal(stepsNeeded(steps => { tried.push(steps); return false }), TOOLBAR_STEPS, 'the last step stays when nothing fits')
  assert.deepEqual(tried, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(stepList(0), '')
  assert.equal(stepList(3), '1 2 3')
})

test('every step has a rule in the style sheet', () => {
  const css = readFileSync('src/renderer/src/index.css', 'utf8')
  for (let step = 1; step <= TOOLBAR_STEPS; step++) assert.ok(css.includes(`.app-topbar[data-compact~="${step}"]`), 'step ' + step)
})
