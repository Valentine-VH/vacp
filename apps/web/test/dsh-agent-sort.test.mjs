import assert from 'node:assert/strict'
import test from 'node:test'
import {orderAgents,readAgentSort} from '../src/dsh-agent-sort.ts'

const sample=[
  {id:'old',option:{name:'Agent 10',label:'Alias B'},joinedAt:'2026-01-02T12:00:00Z'},
  {id:'missing',option:{name:'Agent 2',label:'Alias C'}},
  {id:'new',option:{name:'agent 1',label:'Alias A'},joinedAt:'2026-01-03T01:00:00+08:00'},
  {id:'old2',option:{name:'Agent 10',label:'Alias 0'},joinedAt:'2026-01-02T12:00:00Z'},
  {id:'invalid',option:{label:'Agent 12'},joinedAt:'unavailable'},
]
const ids=sort=>orderAgents(sample,sort).map(row=>row.id)

test('defaults to existing order and validates the saved sort preference',()=>{
  assert.equal(readAgentSort(), 'default')
  assert.equal(readAgentSort('date'), 'default')
  assert.equal(readAgentSort('joined-desc'), 'joined-desc')
  assert.equal(orderAgents(sample,'default'),sample)
})

test('ranks displayed names naturally in both directions without changing the input or tie order',()=>{
  assert.deepEqual(ids('name-asc'),['new','missing','old','old2','invalid'])
  assert.deepEqual(ids('name-desc'),['invalid','old','old2','missing','new'])
  assert.deepEqual(ids('default'),['old','missing','new','old2','invalid'])
})

test('ranks registration instants in both directions and puts unknown dates last',()=>{
  assert.deepEqual(ids('joined-asc'),['old','old2','new','missing','invalid'])
  assert.deepEqual(ids('joined-desc'),['new','old','old2','missing','invalid'])
})
