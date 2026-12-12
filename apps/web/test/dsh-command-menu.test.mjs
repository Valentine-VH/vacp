import assert from 'node:assert/strict'
import test from 'node:test'
import { commandMenuItems, insertDshCommand, menuKeyAction } from '../src/dsh-command-menu.ts'
import { slashCommandTarget } from '../src/dsh-chat-rounds.ts'

const commands = [
  { name: 'review', description: 'Review changes', hint: '[path]' },
  { name: 'revert', description: 'Revert a change' },
  { name: 'vacp', description: 'Manage the plugin' },
]
const slash = { bulb: false, file: true, model: true }
const bulb = { ...slash, bulb: true }
const keys = items => items.map(item => item.kind + ':' + item.name)

test('the bulb shows the current host catalogue with descriptions and hints even over an ordinary draft', () => {
  const items = commandMenuItems('my notes', commands, bulb)
  assert.deepEqual(keys(items), ['command:review', 'command:revert', 'command:vacp', 'file:file', 'model:model'])
  assert.equal(items[0].description, commands[0].description)
  assert.equal(items[0].hint, commands[0].hint)
  assert.deepEqual(keys(commandMenuItems('/re', commands.slice(2), bulb)), ['command:vacp', 'file:file', 'model:model'])
})

test('typed slash filters by prefix only until the first whitespace', () => {
  assert.deepEqual(keys(commandMenuItems('/', commands, slash)), keys(commandMenuItems('', commands, bulb)))
  assert.deepEqual(keys(commandMenuItems('/RE', commands, slash)), ['command:review', 'command:revert'])
  assert.deepEqual(keys(commandMenuItems('/mo', commands, slash)), ['model:model'])
  for (const text of ['', 'a/re', '/unknown', '/review ', '/review\nnotes', '/tmp/path']) {
    assert.deepEqual(commandMenuItems(text, commands, slash), [], text)
  }
})

test('local pickers require their own capabilities and are not sent as DSH commands', () => {
  for (const mode of [bulb, slash]) {
    assert.deepEqual(commandMenuItems('/', [], { ...mode, file: false, model: false }), [])
    assert.deepEqual(keys(commandMenuItems('/', [], { ...mode, file: false })), ['model:model'])
    assert.deepEqual(keys(commandMenuItems('/', [], { ...mode, model: false })), ['file:file'])
  }
  for (const item of commandMenuItems('/', [], slash)) {
    assert.equal(slashCommandTarget('/' + item.name, []), undefined)
  }
})

test('the host owns duplicate names, including collisions with local actions', () => {
  const host = [{ name: 'model', description: 'Host models' }, ...commands, commands[0]]
  const items = commandMenuItems('/', host, slash)
  assert.deepEqual(keys(items), ['command:model', 'command:review', 'command:revert', 'command:vacp', 'file:file'])
  assert.equal(items[0].description, 'Host models')
  assert.equal(slashCommandTarget(insertDshCommand('/mo', 'model', host), host), '/model')
})

test('picking a command only replaces an empty draft or a recognised bare slash prefix', () => {
  for (const prefix of ['', '/', '/re', '/review']) {
    assert.equal(insertDshCommand(prefix, 'review', commands), '/review ')
  }
  for (const draft of ['check this\nand that', '/tmp/path', '/unknown', '/revert commit 123', '/review\nnotes']) {
    assert.equal(insertDshCommand(draft, 'review', commands), draft)
  }
})

test('navigation and completion leave IME composition, modified keys and normal typing alone', () => {
  for (const [key, action] of Object.entries({
    ArrowDown: 'next', ArrowUp: 'previous', Enter: 'pick', Tab: 'pick', Escape: 'close',
  })) {
    assert.equal(menuKeyAction({ key }), action)
    assert.equal(menuKeyAction({ key, isComposing: true }), undefined)
  }
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    assert.equal(menuKeyAction({ key: 'Enter', [modifier]: true }), undefined)
  }
  assert.equal(menuKeyAction({ key: 'Tab', shiftKey: true }), undefined)
  assert.equal(menuKeyAction({ key: 'a' }), undefined)
})
