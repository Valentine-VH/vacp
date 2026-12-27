import assert from 'node:assert/strict'
import test from 'node:test'
import {chatAgents,chatAgentOptions,matchesChatAgent,recentAgentLabels} from '../src/dsh-chat-agents.ts'
import {loginDevices,deviceStatus,isOnline} from '../src/agent-devices.ts'

const user={id:'owner',email:'owner@example.test'}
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
  assert.equal(option.name,'VAH · Laptop')
  assert.equal(option.loginCount,1)
  assert.ok(matchesChatAgent(option,'VAH'))
  assert.equal(recentAgentLabels(choices).get(agent.id),'VAH · Laptop · 登录 grant')
  assert.equal(choices.find(c=>c.value===dsh.id).name,'Laptop')
  assert.equal(deviceStatus(rows[0]),'在线')
  assert.equal(isOnline(rows[0]),true)
  assert.equal(chatAgents([agent],rows,user,true).single,agent.id)
  assert.equal(chatAgents([{...agent,own:false}],[],user,true).devices.length,0)
  assert.equal(chatAgents([],rows,{id:'peer',email:'peer@example.test'},false).devices.length,0)
  assert.equal(chatAgents([],loginDevices([{...login,instances:[{id:instanceId,online:false}]}]),user,false).devices[0].online,false)
})
