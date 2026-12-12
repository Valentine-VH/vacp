import assert from 'node:assert/strict'
import test from 'node:test'
import {conversationIndex,sessionKey,roomKey,roomMark,messageMark,hasDraft,pinFirst,unreadChat,unreadRoom} from '../src/mobile/conversation-index.ts'
import {initialSession,mergeCatalogueSessions} from '../src/dsh-catalogue.ts'

test('read positions are monotonic, pins survive reload and local state contains no previews',()=>{
  const store=new Map()
  const index=conversationIndex(store)
  const room=roomKey('s','r'),chat=sessionKey('default','d/x','i/x')
  assert.equal(chat,'dsh-conversations/d%2Fx/i%2Fx')
  assert.equal(sessionKey('s','d','i'),'workspaces/s/dsh-conversations/d/i')
  assert.equal(room,'workspaces/s/agent-teams/rooms/r')
  let changes=0
  const stop=index.subscribe(()=>changes++)
  index.observe([{key:chat,seen:{seq:5},preview:'不得保存摘要'}])
  index.observe([{key:chat,seen:{seq:11}}])
  index.seen(chat,{seq:3})
  assert.equal(changes,1)
  assert.equal(index.get(chat).seen.seq,5)
  assert.equal(unreadChat({lastSeq:38,replySeqs:[2,16,19]},index.get(chat).seen),2)
  assert.equal(unreadChat({replySeqs:[8,9,10,11,12,13,14,15]},index.get(chat).seen),'8+')
  assert.equal(unreadChat({lastSeq:1000,replySeqs:[]},index.get(chat).seen),0)
  index.seen(chat,{seq:19})
  index.visit(room);index.toggle(chat)
  const restored=conversationIndex(store)
  assert.deepEqual(pinFirst([room,chat],x=>x,restored),[chat,room])
  assert.equal(restored.get(chat).seen.seq,19)
  assert.doesNotMatch([...store.values()].join(''),/不得保存摘要/)
  assert.equal(conversationIndex(new Map()).get(chat),undefined)
  stop()
  index.forget(chat)
  assert.equal(changes,4)
  assert.equal(index.get(chat),undefined)
})

test('team completion at the same sequence becomes unread exactly once, own sends do not',()=>{
  const room=roomKey('w','r')
  const index=conversationIndex(new Map())
  const send={id:'m',senderId:'me',sequence:22,reply:false,preview:'hello'}
  const reply={...send,reply:true}
  assert.equal(unreadRoom(send,undefined,'me'),0)
  assert.equal(unreadRoom(send,{seq:21},'me'),0)
  assert.equal(unreadRoom(send,{seq:21},'other'),1)
  index.observe([{key:room,seen:{seq:22,reply:false}}])
  assert.equal(unreadRoom(reply,index.get(room).seen,'me'),1)
  index.seen(room,{seq:22,reply:true})
  index.seen(room,{seq:22,reply:false})
  assert.equal(unreadRoom(reply,index.get(room).seen,'me'),0)
  assert.equal(unreadRoom(undefined,index.get(room).seen,'me'),0)
  assert.equal(unreadRoom(send,{seq:23},'other'),0)
})

test('a compact Team history counts incoming messages and delayed replies separately, not my other devices',()=>{
  const tail={sequence:14,senderId:'me',reply:false,recent:[
    {sequence:14,mine:true,reply:false},
    {sequence:13,mine:true,reply:true},
    {sequence:12,mine:true,reply:false},
    {sequence:11,mine:false,reply:true},
    {sequence:10,mine:true,reply:true},
  ]}
  assert.equal(unreadRoom(tail,{seq:9},'me'),4)
  assert.equal(unreadRoom(tail,{seq:10,reply:false},'me'),4)
  assert.equal(unreadRoom(tail,{seq:10,reply:true},'me'),3)
  assert.equal(unreadRoom(tail,{seq:11,reply:true},'me'),1)
  assert.equal(unreadRoom(tail,{seq:13,reply:true},'me'),0)
  assert.equal(unreadRoom(tail,{seq:8},'me'),'4+')
  assert.equal(unreadRoom({...tail,recent:[...tail.recent,...tail.recent,null]}, {seq:9},'me'),4)
  assert.equal(unreadRoom({...tail,recent:[tail.recent[0]]},{seq:0},'me'),0)
})

test('an older Agent can finish after newer prompts were read, including across a reload',()=>{
  const storage=new Map(),key=roomKey('w','r')
  const tail=(first,second)=>({sequence:12,reply:second,preview:'private preview',recent:[
    {sequence:12,mine:true,reply:second},
    {sequence:11,mine:true,reply:first},
    {sequence:10,mine:false,reply:true},
  ]})
  assert.deepEqual(roomMark(),{seq:0})
  assert.deepEqual(messageMark([]),{seq:0})
  assert.equal(messageMark([{sequence:null,agentReply:null}]),undefined)
  conversationIndex(storage).observe([{key,seen:roomMark(tail(false,false))}])
  const index=conversationIndex(storage)
  const unread=(first,second)=>unreadRoom(tail(first,second),index.get(key).seen,'me')
  assert.deepEqual(index.get(key).seen,{seq:12,reply:false,awaiting:[11]})
  assert.equal(unread(false,false),0)
  assert.equal(unread(true,false),1)
  assert.equal(unread(true,true),2)
  const messages=[
    {sequence:'10',taskId:'a',agentReply:'done'},
    {sequence:'11',taskId:'b',agentReply:'private answer'},
    {sequence:'12',taskId:'c',agentReply:null},
  ]
  index.seen(key,messageMark(messages))
  index.seen(key,roomMark(tail(false,false)))
  assert.equal(unread(true,false),0)
  assert.equal(unread(true,true),1)
  messages[2].agentReply='done'
  index.seen(key,messageMark(messages))
  assert.equal(unread(true,true),0)
  assert.doesNotMatch(storage.get('conversation-index-v1'),/private/)
})

