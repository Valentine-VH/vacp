import assert from 'node:assert/strict'
import test from 'node:test'
import {createDeviceRequests} from '../src/mobile/device-requests.ts'

const devices='agent-conversations/devices'

test('Chat and Devices share brief discovery results, but manual refresh always revalidates',async t=>{
  let time=1000
  t.mock.method(Date,'now',()=>time)
  let reads=0
  const {read,invalidate}=createDeviceRequests(async()=>++reads)
  const first=read(devices)
  assert.equal(read(devices,'GET'),first)
  assert.equal(await first,1)
  time+=1499
  assert.equal(await read(devices),1)
  invalidate()
  assert.equal(await read(devices),2)
  time+=1500
  assert.equal(await read(devices),3)
  assert.equal(await read('workspaces/a/'+devices),4)
  assert.equal(await read('workspaces/b/'+devices),5)
  assert.equal(await read(devices,'POST'),6)
  assert.equal(await read(devices),3)
})

test('a failed or slow previous refresh cannot overwrite a newer discovery',async()=>{
  const pending=[]
  const {read,invalidate}=createDeviceRequests(()=>new Promise((resolve,reject)=>pending.push({resolve,reject})))
  const old=read(devices)
  invalidate()
  const fresh=read(devices)
  pending[1].resolve(['new'])
  assert.deepEqual(await fresh,['new'])
  pending[0].reject(Error('offline'))
  await assert.rejects(old,/offline/)
  assert.equal(read(devices),fresh)
  invalidate()
  const failed=read(devices)
  pending[2].reject(Error('access denied'))
  await assert.rejects(failed,/access denied/)
  const retry=read(devices)
  assert.equal(pending.length,4)
  pending[3].resolve([])
  assert.deepEqual(await retry,[])
})
