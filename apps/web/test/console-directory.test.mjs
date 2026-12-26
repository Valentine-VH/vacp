import { test } from 'node:test'
import assert from 'node:assert/strict'
import { consoleDirectory, systemSections } from '../../server/src/console-directory.ts'
import { findPages, preferredSpace, rememberSpace, visiblePages } from '../src/navigation.ts'

const keys = pages => pages.map(page => page.key)

test('the console directory keeps unique page links without a separate project board', () => {
  const ids = keys(consoleDirectory)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(!ids.includes('projects'))
  assert.ok(ids.every(id => /^[a-z-]+$/.test(id)))
  assert.deepEqual(ids.filter(id => id.startsWith('system-')), keys(systemSections))
})

test('navigation separates platform privileges from workspace access', () => {
  const signedIn = keys(visiblePages(consoleDirectory, false))
  assert.deepEqual(signedIn, ['chat','workspace','apps'])
  const superOnly = keys(visiblePages(consoleDirectory, true))
  assert.deepEqual(superOnly, [...signedIn, ...keys(systemSections)])
  const member = keys(visiblePages(consoleDirectory, false, ['workspace:read']))
  assert.ok(member.includes('agent-teams') && member.includes('mcp'))
  assert.ok(!member.includes('models') && !member.includes('system-status'))
  const owner = keys(visiblePages(consoleDirectory, false, ['members:manage']))
  assert.ok(owner.includes('models') && !owner.includes('system-users'))
})

test('finder matches task names and mixed-case keywords within the visible pages only', () => {
  const member = visiblePages(consoleDirectory, false, ['workspace:read'])
  assert.deepEqual(keys(findPages(member, 'VAH 下载')), ['va-harness'])
  assert.deepEqual(keys(findPages(member, 'Vector Agent Harness')), ['va-harness'])
  assert.equal(member.find(item => item.key === 'va-harness').label, 'Vector Agent Harness')
  assert.deepEqual(keys(findPages(member, '重新派发')), ['agent-teams'])
  assert.equal(findPages(member, 'Agent')[0].key, 'agent')
  assert.equal(findPages(member, 'MCP服务')[0].key, 'mcp')
  assert.deepEqual(findPages(member, '白名单'), [])
  assert.deepEqual(keys(findPages(consoleDirectory, '注册邮箱域白名单')), ['system-status'])
  assert.deepEqual(keys(findPages(consoleDirectory, '  api   KEY  ')), ['models'])
  assert.deepEqual(keys(findPages(consoleDirectory, '  ')), keys(consoleDirectory))
})

test('workspace selection is scoped by server and account and checked against current membership', t => {
  const cache = new Map()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: key => cache.get(key), setItem: (key,value) => cache.set(key,value) },
  })
  const spaces = [{id:'a'}, {id:'b'}]
  rememberSpace('one','user','b')
  assert.equal(preferredSpace(spaces,'one','user').id,'b')
  assert.equal(preferredSpace(spaces,'two','user').id,'a')
  assert.equal(preferredSpace(spaces,'one','other').id,'a')
  assert.equal(preferredSpace(spaces,'one','user','a').id,'a')
  assert.equal(preferredSpace(spaces.slice(0,1),'one','user').id,'a')
  assert.equal(preferredSpace([],'one','user'),undefined)
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, get() {throw Error('blocked')}})
  rememberSpace('one','user','b')
  assert.equal(preferredSpace(spaces,'one','user').id,'a')
})
