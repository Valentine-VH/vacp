import test from 'node:test'
import assert from 'node:assert/strict'
import {chatTimeline,groupActivities,teamTimeline} from '../src/components/chat/execution-timeline.ts'
import {groupDshRounds} from '../src/dsh-chat-rounds.ts'

test('one DSH answer keeps the final text, choices and interrupted output outside the timeline',()=>{
  const [round]=groupDshRounds([
    {seq:1,role:'user',text:'go'},
    {seq:2,role:'assistant',turn:1,text:'正在检查',tools:true,reasoning:'detail'},
    {seq:4,role:'assistant',turn:1,text:'A. a\nB. b',tools:true},
    {seq:6,role:'assistant',turn:1,text:'已完成'},
  ],[],false)
  const {events,body}=chatTimeline(round.replies,[{seq:3,kind:'tool',name:'read',detail:'foo.ts'}],false)
  assert.equal(body,'A. a\nB. b\n\n已完成')
  assert.deepEqual(events.map(e=>e.title),['思考','进度','读取文件'])
  assert.equal(events[1].detail,'正在检查')
  assert.equal(chatTimeline([{seq:1,text:'部分答案',tools:true,outputLimited:true}],[],true).body,'部分答案')
  assert.equal(chatTimeline([{seq:1,text:'已中断',tools:true}],[],false).body,'已中断')
})

test('Team and Chat use consistent labels and only adjacent successful reads group',()=>{
  const names=['read','read','grep','shell','edit','subagent','mcp_test']
  const team=teamTimeline(names.map(text=>({kind:'tool',text})))
  const chat=chatTimeline([],names.map((name,seq)=>({kind:'tool',name,seq})),true)
  assert.deepEqual(team.map(e=>e.title),chat.events.map(e=>e.title))
  assert.equal(groupActivities(team).length,6)
  team[1].status='error'
  assert.equal(groupActivities(team).length,7)
})

test('old history restores tools without duplicating the live trace',()=>{
  const replies=[1,8].map(seq=>({seq,text:'',toolCalls:[{name:'read',detail:String(seq)}]}))
  const {events}=chatTimeline(replies,[{seq:9,kind:'tool',name:'read',detail:'8'}],false,8)
  assert.deepEqual(events.map(item=>item.detail),['1','8'])
})
