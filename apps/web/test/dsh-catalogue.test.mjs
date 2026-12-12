import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalogueCache, dshSessionTitle, loadCatalogues, mergeCatalogueSessions, renamedSession } from '../src/dsh-catalogue.ts'

test('initial DSH sessions from old plugins keep their route but show a readable title, including cached groups',()=>{
  const id='session-12345678-1234-4abc-8abc-abcdef123456'
  const session={id,title:id,scope:'default',updatedAt:1234}
  const cache=createCatalogueCache()
  const open=()=>cache.open('host','user','device')
  const read=data=>open().accept([{id:'main',data:{available:true,tag:'v1',...data}}])
  for (const reading of [read({sessions:[session]}),read({})]) {
    const rows=mergeCatalogueSessions([],['main'],reading,false)
    assert.deepEqual(rows,[{...session,group:'main',title:'新会话',blank:true}])
    assert.equal(session.title,id)
    const renamed={...session,title:'排查移动端会话'}
    assert.deepEqual(mergeCatalogueSessions(rows,['main'],read({tag:'v2',sessions:[renamed]}),false),
      [{...renamed,group:'main'}])
  }
})

test('a confirmed rename immediately replaces the blank shortcut and survives an unchanged catalogue',()=>{
  const id='session-12345678-1234-4abc-8abc-abcdef123456'
  const initial={id,title:'新会话',scope:'default',group:'main',blank:true}
  const named=renamedSession(initial,'联调记录')
  assert.equal(initial.blank,true)
  assert.deepEqual(named,{...initial,title:'联调记录',blank:false})
  assert.deepEqual(mergeCatalogueSessions([named],['main'],[{id:'main',data:{available:true,tag:'v1'}}],false),[named])
  assert.equal(renamedSession(initial,id).title,'未命名会话')
  assert.equal(renamedSession(initial,'新会话').blank,false)
})

test('DSH titles distinguish activity from blank sessions and never strip real names resembling IDs',()=>{
  const id='session-12345678-1234-4abc-8abc-abcdef123456'
  for (const title of [id,'','   ']) {
    assert.equal(dshSessionTitle({id,title}),'新会话')
    for (const state of [{question:true},{lastSentAt:1234},{running:true},{outcome:'completed'},{preview:'消息'},{blank:false}]) {
      assert.equal(dshSessionTitle({id,title,...state}),'未命名会话')
    }
  }
  for (const title of ['session-项目复盘',id+' 的问题','session-12345678-1234-4abc-8abc-abcdef123457','自定义标题']) {
    assert.equal(dshSessionTitle({id,title}),title)
  }
  assert.equal(dshSessionTitle({id,title:'新会话',blank:true,preview:'已有消息'}),'未命名会话')
  assert.equal(dshSessionTitle({id,title:'新会话',preview:'已有消息'}),'新会话')
})

test('Chat reuses versions across mounts but only restores reauthorized groups on the same device',()=>{
  const cache=createCatalogueCache(2)
  const tag='1'.repeat(24)
  const sessions=[{id:'s1',title:'private'}]
  const saved=[{id:'main',data:{available:true,tag,sessions}}]
  const open=(host='stars',user='user',device='space1/device')=>cache.open(host,user,device)
  open().accept(saved)
  for (const isolated of [open('other'),open('stars','another'),open('stars','user','space2/device'),open('stars','user','space1/b')]) {
    assert.equal(isolated.versions().size,0)
  }
  const restored=open()
  assert.equal(restored.versions().get('main'),tag)
  const unchanged=[{id:'main',data:{available:true,tag}}]
  assert.deepEqual(restored.accept(unchanged),saved)
  assert.deepEqual(restored.accept(unchanged),unchanged)
  const denied=[{id:'main',data:{available:false,unavailableReason:'unauthorized',sessions:[]}}]
  assert.deepEqual(open().accept(denied),denied)
  assert.equal(open().versions().size,0)
  open().accept(saved)
  open('second').accept(saved)
  open('third').accept(saved)
  assert.equal(open().versions().size,0)
  open('third').clear()
  assert.equal(open('third').versions().size,0)
})

