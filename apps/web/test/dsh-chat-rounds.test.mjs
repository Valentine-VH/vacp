import assert from 'node:assert/strict'
import test from 'node:test'
import { dshProgress, groupDshRounds } from '../src/dsh-chat-rounds.ts'

test('one DSH turn folds tool-bound updates and retains only the final answer', () => {
  const messages=[
    {seq:2,role:'user',text:'Find the result'},
    {seq:4,role:'assistant',turn:1,text:'Checking the file',tools:true},
    {seq:5,role:'assistant',turn:1,text:'The final result'},
    {seq:6,role:'assistant',turn:1,text:''},
  ]
  const [round]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1},{seq:7,type:'turn/end',turn:1}],false)
  assert.equal(round.answer.text,'The final result')
  assert.deepEqual(round.progress.map(entry=>entry.text),['Checking the file'])
  assert.equal(round.position,6)
})

test('a mid-turn steering message splits the turn into a new bubble group', () => {
  const messages=[
    {seq:2,role:'user',text:'Find the result'},
    {seq:4,role:'assistant',turn:1,text:'Checking the file',tools:true},
    {seq:7,role:'user',text:'Use the revised file'},
    {seq:9,role:'assistant',turn:1,text:'The final result'},
    {seq:10,role:'assistant',turn:1,text:''},
  ]
  const [first,steered]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1},{seq:11,type:'turn/end',turn:1}],true)
  assert.equal(first.answer,undefined)
  assert.deepEqual(first.progress.map(entry=>entry.text),['Checking the file'])
  assert.equal(first.after,2)
  assert.equal(first.active,false)
  assert.equal(first.position,4)
  assert.equal(steered.after,7)
  assert.equal(steered.answer.text,'The final result')
  assert.equal(steered.active,true)
  assert.equal(steered.position,Infinity)
})

test('a steering message with no replies yet still opens an active round for the new input', () => {
  const messages=[
    {seq:2,role:'user',text:'Start'},
    {seq:3,role:'assistant',turn:1,text:'Working on it'},
    {seq:6,role:'user',text:'Steer now'},
  ]
  const [first,steered]=groupDshRounds(messages,[{seq:1,type:'turn/start',turn:1}],true)
  assert.equal(first.answer.text,'Working on it')
  assert.equal(first.active,false)
  assert.equal(steered.after,6)
  assert.equal(steered.active,true)
  assert.equal(steered.replies.length,0)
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

test('the truncated turn retains its last partial reply, including a reply carrying tool calls',()=>{
  const [first,next]=groupDshRounds([
    {seq:1,role:'user',text:'Start'},
    {seq:2,role:'assistant',turn:1,text:'Checking',tools:true},
    {seq:4,role:'assistant',turn:1,text:'The partial result',tools:true},
    {seq:5,role:'assistant',turn:1,text:'',outputLimited:true},
    {seq:6,role:'user',text:'继续'},
    {seq:7,role:'assistant',turn:2,text:'Continued'},
  ],[],false)
  assert.equal(first.answer.text,'The partial result')
  assert.equal(first.outputLimited,true)
  assert.equal(first.position,5)
  assert.deepEqual(first.progress.map(message=>message.text),['Checking'])
  assert.equal(next.outputLimited,false)
  assert.equal(next.answer.text,'Continued')
})
