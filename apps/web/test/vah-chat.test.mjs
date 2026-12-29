import assert from 'node:assert/strict'
import test from 'node:test'
import {agentCapabilities,agentChatPath,agentSources,chatAgents,chatAgentOptions,chatStorageKey,matchesChatAgent,recentAgentLabels} from '../src/chat-agents.ts'
import {loginDevices,deviceStatus,isOnline} from '../src/agent-devices.ts'

const user={id:'owner',email:'owner@example.test'}
test('both providers are selectable even before the first login, with distinct limits',()=>{
  assert.deepEqual(agentSources,['VAH','DSH'])
  const legacy=agentCapabilities({})
  assert.equal(legacy.maxLength,32000)
  assert.ok(legacy.queue)
  const restricted=agentCapabilities({plugin:'dsh',capabilities:{queue:false,attachments:false,maxLength:4000}})
  assert.equal(restricted.queue,false)
  assert.equal(restricted.attachments,false)
  assert.equal(restricted.maxLength,4000)
  const personal=agentCapabilities({plugin:'va-harness',capabilities:{queue:true,maxLength:32000,attachments:true}})
  assert.equal(personal.maxLength,16000)
  assert.equal(personal.queue || personal.attachments || personal.subagents || personal.statusRefresh,false)
  assert.deepEqual(chatAgents([{plugin:'other',own:true,groups:[{}]}],[],user,false).devices,[])
})

test('neutral Chat routes preserve persisted channel identities for both scopes',()=>{
  for(const scope of ['default','space']){
    const prefix=scope==='default'?'':'workspaces/space/'
    const route=agentChatPath(scope)+'/login~instance/session'
    assert.equal(route,prefix+'agent-conversations/login~instance/session')
    assert.equal(chatStorageKey(route),prefix+'dsh-conversations/login~instance/session')
    assert.equal(chatStorageKey(chatStorageKey(route)),chatStorageKey(route))
  }
})
const instanceId='60ea90e9-ed64-4b29-9066-e2c074447e99'
const vault={id:'grant',userId:user.id,email:user.email,plugin:'va-harness',device:'VAH',status:'active'}
const agent={...vault,own:true,id:'grant~'+instanceId,instanceId,name:'VAH',hostName:'Laptop',
  groups:[{id:'workspace',name:'Example'}],supportsGroups:true}

test('VAH appears only on opt-in and stays distinct from DSH on the same host',()=>{
  assert.deepEqual(chatAgents([],loginDevices([vault]),user,false).devices,[])
  const login={...vault,instances:[{id:instanceId,hostName:agent.hostName,online:true}]}
  const rows=loginDevices([login])
  const dsh={...agent,id:'dsh~'+instanceId,plugin:'dsh',name:'DSH'}
  const choices=chatAgentOptions(chatAgents([agent,dsh],rows,user,false).devices)
  const option=choices.find(c=>c.value===agent.id)
  assert.equal(option.name,'Laptop')
  assert.equal(option.sourceName,'VAH · Laptop')
  assert.equal(option.displayName,'Laptop')
  assert.equal(option.source,'VAH')
  assert.equal(option.loginCount,1)
  assert.ok(matchesChatAgent(option,'VAH'))
  assert.equal(recentAgentLabels(choices).get(agent.id),'VAH · Laptop · 登录 grant')
  assert.equal(choices.find(c=>c.value===dsh.id).name,'Laptop')
  assert.equal(recentAgentLabels(choices).get(dsh.id),'DSH · Laptop · 登录 dsh')
  assert.equal(deviceStatus(rows[0]),'在线')
  assert.equal(isOnline(rows[0]),true)
  assert.equal(chatAgents([agent],rows,user,true).single,agent.id)
  assert.equal(chatAgents([{...agent,own:false}],[],user,true).devices.length,0)
  assert.equal(chatAgents([],rows,{id:'peer',email:'peer@example.test'},false).devices.length,0)
  assert.equal(chatAgents([],loginDevices([{...login,instances:[{id:instanceId,online:false}]}]),user,false).devices[0].online,false)
})

test('source follows the connector, including legacy DSH, not the alias or host',()=>{
  const [legacy,vah]=chatAgentOptions([
    {...agent,plugin:undefined,id:'a',serviceAlias:'VAH'}, {...agent,id:'b',serviceAlias:'DSH'},
  ])
  assert.equal(legacy.source,'DSH')
  assert.equal(vah.source,'VAH')
  assert.equal(legacy.sourceName,'DSH · VAH')
  assert.equal(vah.sourceName,'VAH · DSH')
  assert.ok(matchesChatAgent(chatAgentOptions([{...agent,plugin:undefined,name:'Laptop'}])[0],'dsh Laptop'))
})

test('opening a synced agent, continuing a session and creating one are independent',()=>{
  const choice=(extra)=>chatAgentOptions([{...agent,...extra}])[0]
  const read=choice({canContinue:false})
  assert.equal(read.ready,true)
  assert.equal(read.status,'仅查看')
  assert.equal(choice({}).status,'已同步')
  assert.equal(choice({canContinue:true}).status,'可续聊')
  assert.equal(choice({canContinue:false,groups:[{...agent.groups[0],canCreate:true}]}).status,'可新建')
  assert.equal(choice({canContinue:true,online:false}).status,'Chat 离线')
  assert.equal(choice({canContinue:true,chatAllowed:false}).status,'Chat 未授权')
  const groups=[{...agent.groups[0],memberAccess:'read'}]
  assert.equal(choice({plugin:'dsh',own:false,groups}).status,'仅查看')
  assert.equal(choice({plugin:'dsh',own:true,groups}).status,'可会话')
})
