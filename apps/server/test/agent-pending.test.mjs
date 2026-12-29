import assert from 'node:assert/strict'
import test from 'node:test'
import { WebSocket } from 'ws'
import { AgentConversationsController } from '../dist/agent-conversations.js'
import { devices, deviceKey } from '../dist/agent-presence.js'
import { pool } from '../dist/database.js'

const a='10000000-0000-4000-8000-000000000001', b='20000000-0000-4000-8000-000000000002'
const req={headers:{cookie:'vacp_session='+'a'.repeat(43)}}
const api=new AgentConversationsController()

function connect(t,checks=[]) {
  const spaces=new Set([a,b])
  t.mock.method(pool,'query',async(sql,args)=>{
    if(sql.includes('FROM vacp_sessions')) return {rows:[{id:'me'}]}
    if(sql.includes('FROM vacp_workspaces')) return {rows:[...spaces].filter(id=>!args[1] || args[1]===id).map(id=>({id,name:id}))}
    if(sql.includes('FROM vacp_plugin_accounts')) {
      checks.push([args[0],args[1]])
      return {rows:args[1]==='revoked'?[]:[{id:args[1],serviceAlias:'Host '+args[1]}]}
    }
    if(sql.includes('FROM vacp_remote_prompts')) return {rows:[]}
    throw Error('Unexpected query: '+sql)
  })
  return (workspace,routeId,items,extra={})=>{
    const key=deviceKey(workspace,routeId)
    const device={workspace,id:routeId,routeId,userId:'me',ready:true,ws:{readyState:WebSocket.OPEN},
      groups:[{id:'g',memberAccess:'operate'},{id:'view',memberAccess:'read'}],
      sessions:new Map(items.map(([id,updatedAt,flags])=>[id,{id,title:id,updatedAt,groups:['g'],question:true,...flags}])),
      ...extra}
    devices.set(key,device)
    t.after(()=>devices.delete(key))
    return device
  }
}

test('personal pending shows only actionable questions on my active devices and follows catalogue scope priority',async t=>{
  const add=connect(t)
  add(b,'phone',[['shared',100],['second',99],['shadow',98],['only-b',3]])
  add(a,'phone',[['shared',90],['second',4]])
  add('default','phone',[['shared',2],['shadow',7,{question:false}],['local',5],['desktop',8,{questionAccess:'desktop'}]])
  add('default','other',[['shared',1]])
  add(a,'theirs',[['member',12,{questionAccess:'operate'}]],{userId:'someone'})
  add(a,'offline',[['offline',11]],{ws:{readyState:WebSocket.CLOSED}})
  add(a,'revoked',[['removed',13]])
  add(a,'vah',[['unsupported',10]],{plugin:'va-harness'})
  const rows=await api.pending(req)
  assert.deepEqual(rows.map(r=>[r.deviceId,r.scope,r.group,r.id]),[
    ['phone','default','g','local'],['phone',a,'g','second'],['phone',b,'g','only-b'],
    ['phone','default','g','shared'],['other','default','g','shared']
  ])
  const catalogue=await api.catalogue(req,undefined,'phone','g')
  for (const row of rows.filter(r=>r.deviceId==='phone'))
    assert.equal(catalogue.sessions.find(s=>s.id===row.id).scope,row.scope)
  assert.deepEqual((await api.pending(req,b)).map(r=>r.id),['shared','second','shadow','only-b'])
})

test('pending checks only active routes and honours every higher priority scope on those routes',async t=>{
  const checks=[]
  const add=connect(t,checks)
  add('default','laptop',[['q',1,{question:false}]])
  add(a,'idle',[['running',2,{question:false}],['desktop',3,{questionAccess:'desktop'}]])
  add(a,'other',[['private',4,{questionAccess:'owner'}]],{userId:'other'})
  add(a,'vah',[['unsupported',5]],{plugin:'va-harness'})
  assert.deepEqual(await api.pending(req),[])
  assert.deepEqual(await api.pending(req,a),[])
  assert.deepEqual(checks,[])

  add(a,'laptop',[['q',6,{groups:['g','view']}],['other',7,{question:false}]])
  const rows=await api.pending(req)
  assert.deepEqual(checks,[[null,'laptop'],[a,'laptop']])
  assert.deepEqual(rows.map(r=>[r.id,r.scope,r.group]),[['q',a,'view']])
  checks.length=0
  assert.deepEqual((await api.pending(req,a)).map(r=>[r.id,r.group]),[['q','g']])
  assert.deepEqual(checks,[[a,'laptop']])
})

test('workspace pending requires an operable group and explicit sharing for other owners',async t=>{
  const add=connect(t)
  const member=add(a,'host',[
    ['action',9,{groups:['view','g'],questionAccess:'operate',preview:'private'}],
    ['readonly',8,{groups:['view'],questionAccess:'operate'}],
    ['owner',7,{questionAccess:'owner'}],['desktop',6,{questionAccess:'desktop'}],
    ['legacy',5],['locked',4,{questionAccess:'operate',readOnly:true}],
  ],{userId:'someone'})
  assert.deepEqual(await api.pending(req,a),[
    {scope:a,deviceId:'host',deviceName:'Host host',id:'action',group:'g',title:'action',updatedAt:9}
  ])
  member.groups[0].memberAccess='read'
  assert.deepEqual(await api.pending(req,a),[])
  await assert.rejects(api.pending(req,'30000000-0000-4000-8000-000000000003'),{status:404})
  await assert.rejects(api.pending({headers:{}}),{status:401})
})
