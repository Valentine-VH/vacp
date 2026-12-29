import assert from 'node:assert/strict'
import test from 'node:test'
import { agentCapabilities, chatAgentOptions } from '../src/chat-agents.ts'
import { pendingChatRows } from '../src/pending-chats.ts'
import { isVahApproval, submitVahApproval } from '../src/vah-approval.ts'

const agent={id:'grant~instance',plugin:'va-harness',own:true,name:'VAH',online:true,canContinue:true,
  groups:[{id:'project',name:'Project'}],capabilities:{questions:true}}
const channel='agent-conversations/grant~instance/session'
const card={id:'call-id',kind:'approval',ownerOnly:true,items:[{id:'decision',question:'允许调用 MCP？',
  detail:'工具：files\n参数：\n{\n  "name": "demo"\n}',fixed:true,options:[{label:'允许一次'},{label:'拒绝'}]}]}
const choice=label=>[{id:'decision',selected:[label],custom:''}]

test('VAH questions require explicit support and ownership, without changing DSH defaults',()=>{
  assert.equal(agentCapabilities(agent).questions,true)
  for(const capabilities of [undefined,{}, {questions:false}, {questions:'true'}])
    assert.equal(agentCapabilities({...agent,capabilities}).questions,false)
  for(const own of [false,undefined])assert.equal(agentCapabilities({...agent,own}).questions,false)
  assert.equal(agentCapabilities({}).questions,true)
  assert.equal(agentCapabilities({plugin:'dsh',capabilities:{questions:false}}).questions,false)
})

test('only the personal writable VAH route appears in pending chats',()=>{
  const row={id:'session',deviceId:agent.id,group:'project',title:'检查文件',scope:'default',updatedAt:1}
  const options=chatAgentOptions([agent])
  const [result]=pendingChatRows([row],options)
  assert.deepEqual(result.session,{scope:'default',id:'session',group:'project'})
  assert.equal(result.option.source,'VAH')
  const shared={...row,scope:'space'}
  assert.deepEqual(pendingChatRows([shared],options),[])
  assert.deepEqual(pendingChatRows([shared],options,'space'),[])
  for(const extra of [{own:false},{canContinue:false},{capabilities:undefined},{online:false}])
    assert.deepEqual(pendingChatRows([row],chatAgentOptions([{...agent,...extra}])),[])
})

test('VAH accepts exactly one explicit decision and sends the unmodified question ID',async()=>{
  const calls=[]
  const api=async(...args)=>calls.push(args)
  for(const label of ['允许一次','拒绝']) {
    const answers=choice(label)
    assert.equal(await submitVahApproval(api,channel,card,answers),'accepted')
    assert.deepEqual(calls.at(-1),[channel+'/question','PUT',{id:card.id,answers}])
  }
  for(const answers of [[],choice(''),choice('始终允许'),[...choice('允许一次'),...choice('拒绝')],
    [{id:'decision',selected:[],custom:'允许一次'}],[{id:'decision',selected:['允许一次','拒绝'],custom:''}]])
    await assert.rejects(submitVahApproval(api,channel,card,answers))
  await assert.rejects(submitVahApproval(api,'workspaces/other/'+channel,card,choice('拒绝')))
  assert.equal(calls.length,2)
})

test('VAH does not present incomplete, free-form or non-owner approval cards',()=>{
  assert.equal(isVahApproval(card),true)
  for(const override of [{kind:'question'},{ownerOnly:false},{items:[]},{items:[...card.items,...card.items]}])
    assert.equal(isVahApproval({...card,...override}),false)
  for(const field of [{fixed:false},{id:'other'},{multiSelect:true},{detail:''},{options:[{label:'允许一次'}]}])
    assert.equal(isVahApproval({...card,items:[{...card.items[0],...field}]}),false)
})

test('expired VAH decisions are dismissed without retry, transient failures propagate',async()=>{
  for(const error of [{status:409},{code:'HTTP_409'},{status:403},{status:404},{status:410}]) {
    let attempts=0
    const api=async()=>{attempts++;throw error}
    assert.equal(await submitVahApproval(api,channel,card,choice('拒绝')),'expired')
    assert.equal(attempts,1)
  }
  await assert.rejects(submitVahApproval(async()=>{throw new Error('offline')},channel,card,choice('拒绝')),/offline/)
})
