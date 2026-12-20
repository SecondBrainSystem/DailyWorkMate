import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesShortcut, shortcutLabel } from '../../src/renderer/src/lib/shortcuts.ts'

const key = (code: string, modifiers: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}, value = '') =>
  ({ key: value, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers })

test('Mod is Ctrl on Windows and Linux, ⌘ on macOS, matched by physical key', () => {
  assert.equal(matchesShortcut(key('KeyN', { ctrlKey: true }, 'n'), 'Mod+N', false), true)
  assert.equal(matchesShortcut(key('KeyN', { ctrlKey: true }, 'ん'), 'Mod+N', false), true, 'input methods and layouts do not change the key')
  assert.equal(matchesShortcut(key('KeyN', { metaKey: true }), 'Mod+N', false), false)
  assert.equal(matchesShortcut(key('KeyN', { metaKey: true }), 'Mod+N', true), true)
  assert.equal(matchesShortcut(key('KeyN', { ctrlKey: true }), 'Mod+N', true), false, 'Ctrl+N on macOS stays with the text field')
})

test('extra modifiers never match, so Ctrl+Shift+N and Alt+Shift+= keep their own meaning', () => {
  assert.equal(matchesShortcut(key('KeyN', { ctrlKey: true, shiftKey: true }), 'Mod+N', false), false)
  assert.equal(matchesShortcut(key('KeyH', { ctrlKey: true, altKey: true }), 'Mod+H', false), false)
  assert.equal(matchesShortcut(key('Digit1', { altKey: true }), 'Alt+1', false), true)
  assert.equal(matchesShortcut(key('Digit1', { altKey: true, shiftKey: true }), 'Alt+1', false), false)
  assert.equal(matchesShortcut(key('Slash', { ctrlKey: true }), 'Mod+/', false), true)
  assert.equal(matchesShortcut(key('Comma', { ctrlKey: true }), 'Mod+,', false), true)
})

test('Esc matches only without modifiers', () => {
  assert.equal(matchesShortcut(key('Escape', {}, 'Escape'), 'Escape', false), true)
  assert.equal(matchesShortcut(key('Escape', { shiftKey: true }, 'Escape'), 'Escape', false), false)
})

test('labels follow the platform', () => {
  assert.equal(shortcutLabel('Mod+N', false), 'Ctrl+N')
  assert.equal(shortcutLabel('Mod+N', true), '⌘N')
  assert.equal(shortcutLabel('Alt+2', true), '⌥2')
  assert.equal(shortcutLabel('Escape', false), 'Esc')
})

test('shortcut handling: the key is matched before the page is searched, Esc leaves other fields alone, and Ctrl+/ closes its own list', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../../src/renderer/src/lib/shortcuts.ts', import.meta.url), 'utf8')
  const handler = source.slice(source.indexOf('const handle = (event: KeyboardEvent)'))
  assert.ok(handler.indexOf('matchesShortcut(event, item.keys)') < handler.indexOf('dialogOpen()'), 'no document query for keys that are not shortcuts')
  assert.match(handler, /\(!dialog \|\| item\.inDialog\)/)
  const list = readFileSync(new URL('../../src/renderer/src/components/layout/ShortcutsDialog.tsx', import.meta.url), 'utf8')
  assert.match(list, /keys: 'Mod\+\/', inTerminal: true, inDialog: true, when: \(\) => useShortcutHelp\.getState\(\)\.open \|\| !dialogOpen\(\)/)
  for (const page of ['Companion.tsx', 'Chat.tsx']) {
    const text = readFileSync(new URL('../../src/renderer/src/pages/' + page, import.meta.url), 'utf8')
    assert.match(text, /keys: 'Escape', when: event => [^\n]*!inOtherField\(event\.target, (composer|inputRef)\.current\)/, page)
    // Text copied together with a picture of itself is pasted as text.
    assert.match(text, /event\.clipboardData\.getData\('text\/plain'\)\) return/, page)
  }
})
