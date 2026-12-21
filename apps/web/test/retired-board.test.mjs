import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mobilePages } from '@vacp/mobile-workbench/routes'
import { mobilePage, secureWorkbenchUrl, webEntry, workbenchUrl } from '../src/mobile/entry.ts'
import { notificationDestination } from '../src/mobile/conversation-index.ts'

test('mobile navigation has four destinations and old board bookmarks open Team', () => {
  const visible = mobilePages.filter(tab => mobilePage(tab.id) === tab.id)
  assert.deepEqual(visible.map(tab => tab.id), ['chat', 'agent-teams', 'agent', 'more'])
  const address = new URL('https://example.org/m/#projects?ignored=1')
  assert.equal(webEntry(address, true, true, [{key:'projects'}]), 'workbench')
  assert.equal(workbenchUrl('#projects'), '/m/#agent-teams')
  assert.equal(secureWorkbenchUrl(address.origin, address.hash), 'https://example.org/m/#agent-teams')
})

test('legacy task IDs are never used as Team room IDs', () => {
  assert.deepEqual(notificationDestination({kind:'task', id:'old-task'}),
    {page:'agent-teams', roomId:undefined})
  assert.deepEqual(notificationDestination({kind:'room', id:'room-1'}),
    {page:'agent-teams', roomId:'room-1'})
  const session = {kind:'chat', id:'session', deviceId:'device', group:'main', view:'mine'}
  assert.deepEqual(notificationDestination(session), {page:'chat', session})
})
