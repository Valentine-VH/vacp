import assert from 'node:assert/strict'
import test from 'node:test'
import {createTeamHistory} from '../src/mobile/team-history.ts'
import {createTeamRoomFeed} from '../src/mobile/team-room-feed.ts'

function fixture() {
  const disk=new Map(),calls=[]
  const storage={getItem:k=>disk.get(k),setItem:(k,v)=>disk.set(k,v),removeItem:k=>disk.delete(k)}
  const row=i=>({id:String(i),tag:i.toString(16).padStart(24,'0'),body:'test '+i,childTasks:[]})
  const rows=Array.from({length:211},(_,i)=>row(i+1))
  async function api(path,method,{before,after,known,watch}) {
    assert.equal(method,'POST')
    const index=rows.findIndex(row=>row.id===(before??after))
    const end=before?index:rows.length
    const start=after?index+1:Math.max(0,end-40)
    const ids=rows.slice(start,Math.min(start+40,end)).map(row=>row.id)
    const wanted=new Set([...ids,...watch])
    const items=rows.filter(row=>wanted.has(row.id) && !known.some(v=>v.id===row.id && v.tag===row.tag))
    const more=after?start+40<end:start>0
    calls.push({path,before,after,known,watch,ids,items,more})
    return {items,ids,more}
  }
  const open=(server='host',user='alice',path='ws/room')=>createTeamHistory(api,server,user,path,storage)
  return {open,api,storage,rows,calls,row,disk}
}

test('History uses confirmed IDs on reentry, crosses the cache boundary and catches up without skips',async()=>{
  const {open,rows,calls,row}=fixture()
  const first=open()
  let page=await first.read(false)
  while (page.earlier) page=await first.read(true)
  assert.deepEqual(page.messages,rows)
  first.close()
  const second=open()
  page=await second.read(false)
  assert.equal(calls.at(-1).items.length,0)
  assert.equal(page.messages.length,40)
  while (page.earlier) page=await second.read(true)
  assert.deepEqual(page.messages,rows)
  assert.deepEqual(calls.slice(-6).map(call=>call.items.length),[0,0,0,0,40,11])
  rows.push(...Array.from({length:98},(_,i)=>row(i+212)))
  do {page=await second.read(false)} while (page.catchUp)
  assert.deepEqual(page.messages,rows)
  second.close()
})

test('Team refresh rechecks active agents, merges child updates, and stops watching completed jobs',async()=>{
  const {open,rows,calls,row}=fixture()
  rows[200]={...row(201),agentStatus:'running'}
  rows[6]={...row(7),agentStatus:'waiting',childTasks:[{id:'t',status:'running'}]}
  const feed=open()
  let page=await feed.read(false)
  while (page.earlier) page=await feed.read(true)
  const stable=page.messages[12]
  rows[6]={...rows[6],tag:'e'.repeat(24),childTasks:[{id:'t',status:'succeeded',result:'done'}]}
  page=await feed.read(false)
  assert.deepEqual(calls.at(-1).watch,['7','201'])
  assert.deepEqual(calls.at(-1).items,[rows[6]])
  assert.equal(page.messages[12],stable)
  assert.equal(page.messages[6].childTasks[0].result,'done')
  for (const i of [6,200]) rows[i]={...rows[i],agentStatus:'succeeded',tag:'f'.repeat(24)}
  await feed.read(false)
  page=await feed.read(false)
  assert.deepEqual(calls.at(-1).watch,[])
  assert.deepEqual(page.messages,rows)
  feed.close()
})

test('Room cache isolates server, account and room, handles storage failure and cannot publish late responses',async()=>{
  const {open,calls,api,rows,storage}=fixture()
  rows.splice(5)
  const original=open()
  await original.read(false)
  original.close()
  for (const instance of [open('other'),open('host','bob'),open('host','alice','ws/other')]) {
    await instance.read(false)
    assert.equal(calls.at(-1).known.length,0)
    instance.close()
  }
  const same=open()
  assert.deepEqual((await same.read(false)).messages,rows)
  assert.equal(calls.at(-1).items.length,0)
  same.clear()
  same.close()
  const pending=open()
  const read=pending.read(false)
  assert.equal(calls.at(-1).known.length,0)
  pending.close()
  assert.equal(await read,undefined)
  const broken=createTeamHistory(api,'h','u','r',{...storage,setItem(){throw new Error('full')}})
  assert.deepEqual((await broken.read(false)).messages,rows)
  broken.close()
})

test('Integrates scrolling with stream updates and drops disk entries on revocation',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10_000})
  const {api,storage,rows,row,calls,open}=fixture()
  let signal,deny=false,history,messages,status
  const feed=createTeamRoomFeed(()=>assert.fail('legacy read'),(_path,changed)=>{
    signal=changed
    changed()
    return ()=>{}
  },()=>true,path=>createTeamHistory(async(...args)=>{
    if (deny) throw Object.assign(new Error('forbidden'),{status:403})
    return api(...args)
  },'host','alice',path,storage))
  async function tick(ms) {
    t.mock.timers.tick(ms)
    await new Promise(resolve=>setImmediate(resolve))
  }
  const stop=feed.listen('ws/room',{
    messages:items=>{messages=items},
    history:(available,loading)=>{history={available,loading}},
    error:error=>{status=error.status},
  },true)
  await tick(0)
  assert.equal(messages.length,40)
  assert.equal(history.available,true)
  feed.loadEarlier('ws/room')
  assert.equal(history.loading,true)
  rows.push(row(212))
  signal()
  await tick(0)
  await tick(500)
  assert.deepEqual(messages,rows.slice(-81))
  await tick(1500)
  deny=true
  signal()
  await tick(0)
  assert.equal(status,403)
  stop()
  const reopened=open()
  await reopened.read(false)
  assert.equal(calls.at(-1).known.length,0)
  reopened.close()
})