test('only known empty conversations start at zero, duplicates and out-of-range sequences cannot create unread badges',()=>{
  const index=conversationIndex(new Map())
  index.observe([{key:'blank',seen:{seq:0}}])
  const tail={lastSeq:11,replySeqs:[10,10,11,12,-1,1.5,null,'3']}
  assert.equal(unreadChat(tail,index.get('unknown')?.seen),0)
  assert.equal(unreadChat(tail,index.get('blank')?.seen),2)
  assert.equal(unreadChat({replySeqs:'123'},{seq:0}),0)
  index.seen('blank',{seq:11})
  assert.equal(unreadChat({lastSeq:10,replySeqs:[10]},index.get('blank').seen),0)
})

test('drafts cover text, uploads and quotes without mistaking receipts for unsent text',()=>{
  assert.equal(hasDraft({text:'   ',receipts:[{}]}),false)
  for(const item of [{text:'一条草稿'},{files:[{}]},{quote:{id:'r'}}])assert.equal(hasDraft(item),true)
})

test('empty session metadata is overridden by activity, previews or explicit nonblank status',()=>{
  const id='session-01234567-abcd-1234-a321-abcdef123456'
  const initial={id,title:id}
  assert.ok(initialSession(initial))
  assert.ok(initialSession({id,title:'新会话',blank:true}))
  for(const flag of [{running:true},{outcome:'error'},{question:true},{preview:'有真实消息'},{lastSentAt:1},{blank:false},
    {lastSeq:15},{replySeqs:[5]},{title:'用户重命名'}]){
    const session={...initial,blank:true,...flag}
    assert.equal(initialSession(session),false)
    const [row]=mergeCatalogueSessions([],['g'],[{id:'g',data:{available:true,sessions:[session]}}],false)
    assert.ok(!row.blank)
  }
})

test('index is bounded and prioritizes pinned entries over untouched rows',()=>{
  const index=conversationIndex(new Map())
  index.toggle('first')
  index.visit('649')
  const rows=Array.from({length:650},(_,n)=>({key:String(n),seen:{seq:0}}))
  index.observe([...rows,{key:'first',seen:{seq:52}}])
  assert.equal(index.snapshot().length,300)
  assert.equal(index.get('first').seen.seq,52)
  assert.equal(index.get('649').seen.seq,0)
  index.visit('last')
  assert.ok(index.get('first').pin)
  assert.ok(index.get('last').at)
  index.toggle('first')
  assert.equal(index.get('first').pin,undefined)
})

test('a busy directory rotates obsolete baselines without churning the same snapshot',()=>{
  const index=conversationIndex(new Map())
  const observations=Array.from({length:310},(_,n)=>({key:String(n),seen:{seq:100}}))
  index.observe(observations)
  const first=index.snapshot()
  index.observe(observations)
  assert.equal(index.snapshot(),first)
  index.observe([{key:'new',seen:{seq:50}},...observations])
  assert.deepEqual(index.get('new').seen,{seq:50})
  assert.equal(index.snapshot().length,300)
  index.toggle('0');index.toggle('1')
  assert.deepEqual(pinFirst(['0','1','new'],key=>key,index),['1','0','new'])
})

test('the first DSH page includes pins further down the catalogue and preserves ordinary row order',()=>{
  const index=conversationIndex(new Map())
  const items=Array.from({length:120},(_,i)=>({id:String(i)}))
  let lookups=0
  const key=item=>{lookups++;return item.id}
  assert.deepEqual(pinFirst(items,key,index,5),items.slice(0,5))
  assert.equal(lookups,0)
  index.toggle('84');index.toggle('119')
  const visible=pinFirst(items,key,index,5)
  assert.deepEqual(visible.map(r=>r.id),['119','84','0','1','2'])
  assert.equal(lookups,items.length)
  assert.deepEqual(pinFirst(items,key,index,1),[items[119]])
  assert.deepEqual(pinFirst(items,key,undefined,5),items.slice(0,5))
  assert.deepEqual(pinFirst(visible,key,undefined,5),visible)
  assert.equal(items[0].id,'0')
})

test('restored entries only retain routing, ordering and trusted cursor fields',()=>{
  const map=new Map([['conversation-index-v1',JSON.stringify([
    {key:'a',at:10,preview:'secret text',seen:{seq:3,preview:'secret text'}},
    {key:'a',at:1,seen:{seq:0}},
    {key:'b',at:2,pin:'bad',seen:{seq:-2}},
    {key:'invalid',at:'bad'},
  ])]])
  const index=conversationIndex(map)
  assert.deepEqual(index.snapshot(),[{key:'a',at:10,seen:{seq:3}},{key:'b',at:2}])
  index.seen('b',{seq:2,preview:'secret text'})
  assert.doesNotMatch(map.get('conversation-index-v1'),/secret text/)
  const memory=conversationIndex({get(){throw new Error('missing')},set(){throw new Error('quota')}})
  memory.toggle('local')
  assert.ok(memory.get('local').pin)
})
