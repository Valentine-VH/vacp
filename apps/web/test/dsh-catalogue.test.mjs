import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalogueCache, loadCatalogues, mergeCatalogueSessions } from '../src/dsh-catalogue.ts'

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
  const cache=ids.map((group,i)=>({group,id:i,updatedAt:100-i}))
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
  readings[1].data.sessions=[{id:101,updatedAt:101}]
  readings[2].data={available:false,unavailableReason:'unauthorized'}
  readings[3].data={available:false,unavailableReason:'offline'}
  const next=mergeCatalogueSessions(cache,ids,readings,false)
  assert.deepEqual(next,[{id:101,group:'g1',updatedAt:101},...cache.slice(4)])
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
