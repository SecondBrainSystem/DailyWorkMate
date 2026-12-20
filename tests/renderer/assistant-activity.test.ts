import test from 'node:test'
import assert from 'node:assert/strict'
import { assistantActivity, unseenReply } from '../../src/renderer/src/lib/assistantActivity.ts'

test('a running reply is working, and waiting while it needs the user', () => {
  assert.equal(assistantActivity({ busy: true, waiting: false, unseen: null }), 'working')
  assert.equal(assistantActivity({ busy: true, waiting: true, unseen: null }), 'waiting')
  // A new reply starts by clearing the previous result, but a stale one never hides the running state.
  assert.equal(assistantActivity({ busy: true, waiting: false, unseen: 'done' }), 'working')
})

test('an idle chat shows the unseen result, or nothing', () => {
  assert.equal(assistantActivity({ busy: false, waiting: false, unseen: 'done' }), 'done')
  assert.equal(assistantActivity({ busy: false, waiting: false, unseen: 'error' }), 'error')
  assert.equal(assistantActivity({ busy: false, waiting: false, unseen: null }), 'idle')
  // An approval card left without a running reply is not a background request.
  assert.equal(assistantActivity({ busy: false, waiting: true, unseen: null }), 'idle')
})

test('only a reply that ended out of sight leaves a mark', () => {
  assert.equal(unseenReply({ chatShown: false, aborted: false, answered: true, failed: false }), 'done')
  assert.equal(unseenReply({ chatShown: false, aborted: false, answered: true, failed: true }), 'error')
  assert.equal(unseenReply({ chatShown: true, aborted: false, answered: true, failed: false }), null, 'seen as it finished')
  assert.equal(unseenReply({ chatShown: false, aborted: true, answered: true, failed: false }), null, 'stopped by the user')
  assert.equal(unseenReply({ chatShown: false, aborted: false, answered: false, failed: true }), null, 'failed before a reply was added')
})
