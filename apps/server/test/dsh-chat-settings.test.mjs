import assert from 'node:assert/strict'
import test from 'node:test'
import {pool} from '../dist/database.js'
import {DshConversationsController} from '../dist/dsh-conversations.js'
import {devices,deviceKey} from '../dist/agent-presence.js'

test('Chat settings require an authorized managing role and a live acknowledgement from the exact device',async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const account='a2222222-2222-2222-2222-222222222222'
  const instance='a3333333-3333-3333-3333-333333333333'
  const route=account+'~'+instance
  const req=()=>({headers:{cookie:'vacp_session='+'a'.repeat(43)}})
  let role='member'
  t.mock.method(pool,'query',async sql=>{
    if (sql.includes('FROM vacp_sessions s')) return {rows:[{id:'operator',platformRole:'user'}]}
    if (sql.includes('vacp_effective_members')) return {rows:[{id:workspace,name:'Space',role}]}
    if (sql.includes('FROM vacp_plugin_accounts a')) return {rows:[{id:account,userId:'different-user'}]}
    assert.fail('Unexpected query')
  })
  const groups=[{id:'main',name:'Main',enabled:false}]
  const calls=[]
  const device={id:account,instanceId:instance,ready:true,chatSettings:{webAllowed:true,groups},
    ws:{readyState:1,bufferedAmount:0,send(packet){
      const request=JSON.parse(packet)
      calls.push(request)
      groups[0].enabled=request.enabled
      device.chatChange.finish(true)
    }}}
  const key=deviceKey(workspace,route)
  devices.set(key,device)
  t.after(()=>devices.delete(key))
  const controller=new DshConversationsController()
  const get=()=>controller.getChatSettings(req(),workspace,route)
  const put=(group,enabled)=>controller.setChatSettings(req(),workspace,route,{group,enabled})
  await assert.rejects(get(),{status:403})
  await assert.rejects(put('main',true),{status:403})
  role='maintainer'
  assert.deepEqual(await get(),groups)
  await assert.rejects(put('unshared',true),{status:404})
  assert.equal((await put('main',true))[0].enabled,true)
  assert.deepEqual(calls.map(({type,group,enabled})=>({type,group,enabled})),[
    {type:'chat-configure',group:'main',enabled:true},
  ])
  device.chatSettings.webAllowed=false
  role='admin'
  await assert.rejects(put('main',false),{status:403})
})

test('Chat titles use the DSH rename capability and workspace maintain permissions',async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const account='a2222222-2222-2222-2222-222222222222'
  const req=()=>({headers:{cookie:'vacp_session='+'a'.repeat(43)}})
  let role='member'
  t.mock.method(pool,'query',async sql=>{
    if (sql.includes('FROM vacp_sessions s')) return {rows:[{id:'operator',platformRole:'user'}]}
    if (sql.includes('vacp_effective_members')) return {rows:[{id:workspace,name:'Space',role}]}
    if (sql.includes('FROM vacp_plugin_accounts a')) return {rows:[{id:account,userId:'operator'}]}
    assert.fail('Unexpected query')
  })
  const calls=[]
  const device={id:account,ready:true,workspace,userId:'operator',renameChat:true,modelPicker:false,
    sessions:new Map([['session',{id:'session',groups:['main']}]]),
    modelQueries:new Map(),
    ws:{readyState:1,bufferedAmount:0,send(packet){
      const request=JSON.parse(packet)
      calls.push(request)
      device.modelQueries.get(request.id).finish({title:request.rename})
    }}}
  const key=deviceKey(workspace,account)
  devices.set(key,device)
  t.after(()=>devices.delete(key))
  const controller=new DshConversationsController()
  const rename=(title,session='session')=>controller.renameSession(req(),workspace,account,session,{title})
  await assert.rejects(rename('标题'),{status:403})
  role='maintainer'
  await assert.rejects(rename('标题','private'),{status:404})
  await assert.rejects(rename('  '),{status:400})
  assert.deepEqual(await rename(' 新标题 '),{title:'新标题'})
  assert.equal(calls.length,1)
  assert.equal(calls[0].rename,'新标题')
})

