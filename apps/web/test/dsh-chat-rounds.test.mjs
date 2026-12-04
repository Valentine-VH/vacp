import assert from 'node:assert/strict'
import test from 'node:test'
import { dshProgress, groupDshRounds } from '../src/dsh-chat-rounds.ts'

test('one DSH turn folds tool-bound updates and retains only the final answer', () => {
  const messages=[
    {seq:2,role:'user',text:'Find the result'},
    {seq:4,role:'assistant',turn:1,text:'Checking the file',tools:true},
    {seq:7,role:'user',text:'Use the revised file'},
    {seq:9,role:'assistant',turn:1,text:'The final result'},
    {seq:10,role:'assistant',turn:1,text:''},
  ]
  const [round]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1},{seq:11,type:'turn/end',turn:1}],false)
  assert.equal(round.answer.text,'The final result')
  assert.deepEqual(round.progress.map(entry=>entry.text),['Checking the file'])
  assert.equal(round.position,10)
})

test('a new active round keeps the previous answer and does not promote tool narration', () => {
  const messages=[
    {seq:2,role:'assistant',turn:1,text:'Previous answer'},
    {seq:5,role:'user',text:'Next question'},
    {seq:6,role:'assistant',turn:2,text:'Looking up details',tools:true},
  ]
  const rounds=groupDshRounds(messages,[{seq:4,type:'turn/start',turn:2}],true)
  assert.equal(rounds[0].answer.text,'Previous answer')
  assert.equal(rounds[1].answer,undefined)
  assert.equal(rounds[1].active,true)
})

test('progress stays in publication order, pairing a tool result with its original call',()=>{
  const [round]=groupDshRounds([
    {seq:1,role:'user',text:'Review the file'},
    {seq:2,role:'assistant',text:'I will check the imports',tools:true},
    {seq:5,role:'assistant',text:'I found a duplicate import',tools:true},
    {seq:10,role:'assistant',text:'The final report'},
  ],[],true)
  const steps=dshProgress(round.progress,[
    {seq:2,type:'assistant/message'},
    {seq:3,type:'tool/call',name:'read',callId:'one'},
    {seq:6,type:'tool/call',name:'check',callId:'two'},
    {seq:7,type:'tool/result',result:'error',callId:'one',duration:50},
  ],true)
  assert.equal(round.answer.text,'The final report')
  assert.deepEqual(steps.map(({kind,seq})=>[kind,seq]),[['note',2],['tool',3],['note',5],['tool',6]])
  assert.equal(steps[1].name,'read')
  assert.equal(steps[1].status,'error')
  assert.equal(steps[3].status,'loading')
})
