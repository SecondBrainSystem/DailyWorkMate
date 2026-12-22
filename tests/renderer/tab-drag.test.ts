import assert from 'node:assert/strict'
import test from 'node:test'
import { dropIndex, moveTarget } from '../../src/renderer/src/lib/tabDrag.ts'
import { moveBefore } from '../../src/shared/terminalTabs.ts'

const tabs = [{ left: 0, width: 100 }, { left: 105, width: 60 }, { left: 170, width: 200 }]
test('a dragged tab lands past the tabs whose middle its leading edge crossed', () => {
  assert.equal(dropIndex(tabs, 0, 0), 0)
  assert.equal(dropIndex(tabs, 0, 30), 0, 'right edge at 130, the next middle is 135')
  assert.equal(dropIndex(tabs, 0, 40), 1)
  assert.equal(dropIndex(tabs, 0, 175), 2)
  assert.equal(dropIndex(tabs, 2, -30), 2, 'left edge at 140')
  assert.equal(dropIndex(tabs, 2, -40), 1)
  assert.equal(dropIndex(tabs, 2, -170), 0)
})
test('the order after a move, also when nothing moves or a tab is gone', () => {
  const ids = ['a', 'b', 'c'], items = ids.map(id => ({ id }))
  const order = (from: number, to: number) => moveBefore(items, ids[from], moveTarget(ids, from, to)).map(item => item.id).join('')
  assert.equal(order(0, 1), 'bac'); assert.equal(order(0, 2), 'bca'); assert.equal(order(2, 0), 'cab'); assert.equal(order(2, 1), 'acb'); assert.equal(order(1, 0), 'bac')
  assert.equal(moveBefore(items, 'b', 'c'), items); assert.equal(moveBefore(items, 'c'), items); assert.equal(moveBefore(items, 'a', 'a'), items)
  assert.equal(moveBefore(items, 'x', 'a'), items); assert.equal(moveBefore(items, 'a', 'x'), items)
  assert.deepEqual(items.map(item => item.id), ids, 'the list itself is not changed')
})
