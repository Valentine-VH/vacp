import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { DshConversationsController, installDshConnector } from '../dist/dsh-conversations.js'
import { pool } from '../dist/database.js'
import {devices,deviceKey} from '../dist/agent-presence.js'
import { digest } from '../dist/crypto.js'

// 协议 v2 中继测试：fake 设备 WebSocket 直连 connector（不依赖插件实现），
// 覆盖 hello 能力位、readFrame/readMessage/readTrace 新字段校验、
// PUT queue 扩展（edit/remove）、POST command 与 POST fork 端点。
test('v2 relay: capability bits, frame validation, queue edit/remove, command and fork', {timeout:30000}, async t=>{
  const ownerCookie='o'.repeat(43)
  const req=cookie=>({headers:{cookie:'vacp_session='+cookie}})
  const tokenA='vacp_account_'+'a'.repeat(43), tokenB='vacp_account_'+'b'.repeat(43), tokenC='vacp_account_'+'c'.repeat(43)
  const accounts=new Map([[digest(tokenA),{id:'device',userId:'owner',name:'DSH'}],
    [digest(tokenB),{id:'legacy',userId:'owner',name:'Legacy'}],
    [digest(tokenC),{id:'quiet',userId:'owner',name:'Quiet'}]])
  t.mock.method(pool,'query',async (sql,args)=>{
    if (sql.includes('FROM vacp_plugin_accounts')) {
      const key=args?.[1]
      const account=accounts.get(key) ?? [...accounts.values()].find(item=>item.id===key)
      return {rows:account ? [account] : []}
    }
    if (sql.includes('FROM vacp_sessions')) return {rows:[{id:'owner'}]}
    if (sql.includes('FROM vacp_remote_prompts')) return {rows:[]}
    if (sql.includes('FROM vacp_workspaces')) return {rows:[]}
    throw Error('Unexpected query: '+sql)
  })
  const api=new DshConversationsController()
  const server=createServer((request,response)=>{
    api.stream(request,{raw:response,hijack(){}},undefined,'device','session',new URL(request.url,'http://localhost').searchParams.get('known')??undefined).catch(()=>{
      response.writeHead(404);response.end()
    })
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  const stop=installDshConnector(server)
  t.after(()=>{stop();server.closeAllConnections();server.close()})
  // fake 设备：welcome 后推送目录，watch 时回 snapshot；其余消息交给测试注入的 respond。
  function connect(token,session,capabilities){
    const sockets=[]
    const state={requests:[],watch:undefined,respond:undefined}
    const ws=new WebSocket('ws://127.0.0.1:'+port+'/api/v1/dsh-connector/ws')
    sockets.push(ws)
    ws.on('open',()=>ws.send(JSON.stringify({type:'hello',v:1,workspace:'default',token,...capabilities})))
    ws.on('message',data=>{
      const msg=JSON.parse(data.toString())
      if (msg.type==='welcome') {
        ws.send(JSON.stringify({type:'catalog',sessions:[{id:session,title:'Test',updatedAt:1,groups:['g']}],
          groups:[{id:'g',name:'G',workspaceShared:true}]}))
        return
      }
      if (msg.type==='heartbeat') return
      if (msg.type==='watch') {
        state.watch=msg.id
        ws.send(JSON.stringify({type:'frame',id:msg.id,frame:{type:'snapshot',messages:[],draft:''}}))
        return
      }
      state.requests.push(msg)
      const reply=state.respond?.(msg)
      if (reply) ws.send(JSON.stringify(reply))
    })
    state.ws=ws
    state.sockets=sockets
    return state
  }
  const full={statusAck:true,steer:true,queueDock:true,queueEdit:true,slashCommands:true,forkChat:true,stopChat:true}
  const v2=connect(tokenA,'session',full)
  const legacy=connect(tokenB,'legacy',{steer:true,queueDock:true})
  const quiet=connect(tokenC,'quiet',{steer:true,queueDock:true,queueEdit:true,forkChat:true,slashCommands:true})
  t.after(()=>{for (const state of [v2,legacy,quiet]) state.ws.terminate()})
  // 等三台设备都完成 hello + catalog（ready）后再开始断言。
  for (let i=0;i<200;i++) {
    if ((await api.discover(req(ownerCookie),undefined)).length===3) break
    await delay(20)
  }
  const queue=()=>api.catalogue(req(ownerCookie),undefined,'device','g')
  for (let i=0;i<200;i++) {
    if ((await queue()).sessions.length) break
    await delay(20)
  }
  // hello 能力位 → sessionView（slashCommands/queueEdit 需可写，forkChat 只需可见）。
  const view=(await queue()).sessions[0]
  assert.equal(view.slashCommands,true)
  assert.equal(view.queueEdit,true)
  assert.equal(view.forkChat,true)
  assert.equal(view.stop,true)
  const legacyView=(await api.catalogue(req(ownerCookie),undefined,'legacy','g')).sessions[0]
  assert.equal(legacyView.slashCommands,false)
  assert.equal(legacyView.queueEdit,false)
  assert.equal(legacyView.forkChat,false)
  assert.equal(legacyView.stop,false)
  await assert.rejects(api.history(req(ownerCookie),undefined,'legacy','legacy'),{status:409,message:/此连接未提供历史分页/})
  // 旧插件（能力位缺失）→ 409，提示更新插件。
  await assert.rejects(api.command(req(ownerCookie),undefined,'legacy','legacy',{line:'/help'}),{status:409})
  await assert.rejects(api.fork(req(ownerCookie),undefined,'legacy','legacy',{}),{status:409})
  await assert.rejects(api.cancel(req(ownerCookie),undefined,'legacy','legacy'),{status:409})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'legacy','legacy',{itemId:'q1',action:'edit',text:'改写'}),
    {status:409})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'legacy','legacy',{itemId:'q1',action:'remove'}),{status:409})

  await t.test('status refresh distinguishes checked, busy and unacknowledged legacy requests',async()=>{
    v2.respond=msg=>({type:'status-response',id:msg.id,checked:true})
    assert.deepEqual(await api.refreshStatus(req(ownerCookie),undefined,'device','session'),{requested:true,checked:true})
    assert.match(v2.requests.at(-1).id,/^[a-f0-9-]{36}$/)
    v2.respond=msg=>({type:'status-response',id:msg.id,checked:false})
    assert.deepEqual(await api.refreshStatus(req(ownerCookie),undefined,'device','session'),{requested:true,checked:false})
    assert.deepEqual(await api.refreshStatus(req(ownerCookie),undefined,'legacy','legacy'),{requested:true,checked:false})
    const device=devices.get(deviceKey('default','device'))
    Object.defineProperty(device.ws,'bufferedAmount',{value:Number.MAX_SAFE_INTEGER,configurable:true})
    try {
      assert.deepEqual(await api.refreshStatus(req(ownerCookie),undefined,'device','session'),{requested:false,checked:false})
      assert.equal(device.statusQueries.size,0)
    } finally { delete device.ws.bufferedAmount }
  })
  // ---- PUT queue：steer 向后兼容（不带 action 字段）----
  v2.respond=msg=>({type:'receipt',id:msg.id,status:'accepted'})
  assert.deepEqual(await api.steerQueued(req(ownerCookie),undefined,'device','session',{itemId:'q1'}),{status:'accepted'})
  assert.deepEqual(Object.keys(v2.requests.at(-1)).sort(),['id','itemId','session','type'])
  // ---- PUT queue：edit / remove ----
  assert.deepEqual(await api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'edit',text:' 改写内容 '}),{status:'accepted'})
  assert.deepEqual(v2.requests.at(-1),{type:'queue-update',id:v2.requests.at(-1).id,session:'session',
    itemId:'q1',action:'edit',text:' 改写内容 '})
  assert.deepEqual(await api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'remove'}),{status:'accepted'})
  assert.deepEqual(v2.requests.at(-1),{type:'queue-update',id:v2.requests.at(-1).id,session:'session',
    itemId:'q1',action:'remove'})
  // edit/remove 被拒绝 → 409，提示语区分。
  v2.respond=msg=>({type:'receipt',id:msg.id,status:'rejected'})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'edit',text:'改写'}),error=>error.status===409 && /未接受编辑/.test(error.message))
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'remove'}),error=>error.status===409 && /未接受移除/.test(error.message))
  v2.respond=undefined
  // 参数校验：非法 action / 缺文本 / 空白 / 超长。
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'delete'}),{status:400})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'edit'}),{status:400})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'edit',text:'   '}),{status:400})
  await assert.rejects(api.steerQueued(req(ownerCookie),undefined,'device','session',
    {itemId:'q1',action:'edit',text:'x'.repeat(32001)}),{status:400})

  // ---- POST cancel：终止当前回合 ----
  v2.respond=msg=>({type:'receipt',id:msg.id,status:'accepted'})
  assert.deepEqual(await api.cancel(req(ownerCookie),undefined,'device','session'),{status:'accepted'})
  assert.deepEqual(v2.requests.at(-1),{type:'cancel',id:v2.requests.at(-1).id,session:'session'})
  // 回合刚结束 → rejected → 409。
  v2.respond=msg=>({type:'receipt',id:msg.id,status:'rejected'})
  await assert.rejects(api.cancel(req(ownerCookie),undefined,'device','session'),
    error=>error.status===409 && /未接受终止/.test(error.message))
  v2.respond=undefined

  // ---- POST command ----
  v2.respond=msg=>({type:'command-response',id:msg.id,result:{matched:true,kind:'success',text:'已压缩'}})
  assert.deepEqual(await api.command(req(ownerCookie),undefined,'device','session',{line:'/compact now'}),
    {matched:true,kind:'success',text:'已压缩'})
  assert.deepEqual(v2.requests.at(-1),{type:'command-request',id:v2.requests.at(-1).id,session:'session',line:'/compact now'})
  // 未命中命令 → matched:false。
  v2.respond=msg=>({type:'command-response',id:msg.id,result:{matched:false}})
  assert.deepEqual(await api.command(req(ownerCookie),undefined,'device','session',{line:'/nosuch'}),{matched:false})
  // 错误结果与超长 text 截断（≤2000）。
  v2.respond=msg=>({type:'command-response',id:msg.id,result:{matched:true,kind:'error',text:'x'.repeat(2500)}})
  assert.deepEqual(await api.command(req(ownerCookie),undefined,'device','session',{line:'/bad'}),
    {matched:true,kind:'error',text:'x'.repeat(2000)})
  v2.respond=undefined
  // 行格式校验：必须以 / 开头、1..500。
  await assert.rejects(api.command(req(ownerCookie),undefined,'device','session',{line:'help'}),{status:400})
  await assert.rejects(api.command(req(ownerCookie),undefined,'device','session',{line:'/'+('x'.repeat(500))}),{status:400})
  await assert.rejects(api.command(req(ownerCookie),undefined,'device','session',{}),{status:400})

  // ---- POST fork ----
  v2.respond=msg=>({type:'fork-response',id:msg.id,sessionId:'session-child'})
  assert.deepEqual(await api.fork(req(ownerCookie),undefined,'device','session',{atSeq:5}),{sessionId:'session-child'})
  assert.deepEqual(v2.requests.at(-1),{type:'fork-request',id:v2.requests.at(-1).id,session:'session',atSeq:5})
  // 省略 atSeq → 线上不带该字段。
  assert.deepEqual(await api.fork(req(ownerCookie),undefined,'device','session',{}),{sessionId:'session-child'})
  assert.deepEqual(Object.keys(v2.requests.at(-1)).sort(),['id','session','type'])
  // 插件未回 sessionId → 409。
  v2.respond=msg=>({type:'fork-response',id:msg.id})
  await assert.rejects(api.fork(req(ownerCookie),undefined,'device','session',{}),{status:409})
  v2.respond=undefined
  // atSeq 校验：非安全非负整数 → 400。
  await assert.rejects(api.fork(req(ownerCookie),undefined,'device','session',{atSeq:-1}),{status:400})
  await assert.rejects(api.fork(req(ownerCookie),undefined,'device','session',{atSeq:'5'}),{status:400})

  // ---- SSE：commands / draft reasoning / message / trace 帧校验与转发 ----
  const abort=new AbortController()
  t.after(()=>abort.abort())
  const cachedMessage={seq:11,role:'user',text:'cached'}
  const scope=digest(JSON.stringify(['owner','default','device','session']))
  const tag=digest(JSON.stringify([scope,cachedMessage])).slice(0,24)
  const response=await fetch('http://127.0.0.1:'+port+'/?known='+tag,{headers:req(ownerCookie).headers,signal:abort.signal})
  assert.equal(response.status,200)
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  const next=async()=>{
    while(!buffer.includes('\n\n')) {
      const {value,done}=await reader.read()
      assert.ok(!done,'stream closed early')
      buffer+=value
    }
    const end=buffer.indexOf('\n\n'),event=buffer.slice(0,end)
    buffer=buffer.slice(end+2)
    return JSON.parse(event.slice('data: '.length))
  }
  for (let i=0;i<100 && v2.watch===undefined;i++) await delay(20)
  assert.ok(v2.watch,'device did not receive watch')
  const send=frame=>v2.ws.send(JSON.stringify({type:'frame',id:v2.watch,frame}))
  assert.equal((await next()).type,'snapshot')
  send({type:'snapshot',messages:[cachedMessage,{seq:12,role:'assistant',text:'new'}],draft:''})
  const delta=await next()
  assert.deepEqual(delta.retained,[11])
  assert.deepEqual(delta.messages.map(row=>row.seq),[12])
  send({type:'snapshot',messages:[{...cachedMessage,text:'edited'}],draft:''})
  const revision=await next()
  assert.equal(revision.messages[0].text,'edited')
  assert.notEqual(revision.messages[0].cacheTag,tag)
  send({type:'snapshot',messages:[],retained:[{seq:11,cacheTag:tag}],draft:''})
  assert.deepEqual((await next()).retained,[11])
  const longText='长文本🐳'.repeat(24000)+'正文末尾'
  send({type:'snapshot',messages:[{seq:13,role:'assistant',text:longText}],draft:''})
  const longSnapshot=await next()
  assert.ok(longSnapshot.messages[0]?.text===longText)
  send({type:'message',message:{seq:13,role:'assistant',text:longText}})
  const committed=await next()
  assert.ok(committed.message.text===longText)
  assert.equal(committed.message.cacheTag,longSnapshot.messages[0].cacheTag)
  const steps=Array.from({length:35},(_,i)=>({seq:i+1,role:i%7?'assistant':'user',text:'消息'+i}))
  send({type:'snapshot',messages:steps,draft:''})
  assert.deepEqual((await next()).messages.map(row=>row.seq),steps.map(row=>row.seq))
  // commands 帧：非法项（name 不匹配 / 缺 description）逐项丢弃，超长 hint 仅丢弃该字段。
  send({type:'commands',items:[
    {name:'compact',description:'压缩上下文',hint:'/compact'},
    {name:'Bad-Name',description:'x'},
    {name:'no_description'},
    {name:'fine',description:'y',hint:'z'.repeat(121)},
  ]})
  assert.deepEqual(await next(),{type:'commands',items:[
    {name:'compact',description:'压缩上下文',hint:'/compact'},
    {name:'fine',description:'y'}]})
  // draft reasoning 增量转发；超长（>48000）整帧丢弃。
  send({type:'draft',reasoning:'思考中'})
  assert.deepEqual(await next(),{type:'draft',reasoning:'思考中'})
  send({type:'draft',reasoning:'x'.repeat(48001)})
  send({type:'state',result:'done'})
  assert.deepEqual(await next(),{type:'state',result:'done'})
  // message 扩展：reasoning/toolCalls/usage 白名单；非法子项丢弃不丢整帧。
  send({type:'message',message:{seq:1,role:'assistant',text:'回答',
    reasoning:'推理正文',
    toolCalls:[{name:'bash',detail:'ls -la'},{name:''},{detail:'only-detail'},{name:'y'.repeat(101)},{name:'ok',detail:'d'.repeat(201)},'junk'],
    usage:{inputTokens:11,outputTokens:22,reasoningTokens:5,cacheReadTokens:-1,cacheWriteTokens:1.5,totalTokens:999}}})
  async function nextTaggedMessage() {
    const frame=await next()
    const {cacheTag,...message}=frame.message
    assert.equal(cacheTag,digest(JSON.stringify([scope,message])).slice(0,24))
    return {...frame,message}
  }
  assert.deepEqual(await nextTaggedMessage(),{type:'message',message:{seq:1,role:'assistant',text:'回答',reasoning:'推理正文',
    toolCalls:[{name:'bash',detail:'ls -la'},{name:'ok'}],
    usage:{inputTokens:11,outputTokens:22,reasoningTokens:5}}})
  // reasoning 超长（>16000）与 user 消息携带扩展 → 字段丢弃。
  send({type:'message',message:{seq:2,role:'assistant',text:'a',reasoning:'r'.repeat(16001)}})
  assert.deepEqual(await nextTaggedMessage(),{type:'message',message:{seq:2,role:'assistant',text:'a'}})
  send({type:'message',message:{seq:3,role:'user',text:'q',reasoning:'r',toolCalls:[{name:'bash'}],usage:{inputTokens:1}}})
  assert.deepEqual(await nextTaggedMessage(),{type:'message',message:{seq:3,role:'user',text:'q'}})
  // trace：command/run（name 必填，detail ≤200）与 command/done（result 必填 completed|error）。
  send({type:'trace',entry:{seq:10,time:1,type:'command/run',name:'compact',detail:'--force'}})
  assert.deepEqual(await next(),{type:'trace',entry:{seq:10,time:1,type:'command/run',name:'compact',detail:'--force'}})
  send({type:'trace',entry:{seq:11,time:1,type:'command/run',detail:'missing name'}})
  send({type:'trace',entry:{seq:12,time:1,type:'command/done',result:'completed',name:'compact'}})
  assert.deepEqual(await next(),{type:'trace',entry:{seq:12,time:1,type:'command/done',result:'completed',name:'compact'}})
  send({type:'trace',entry:{seq:13,time:1,type:'command/done',result:'canceled'}})
  send({type:'trace',entry:{seq:14,time:1,type:'tool/call',name:'bash',callId:'c1',detail:'参数摘要'}})
  assert.deepEqual(await next(),{type:'trace',entry:{seq:14,time:1,type:'tool/call',name:'bash',callId:'c1',detail:'参数摘要'}})
  send({type:'state',result:'done'})
  assert.deepEqual(await next(),{type:'state',result:'done'})
  await reader.cancel().catch(()=>{})

  // ---- 设备断开：挂起的 command/fork/queue 查询立即以 504 结束 ----
  const pending=[
    assert.rejects(api.command(req(ownerCookie),undefined,'quiet','quiet',{line:'/help'}),{status:504}),
    assert.rejects(api.fork(req(ownerCookie),undefined,'quiet','quiet',{}),{status:504}),
    assert.rejects(api.steerQueued(req(ownerCookie),undefined,'quiet','quiet',{itemId:'q1',action:'remove'}),{status:504}),
  ]
  for (let i=0;i<100 && quiet.requests.length<3;i++) await delay(20)
  quiet.ws.terminate()
  await Promise.all(pending)
})
