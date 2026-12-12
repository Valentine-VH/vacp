import assert from 'node:assert/strict'
import test from 'node:test'
import { registrationPath, savePolicy } from '../src/registration-domains.ts'

const initial={enabled:true,revision:3,domains:['a.test','b.test'],commonDomains:['a.test']}
const latest={...initial,revision:4,domains:['b.test','other.test']}
const conflict=Object.assign(new Error('conflict'),{status:409})

test('a stale edit carries forward other additions and deletions, and waits for confirmation', async()=>{
  const calls=[]
  const api=async(path,method='GET',body)=>{
    calls.push([path,method,body])
    if(method==='GET')return latest
    if(body.revision===initial.revision)throw conflict
    return {...latest,domains:body.domains,revision:5}
  }
  const domains=['a.test','mine.test']
  const result=await savePolicy(api,initial,{domains})
  assert.deepEqual(result,{conflict:true,policy:latest,draft:['other.test','mine.test']})
  assert.deepEqual(calls,[
    [registrationPath,'PUT',{domains,revision:3}],
    [registrationPath,'GET',undefined],
  ])
  const saved=await savePolicy(api,result.policy,{domains:result.draft})
  assert.deepEqual(calls[2],[registrationPath,'PUT',{domains:result.draft,revision:4}])
  assert.equal(saved.conflict,false)
  assert.equal(saved.policy.revision,5)
})

test('a conflicting toggle reloads once without sending a stale list or retrying the toggle',async()=>{
  const calls=[]
  const result=await savePolicy(async(path,method='GET',body)=>{
    calls.push([method,body])
    if(method==='PUT')throw conflict
    return latest
  },initial,{enabled:false})
  assert.deepEqual(result,{conflict:true,policy:latest})
  assert.deepEqual(calls,[['PUT',{enabled:false,revision:3}],['GET',undefined]])
})

test('network or validation failures do not replace a pending draft',async()=>{
  const invalid=Object.assign(new Error('bad domain'),{status:400})
  await assert.rejects(savePolicy(async()=>{throw invalid},initial,{domains:['bad']}),invalid)
  await assert.rejects(savePolicy(async(_,method)=>{
    if(method==='PUT')throw conflict
    throw Error('offline')
  },initial,{domains:['c.test']}),/本次未保存/)
})