test('Read-only sharing allows listing but blocks writes even for a workspace admin',async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const account='a2222222-2222-2222-2222-222222222222'
  const req=()=>({headers:{cookie:'vacp_session='+'a'.repeat(43)}})
  let viewer='operator'
  t.mock.method(pool,'query',async sql=>{
    if (sql.includes('FROM vacp_sessions s')) return {rows:[{id:viewer,platformRole:'user'}]}
    if (sql.includes('vacp_effective_members')) return {rows:[{id:workspace,name:'Space',role:'admin'}]}
    if (sql.includes('FROM vacp_plugin_accounts a')) return {rows:[{id:account,userId:'owner'}]}
    if (sql.includes('FROM vacp_remote_prompts')) return {rows:[]}
    assert.fail('Unexpected query')
  })
  const group={id:'main',name:'Main',memberAccess:'read',canCreate:true}
  const device={id:account,routeId:account,ready:true,workspace,userId:'owner',renameChat:true,modelPicker:true,
    groups:[group],sessions:new Map([['session',{id:'session',groups:[group.id]}]]),
    ws:{readyState:1,send(){assert.fail('Read-only writes must not reach DSH')}}}
  const key=deviceKey(workspace,account)
  devices.set(key,device)
  t.after(()=>devices.delete(key))
  const controller=new DshConversationsController()
  const catalogue=()=>controller.catalogue(req(),workspace,account,group.id)
  const read=await catalogue()
  assert.equal(read.sessions[0].writable,false)
  assert.equal(read.sessions[0].canRename,false)
  assert.equal(read.sessions[0].modelPicker,false)
  assert.equal(read.createScope,undefined)
  await assert.rejects(controller.create(req(),workspace,account,{id:account,group:group.id}),{status:403})
  await assert.rejects(controller.prompt(req(),workspace,account,'session',{text:'test'}),{status:403})
  await assert.rejects(controller.renameSession(req(),workspace,account,'session',{title:'test'}),{status:403})
  group.memberAccess='operate'
  assert.equal((await catalogue()).createScope,workspace)
  assert.equal((await catalogue()).sessions[0].writable,true)
  group.memberAccess=undefined
  assert.equal((await catalogue()).available,false)
  group.memberAccess='read'
  viewer='owner'
  assert.equal((await catalogue()).sessions[0].writable,true)
})

test('DSH archive requires confirmation and a device owner acknowledgement',async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const account='a2222222-2222-2222-2222-222222222222'
  const req=()=>({headers:{cookie:'vacp_session='+'a'.repeat(43)}})
  let userId='admin',accepted=false
  t.mock.method(pool,'query',async sql=>{
    if(sql.includes('FROM vacp_sessions s'))return {rows:[{id:userId}]}
    if(sql.includes('vacp_effective_members'))return {rows:[{id:workspace,name:'Space',role:'admin'}]}
    if(sql.includes('FROM vacp_plugin_accounts a'))return {rows:[{id:account,userId:'owner'}]}
    assert.fail('Unexpected query')
  })
  const device={workspace,id:account,userId:'owner',ready:true,archiveChat:true,groups:[{id:'main',memberAccess:'operate'}],
    sessions:new Map([['session',{id:'session',groups:['main']}]]),watches:new Map(),modelQueries:new Map(),
    ws:{readyState:1,bufferedAmount:0,send(packet){
      const request=JSON.parse(packet)
      assert.equal(request.archive,true)
      assert.equal(request.owner,true)
      device.modelQueries.get(request.id).finish({archived:accepted})
    }}}
  const key=deviceKey(workspace,account)
  devices.set(key,device)
  t.after(()=>devices.delete(key))
  const controller=new DshConversationsController()
  const archive=confirmed=>controller.archiveSession(req(),workspace,account,'session',{confirmed})
  await assert.rejects(archive(false),{status:400})
  await assert.rejects(archive(true),{status:403})
  userId='owner'
  await assert.rejects(archive(true),{status:409})
  assert.equal(device.sessions.has('session'),true)
  accepted=true
  assert.deepEqual(await archive(true),{archived:true})
  assert.equal(device.sessions.has('session'),false)
})
