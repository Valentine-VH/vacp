import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { consumeNotification, listenNotificationOpens, rememberNotification } from '../../mobile-android/src/notification-routes.ts'

const slot='vacp.notification-routes.v1'
const week=7*24*3600*1000
const account={origin:'http://127.0.0.1:5176',userId:randomUUID(),workspaceId:randomUUID()}
const chat={kind:'chat',id:'session-'+randomUUID(),deviceId:randomUUID()+'~'+randomUUID(),group:'default',view:'mine'}
const room={kind:'room',id:randomUUID()}
const task={kind:'task',id:randomUUID()}

function store(initial=null) {
  return {
    raw:initial,
    getItem(name){assert.equal(name,slot);return this.raw},
    setItem(name,value){assert.equal(name,slot);this.raw=value},
  }
}

test('an opaque, one-use token restores only the appropriate fields after a cold start',()=>{
  const cache=store()
  for (const target of [chat,{...chat,view:'space'},room,task]){
    const key=rememberNotification(cache,{...account,title:'private title',target:{...target,preview:'private preview'}})
    assert.match(key,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
    assert.doesNotMatch(cache.raw,/private|preview|title/)
    const cold=store(cache.raw)
    assert.deepEqual(consumeNotification(cold,key),{...account,target})
    assert.equal(consumeNotification(cold,key),undefined)
    assert.deepEqual(JSON.parse(cold.raw),[])
    cache.raw=cold.raw
  }
  const mine={...account,origin:'https://vacp.example',workspaceId:'',target:{...chat,deviceId:randomUUID()}}
  assert.deepEqual(consumeNotification(cache,rememberNotification(cache,mine)),mine)
})

test('invalid or incomplete destinations never enter the notification index',()=>{
  const cache=store()
  const base={...account,target:chat}
  for(const invalid of [null,{...base,userId:''},{...base,userId:'person@example.com'},
    {...base,workspaceId:'team'}, {...base,target:undefined},
    ...['https://example.com/?private','http://user@example.com','file:///local','https://app.invalid/path',''].map(origin=>({...base,origin})),
    ...[room,task,{...chat,view:'space'}].map(target=>({...base,target,workspaceId:''})),
    ...[{kind:'link',id:room.id},{kind:'room',id:'a/b'},{kind:'task',id:'new'}, {...chat,group:'..'},
      {...chat,id:'s'.repeat(161)}, {...chat,id:'session?id'}, {...chat,deviceId:randomUUID()+'~'},
      {...chat,view:'other'}, {...chat,deviceId:'session-id'}, {...chat,group:4}].map(target=>({...account,target}))]){
    assert.equal(rememberNotification(cache,invalid),undefined)
  }
  assert.equal(cache.raw,null)
})

test('expiry, invalid storage and the 32-item bound cannot redirect a click to a different notification',()=>{
  const cache=store('corrupt')
  const route={...account,target:task}
  const keys=Array.from({length:33},(_,n)=>rememberNotification(cache,route,1000+n))
  assert.equal(new Set(keys).size,33)
  assert.equal(JSON.parse(cache.raw).length,32)
  assert.equal(consumeNotification(cache,keys[0],1050),undefined)
  for(const invalid of ['',undefined,{},'invalid',randomUUID()])assert.equal(consumeNotification(cache,invalid,1050),undefined)
  assert.deepEqual(consumeNotification(cache,keys[2],1002+week-1),route)
  assert.equal(consumeNotification(cache,keys[3],1003+week),undefined)
  assert.equal(consumeNotification(cache,keys[4],500),undefined)
  for(const blocked of [null,{}, {...store(),getItem(){throw new Error('unavailable')}},{...store(),setItem(){throw new Error('quota')}}]){
    assert.equal(rememberNotification(blocked,route),undefined)
    assert.equal(consumeNotification(blocked,keys[4]),undefined)
  }
})

test('the route is normalized again on read and a failed write cannot consume a token',()=>{
  const key=randomUUID()
  const invalid=randomUUID()
  const a={key,at:1,route:{...account,secret:'do not copy',target:{...room,secret:'do not copy'}}}
  const b={key:invalid,at:1,route:{...account,target:{...room,id:'new'}}}
  const cache=store(JSON.stringify([null,a,b]))
  assert.equal(consumeNotification({...cache,setItem(){throw new Error('quota')}},key,2),undefined)
  assert.equal(consumeNotification(cache,invalid,2),undefined)
  assert.doesNotMatch(cache.raw,/secret|do not copy/)
  assert.deepEqual(consumeNotification(cache,key,2),{...account,target:room})
})

test('cold replay and subsequent warm clicks resolve once, including cleanup before registration finishes',async()=>{
  const cache=store()
  const first={...account,target:chat}
  const second={...account,userId:randomUUID(),workspaceId:randomUUID(),target:task}
  const cold=rememberNotification(cache,first)
  const warm=rememberNotification(cache,second)
  const opened=[]
  let onOpen,removed=0
  const stop=listenNotificationOpens(cache,async receive=>{
    onOpen=receive
    receive({token:cold})
    return {async remove(){removed++}}
  },value=>opened.push(value))
  for(const event of [null,{}, {token:cold},{token:warm},{token:warm}])onOpen(event)
  assert.deepEqual(opened,[first,second])
  stop()
  stop()
  const next=rememberNotification(cache,first)
  onOpen({token:next})
  assert.deepEqual(opened,[first,second])
  assert.deepEqual(consumeNotification(cache,next),first)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(removed,1)
})

test('old native plugins without a notification event listener fail gracefully',async()=>{
  for(const listen of [()=>{throw new Error('missing')},async()=>{throw new Error('unsupported')}]){
    const stop=listenNotificationOpens(store(),listen,()=>assert.fail('unexpected event'))
    await new Promise(resolve=>setImmediate(resolve))
    stop()
  }
})