test('Chat polls ten workspaces together, retains identical lists and replaces only changed ones',async()=>{
  const ids=Array.from({length:10},(_,i)=>'g'+i)
  const cache=ids.map((group,i)=>({group,id:String(i),title:group,updatedAt:100-i}))
  const known=new Map(ids.map(id=>[id,'a'.repeat(24)]))
  const calls=[]
  const api=async (path,method,body)=>{
    assert.equal(path,'directory')
    assert.equal(method,'POST')
    calls.push(body)
    return {groups:body.groups.map(({id,known})=>({id,available:true,tag:known}))}
  }
  const readings=await loadCatalogues(api,'directory',ids,known,true)
  assert.deepEqual(calls,[{groups:ids.map(id=>({id,known:known.get(id)}))}])
  assert.equal(mergeCatalogueSessions(cache,ids,readings,false),cache)
  readings[0].data.sessions=[]
  readings[1].data.sessions=[{id:'101',title:'new',updatedAt:101}]
  readings[2].data={available:false,unavailableReason:'unauthorized'}
  readings[3].data={available:false,unavailableReason:'offline'}
  const next=mergeCatalogueSessions(cache,ids,readings,false)
  assert.deepEqual(next,[{id:'101',title:'new',group:'g1',updatedAt:101},...cache.slice(4)])
  const personal=mergeCatalogueSessions(cache,ids,readings,true)
  assert.deepEqual(personal,[next[0],...cache.slice(3)])
  assert.equal(next[1],cache[4])
  assert.deepEqual(mergeCatalogueSessions(next,['g1'],[],false),[next[0]])
})

test('only fetches the remaining prefix, rejects mismatched or missing directory versions',async()=>{
  const requests=[]
  const load=api=>loadCatalogues(api,'directory',['a','b','c'],new Map(),true)
  const readings=await load(async (_path,_method,{groups})=>{
    requests.push(groups.map(g=>g.id))
    return {groups:groups.slice(0,2).map(({id})=>({id,available:true,sessions:[]}))}
  })
  assert.deepEqual(requests,[['a','b','c'],['c']])
  assert.equal(readings.length,3)
  for (const groups of [[],[{id:'b',available:true,sessions:[]}],[{id:'a',available:true,tag:'unknown'}]]) {
    await assert.rejects(load(async()=>({groups})),/工作区目录/)
  }
})

test('legacy endpoints encode group IDs and distinguish lost access from a transient error',async()=>{
  const ids=['a/b','denied','retry']
  const results=await loadCatalogues(async path=>{
    if (path==='directory?group=a%2Fb') return {available:true,sessions:[]}
    throw {status:path.endsWith('denied')?403:503}
  },'directory',ids,new Map(),false)
  assert.equal(results.length,2)
  assert.equal(results[1].data.unavailableReason,'unauthorized')
  assert.deepEqual(mergeCatalogueSessions(ids.map(group=>({group})),ids,results,true),[{group:'retry'}])
})

test('a cancelled batch catalogue does not schedule another request for a remaining prefix',async()=>{
  const stop=new AbortController()
  let calls=0
  await loadCatalogues(async (_path,_method,{groups})=>{
    calls++
    stop.abort()
    return {groups:[{id:groups[0].id,available:true,sessions:[]}]}
  },'directory',['first','second'],new Map(),true,stop.signal)
  assert.equal(calls,1)
})

test('legacy group discovery is bounded, preserves order and stops scheduling reads on tab change',async()=>{
  const ids=Array.from({length:17},(_,i)=>'group-'+i)
  const stop=new AbortController()
  let active=0,peak=0,calls=0
  async function request(){
    calls++
    peak=Math.max(++active,peak)
    await Promise.resolve()
    active--
    return {available:true,sessions:[]}
  }
  const rows=await loadCatalogues(request,'directory',ids,new Map(),false)
  assert.equal(peak,4)
  assert.deepEqual(rows.map(r=>r.id),ids)
  calls=0
  await loadCatalogues(async()=>{const value=await request();stop.abort();return value},'directory',ids,new Map(),false,stop.signal)
  assert.equal(calls,4)
  const aborted=await loadCatalogues(request,'directory',ids,new Map(),true,stop.signal)
  assert.deepEqual(aborted,[])
  assert.equal(calls,4)
})
