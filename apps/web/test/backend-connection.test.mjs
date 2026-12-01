import assert from 'node:assert/strict'
import test from 'node:test'
import {backendFetch, backendAttempt, reconnectBackend, observeBackend} from '../src/backendConnection.ts'

test('concurrent Web requests share three reconnect attempts and never replay a write',async t=>{
  const events=[]
  t.after(observeBackend(()=>events.push(backendAttempt())))
  const previousWindow=globalThis.window
  globalThis.window=new EventTarget()
  t.after(()=>{if(previousWindow)globalThis.window=previousWindow;else delete globalThis.window})
  let online=false, probes=0, writes=0
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    if(path.endsWith('/auth/me')){
      probes++
      return online ? Response.json({id:'fixture'}) : new Response(null,{status:503})
    }
    if(options.method==='POST')writes++
    if(!online)throw new TypeError('offline')
    return Response.json({ok:true})
  })
  const read=backendFetch('/api/v1/workspaces',{method:'GET'})
  await assert.rejects(backendFetch('/api/v1/workspaces',{method:'POST'}))
  await assert.rejects(read)
  assert.deepEqual(events,[1,2,3,4])
  await assert.rejects(backendFetch('/api/v1/workspaces',{method:'GET'}))
  assert.equal(probes,3)
  online=true
  assert.equal(await reconnectBackend(),true)
  assert.equal(backendAttempt(),0)
  assert.equal(writes,1)
  assert.equal((await backendFetch('/api/v1/workspaces',{method:'GET'})).status,200)
})
