import assert from 'node:assert/strict'
import test from 'node:test'
import {orderedDshGroups} from '../src/dsh-group-order.ts'

test('groups rank by the newest accepted send and retain catalogue order without receipts or on ties',()=>{
  const groups=['legacy','b','a','empty'].map(id=>({id}))
  const sessions=[{group:'a',lastSentAt:6},{group:'b',lastSentAt:8},{group:'a',lastSentAt:12},
    {group:'legacy',updatedAt:999},{group:'hidden',lastSentAt:99}]
  const ids=items=>items.map(item=>item.id)
  assert.deepEqual(ids(orderedDshGroups(groups,sessions)),['a','b','legacy','empty'])
  assert.deepEqual(ids(orderedDshGroups(groups,[...sessions,{group:'b',lastSentAt:12}])),['b','a','legacy','empty'])
  assert.deepEqual(ids(orderedDshGroups(groups,[])),ids(groups))
  assert.deepEqual(ids(groups),['legacy','b','a','empty'])
})
