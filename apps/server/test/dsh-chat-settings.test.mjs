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
      const {id,type,group,...patch}=request
      Object.assign(groups[0],patch)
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
  const edit=patch=>controller.setChatSettings(req(),workspace,route,{group:'main',...patch})
  await assert.rejects(edit({memberAccess:'operate'}),{status:409})
  Object.assign(groups[0],{memberAccess:'off',membersCanChangePermissions:false,canCreate:false})
  await assert.rejects(edit({membersCanChangePermissions:true}),{status:409})
  await assert.rejects(edit({memberAccess:'bad'}),{status:400})
  await assert.rejects(edit({enabled:true,canCreate:true}),{status:400})
  await assert.rejects(edit({shared:true}),{status:400})
  assert.equal((await edit({memberAccess:'operate'}))[0].memberAccess,'operate')
  assert.equal((await edit({membersCanChangePermissions:true}))[0].membersCanChangePermissions,true)
  assert.equal((await edit({canCreate:true}))[0].canCreate,true)
  await put('main',false)
  for(const patch of [{memberAccess:'off'},{membersCanChangePermissions:false},{canCreate:false}])
    await assert.rejects(edit(patch),{status:409})
  assert.equal((await put('main',true))[0].canCreate,true)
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

test('Chat batch reads receipts once and rechecks grants even with a matching tag',async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const account='a2222222-2222-2222-2222-222222222222'
  let lookups=0, revoke=false
  const groups=Array.from({length:10},(_,i)=>({id:'g'+i,memberAccess:'operate',canCreate:true}))
  const sessions=new Map(groups.map(({id})=>[id,{id,groups:[id],title:id,updatedAt:100}]))
  const device={workspace,id:account,routeId:account,userId:'owner',ready:true,groups,sessions,catalogueAt:1,ws:{readyState:1}}
  const key=deviceKey(workspace,account)
  devices.set(key,device)
  t.after(()=>devices.delete(key))
  t.mock.method(pool,'query',async sql=>{
    if(sql.includes('FROM vacp_sessions s'))return {rows:[{id:'operator',platformRole:'user'}]}
    if(sql.includes('vacp_effective_members'))return {rows:[{id:workspace,name:'Space',role:'admin'}]}
    if(sql.includes('FROM vacp_plugin_accounts a'))return {rows:[{id:account,userId:'owner'}]}
    if(sql.includes('FROM vacp_remote_prompts')){
      lookups++
      if (revoke) groups[2].memberAccess='off'
      return {rows:[{scope:workspace,native_session:'g0',sent_at:new Date(1234)}]}
    }
    assert.fail('Unexpected query')
  })
  const api=new DshConversationsController()
  const load=async groups=>(await api.catalogueBatch({headers:{cookie:'vacp_session='+'a'.repeat(43)}},
    workspace,account,{groups})).groups
  const request=groups.map(({id})=>({id}))
  const [first,parallel]=await Promise.all([load(request),load(request)])
  assert.deepEqual(parallel,first)
  assert.equal(first.length,10)
  assert.equal(lookups,1)
  assert.equal(first[0].sessions[0].lastSentAt,1234)
  assert.equal(first[1].sessions[0].writable,true)
  const known=first.map(({id,tag})=>({id,known:tag}))
  device.catalogueAt=2
  const same=await load(known)
  assert.ok(same.every(item=>item.syncedAt===2 && !('sessions' in item)))
  sessions.get('g0').title='Updated'
  groups[1].memberAccess='read'
  revoke=true
  const next=await load(known)
  assert.equal(lookups,3)
  assert.equal(next[0].sessions[0].title,'Updated')
  assert.equal(next[1].sessions[0].writable,false)
  assert.equal(next[1].createScope,undefined)
  assert.deepEqual(next[2],{id:'g2',available:false,unavailableReason:'unauthorized',sessions:[]})
  assert.ok(next.slice(3).every(item=>!('sessions' in item)))
  for (const invalid of [[],[known[0],known[0]],[{id:'g0',known:'bad'}]]) {
    await assert.rejects(load(invalid),{status:400})
  }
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
