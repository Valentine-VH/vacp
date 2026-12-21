import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {setImmediate} from 'node:timers/promises'
import {devices,deviceKey} from '../dist/agent-presence.js'
import {pool} from '../dist/database.js'
import {DshConversationsController} from '../dist/dsh-conversations.js'
import {rewriteMobileUrl} from '../dist/mobile-access.js'

test('two browsers and Android share a follow with independent cache, revocation and teardown',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const workspace=randomUUID(),id=randomUUID(),key=deviceKey(workspace,id),sent=[]
  const device={workspace,id,routeId:id,userId:'owner',ready:true,watches:new Map(),
    sessions:new Map([['shared',{groups:['g']}]]),groups:[{id:'g',memberAccess:'read'}],
    ws:{readyState:1,bufferedAmount:0,send:data=>sent.push(JSON.parse(data))}}
  devices.set(key,device)
  const old=process.env.VACP_MOBILE_HTTPS_ORIGIN
  process.env.VACP_MOBILE_HTTPS_ORIGIN='https://test.local'
  t.after(()=>{
    devices.delete(key)
    if(old===undefined) delete process.env.VACP_MOBILE_HTTPS_ORIGIN
    else process.env.VACP_MOBILE_HTTPS_ORIGIN=old
  })
  let web=0,app=0,spaces=0,revoked=false,user='owner'
  t.mock.method(pool,'query',async sql=>{
    if(sql.includes('FROM vacp_sessions')) {web++;return {rows:[{id:user}]}}
    if(sql.includes('FROM vacp_mobile_sessions')) {app++;return {rows:revoked?[]:[{id:'owner'}]}}
    if(sql.includes('FROM vacp_workspaces')) {spaces++;return {rows:[{id:workspace,role:'member'}]}}
    if(sql.includes('FROM vacp_plugin_accounts')) return {rows:[device]}
    assert.fail(sql)
  })
  const api=new DshConversationsController()
  async function open(mobile=false,known,branch){
    const headers=mobile?{host:'test.local',authorization:'Bearer vacp_ma_'+'a'.repeat(43),'x-forwarded-proto':'https'}:
      {cookie:'vacp_session='+user[0].repeat(43)}
    const raw={method:'GET',headers,socket:{remoteAddress:'127.0.0.1'},url:'/api/v1/mobile/app/workspaces/'+workspace+'/dsh-conversations/'+id+'/shared/'+(branch?'subagents/'+branch+'/':'')+'stream'}
    if(mobile) rewriteMobileUrl(raw)
    const out=Object.assign(new EventEmitter(),{data:[],writeHead(){},flushHeaders(){},
      write(s){if(s.startsWith('data: '))this.data.push(JSON.parse(s.slice(6)))},
      end(){this.writableEnded=true;this.emit('close')}})
    await api.stream({raw,headers},{raw:out,hijack(){}},workspace,id,'shared',known,branch)
    return out
  }
  const a=await open()
  const watch=device.watches.get(sent[0].id)
  watch.emit({type:'snapshot',messages:[{seq:1,role:'user',text:'hello'}],draft:''})
  watch.emit({type:'state',result:'completed'})
  watch.emit({type:'question',pending:{id:'q',items:[]}})
  const b=await open(false,a.data[0].messages[0].cacheTag),mobile=await open(true)
  assert.deepEqual(b.data[0].retained,[1])
  assert.deepEqual(mobile.data[0],a.data[0])
  assert.equal(mobile.data[1].replay,true)
  assert.equal(a.data[1].replay,undefined)
  assert.deepEqual(mobile.data[2],a.data[2])
  assert.equal(sent.length,1)
  web=app=spaces=0
  t.mock.timers.tick(5000)
  await setImmediate()
  assert.deepEqual([web,app,spaces],[1,1,1])
  revoked=true
  t.mock.timers.tick(5000)
  await setImmediate()
  assert.ok(mobile.writableEnded)
  a.emit('close')
  watch.emit({type:'draft',text:'next'})
  assert.equal(b.data.at(-1).text,'next')
  assert.equal(sent.length,1)
  user='guest'
  const guest=await open()
  assert.equal(sent[1].owner,false)
  assert.equal(guest.data.length,0)
  b.emit('close')
  assert.deepEqual(sent[2],{type:'unwatch',id:sent[0].id})
  const previous=sent[1].id
  const group=device.watches.get(previous)
  for(let i=0;i<1025;i++) group.emit({type:'activity'})
  assert.equal(group.replay.length,0)
  const late=await open()
  assert.deepEqual(sent[3],{type:'unwatch',id:previous})
  assert.equal(sent[4].type,'watch')
  assert.equal(device.watches.size,1)
  device.watches.get(sent[4].id).emit({type:'snapshot',messages:[],draft:'current'})
  assert.equal(late.data[0].draft,'current')
  assert.equal(guest.data.at(-1).draft,'current')
  guest.emit('close')
  late.emit('close')
  assert.deepEqual(sent[5],{type:'unwatch',id:sent[4].id})
  assert.equal(device.watches.size,0)
  await assert.rejects(open(false,undefined,'child'),{status:409})
  device.subagents=true
  for (const path of ['shared','a..b','a.a','a.shared','session-vacp-team-secret','a.b.c.d.e.f.g.h.i'])
    await assert.rejects(open(false,undefined,path),{status:400})
  const parent=await open(),child=await open(false,undefined,'a'),nested=await open(false,undefined,'a.b')
  assert.equal(device.watches.size,3)
  assert.equal(sent[7].owner,false)
  assert.equal(sent[8].branch,'a.b')
  const childWatch=device.watches.get(sent[7].id)
  childWatch.emit({type:'snapshot',messages:[{seq:1,role:'user',text:'hello'}],draft:''})
  assert.notEqual(child.data[0].messages[0].cacheTag,a.data[0].messages[0].cacheTag)
  assert.equal(parent.data.length+nested.data.length,0)
  let now=1000
  t.mock.method(Date,'now',()=>now)
  const current={id:'a',mode:'one-shot',status:'running',duration:6000,
    runs:[{start:100,end:200},{start:900,end:1000,live:true}]}
  childWatch.emit({type:'subagents',items:[],current})
  childWatch.emit({type:'subagents',measuredAt:1000,items:[{...current,id:'b',status:'completed',runs:[{start:50,end:300}]}],current})
  now+=5000
  const joined=await open(false,undefined,'a')
  assert.equal(joined.data.length,2)
  assert.equal(joined.data[1].current.duration,11000)
  assert.deepEqual(joined.data[1].current.runs,[{start:100,end:200},{start:900,end:6000,live:true}])
  assert.equal(joined.data[1].measuredAt,6000)
  assert.equal(joined.data[1].items[0].runs[0].end,300)
  assert.equal(child.data.at(-1).current.runs[1].end,1000)
  assert.equal(joined.data[1].items[0].duration,6000)
  assert.equal(child.data.at(-1).current.duration,6000)
  device.sessions.clear()
  t.mock.timers.tick(5000)
  await setImmediate()
  assert.ok(parent.writableEnded && child.writableEnded && nested.writableEnded)
  assert.equal(device.watches.size,0)
})
