import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { availableSessions, chatPreview, connectDshChannel, mountRemoteConversations } from '../remote-conversations.js'

test('the initial workspace session has a readable title without changing its DSH identity',()=>{
  const sessionId='session-12345678-1234-4abc-8abc-abcdef123456'
  const row=(fields)=>availableSessions([{sessionId,updatedAt:123,...fields}])[0]
  assert.deepEqual(row({blank:true}),{id:sessionId,title:'新会话',blank:true,updatedAt:123,running:false})
  assert.equal(row({blank:true,projections:{values:{title:'   '}}}).title,'新会话')
  assert.equal(row({blank:false}).title,'未命名会话')
  assert.equal(row({running:true}).title,'未命名会话')
  assert.equal(row({sessionId:'session-vacp-chat-default-request'}).title,'新会话')
  assert.equal(row({blank:true,projections:{values:{title:'我的工作'}}}).title,'我的工作')
  assert.equal(row({blank:true,projections:{values:{title:'我的工作'}}}).blank,undefined)
  assert.equal(row({blank:false,projections:{values:{title:'题'.repeat(180)}}}).title,'题'.repeat(160))
})

test('catalogue previews exclude private model/tool records and count only readable replies',()=>{
  const record=(seq,type,content,kind)=>({event:{seq,type,data:{source:{kind},message:{content}}}})
  const hidden=[record(1,'user/message',[{type:'text',text:'system'}],'system'),
    record(3,'assistant/message',[{type:'reasoning',text:'private'},{type:'tool-call',name:'secret'}]),
    record(8,'tool/result',[{type:'text',text:'secret'}])]
  assert.equal(chatPreview(hidden),undefined)
  const answer=record(2,'assistant/message',[{type:'text',text:' 正在\n 登记 '}])
  assert.deepEqual(chatPreview([answer,...hidden]),{preview:'正在 登记',lastSeq:2,replySeqs:[2]})
  assert.equal(chatPreview([record(4,'user/message',[{type:'text',text:'文'.repeat(400)}],'user')]).preview.length,120)
})

function previewPage(text) {
  return {records:[
    {event:{seq:1,type:'assistant/message',data:{message:{content:[{type:'text',text}]}}}},
    {event:{seq:2,type:'turn/end',data:{reason:{kind:'completed'}}}},
  ]}
}

test('only a user stop is neutral in the catalogue and persisted status',async t=>{
  const reasons=[{kind:'aborted',reason:{kind:'user'}},{kind:'aborted',reason:{kind:'disposed'}},{kind:'error'},{kind:'completed'}]
  const host=previewHost(t,reasons.length,async({address})=>{
    const page=previewPage('partial')
    page.records[1].event.data.reason=reasons[Number(address.sessionId.slice(4))]
    return page
  })
  const socket=await host.connect()
  await setImmediate()
  const rows=socket.catalogues().at(-1)
  assert.deepEqual(reasons.map((_,i)=>rows.find(row=>row.id==='row-'+i)?.outcome),['stopped','error','error','completed'])
  assert.ok(host.writes.at(-1).entries.some(([id,status])=>id==='row-0' && status==='stopped'))
})

function previewHost(t,count,page) {
  const sessions=Array.from({length:count},(_,i)=>({sessionId:'row-'+i,updatedAt:count-i}))
  const original=globalThis.WebSocket
  let socket,owner
  const writes=[]
  globalThis.WebSocket=class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    packets=[]
    constructor(){socket=this}
    send(message){this.packets.push(JSON.parse(message))}
    close(){this.onclose({code:1000})}
    receive(message){this.onmessage({data:JSON.stringify(message)})}
    catalogues(){return this.packets.filter(p=>p.type==='catalog').map(p=>p.sessions)}
  }
  const ctx={
    profileContext:{dir:process.cwd(),name:'preview'},
    workspaceRegistry:{archivedSessionIds:[],list:()=>[{id:'main',title:'Main',path:process.cwd(),sessionIds:sessions.map(s=>s.sessionId)}]},
    sessionController:{list:async()=>({items:sessions}),page},
    credentials:{
      readRecord:async key=>key==='vacp-remote/preview'?{kind:'grant',payload:{identity:owner,groupGrants:{main:'default'}}}:undefined,
      modifyRecord:async (key,save)=>{if(key==='vacp-outcomes/preview')writes.push((await save()).payload)},
    },
    effect(){},on(){},get(){},
  }
  const service=mountRemoteConversations(ctx,async()=>undefined,callback=>callback(),{})
  t.after(()=>{service.close();globalThis.WebSocket=original})
  return {writes,service,async connect(token='a'){
    const address='http://localhost:3320'
    owner=createHash('sha256').update(address+'\n'+token).digest('hex')
    await service.sync({address,token},[{id:'ignored',role:'viewer'}])
    socket.receive({type:'welcome',v:1,catalogPages:true})
    await setImmediate()
    return socket
  }}
}

test('background catalogue reads publish a single fast batch and persist status without message text',async t=>{
  const start=Promise.withResolvers()
  let reads=0
  const host=previewHost(t,55,async({address})=>{
    reads++
    await start.promise
    return previewPage('preview '+address.sessionId)
  })
  const socket=await host.connect()
  assert.equal(socket.catalogues().length,1)
  start.resolve()
  await setImmediate()
  assert.equal(reads,50)
  assert.equal(socket.catalogues().length,2)
  assert.equal(socket.catalogues().at(-1).filter(row=>row.preview).length,50)
  assert.equal(host.writes.length,1)
  assert.equal(host.writes[0].entries.length,50)
  assert.ok(host.writes[0].entries.every(row=>row.length===3 && row[1]==='completed'))
})

test('a slow page cannot hold earlier previews, and explicit status promotes an in-flight read',async t=>{
  const second=Promise.withResolvers(), third=Promise.withResolvers()
  let reads=0
  const host=previewHost(t,3,async()=>{
    reads++
    return reads===1?previewPage('first'):reads===2?second.promise:third.promise
  })
  const socket=await host.connect()
  await t.waitFor(()=>assert.equal(socket.catalogues().at(-1)[0].preview,'first'),{timeout:2000})
  socket.receive({type:'status-request',id:'urgent',session:'row-1'})
  second.resolve(previewPage('second'))
  await setImmediate()
  assert.equal(reads,3)
  assert.equal(socket.catalogues().at(-1)[1].preview,'second')
  assert.deepEqual(socket.packets.at(-1),{type:'status-response',id:'urgent',checked:true})
  const published=socket.catalogues().length
  socket.receive({type:'status-request',id:'cached',session:'row-1'})
  await delay(250)
  assert.equal(socket.catalogues().length,published)
  assert.equal(host.writes.length,2)
  assert.equal(reads,3)
  third.resolve(previewPage('third'))
  await setImmediate()
  assert.equal(socket.catalogues().at(-1)[2].preview,'third')
})

test('switching owners and closing abort the current page even when the host returns a late result',async t=>{
  const stale=Promise.withResolvers(),pending=Promise.withResolvers()
  const signals=[]
  const host=previewHost(t,2,async(_,signal)=>{
    signals.push(signal)
    return signals.length===1?stale.promise:signals.length===2?previewPage('current'):pending.promise
  })
  await host.connect()
  const current=await host.connect('different')
  assert.equal(signals[0].aborted,true)
  assert.equal(signals.length,3,'new owner reads independently while the old request remains unresolved')
  stale.resolve(previewPage('old'))
  current.receive({type:'status-request',id:'status',session:'row-0'})
  await setImmediate()
  assert.equal(current.catalogues().at(-1)[0].preview,'current')
  assert.equal(signals.length,3)
  assert.equal(host.writes.length,1)
  host.service.close()
  assert.equal(signals[2].aborted,true)
  pending.resolve(previewPage('late'))
  await setImmediate()
  assert.equal(host.writes.length,1)
})

test('a native output limit preserves committed stream text in live and reopened Chat', async t=>{
  const packets=[], prompts=[]
  let socket
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    constructor(){socket=this}
    send(value){packets.push(JSON.parse(value))}
    close(){this.onclose({code:1000})}
    receive(value){this.onmessage({data:JSON.stringify(value)})}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.after(()=>{globalThis.WebSocket=original})
  const partial={seq:10,type:'assistant/message',data:{turn:1,message:{content:[{type:'tool-call'}]},
    stream:[{type:'text-chunks',texts:['已有','正文']}]}}
  const end={seq:11,type:'turn/end',data:{turn:1,reason:{kind:'max-tokens'}}}
  const records=[{event:partial},{event:end}]
  const controller={
    async *follow(){
      yield {type:'snapshot',records}
      for (const {event} of records) yield {type:'event',event}
    },
    async page(){return {records}},
    async prompt(input){prompts.push(input);return {accepted:true}},
  }
  const shared=new Map([['shared',{id:'shared',groups:[]}]])
  const link=connectDshChannel(controller,null,{address:'http://localhost:3320',token:'test'},'default',()=>shared,()=>true,{},
    undefined,()=>false,undefined,()=>[],undefined,undefined,async()=>true,new Map())
  t.after(()=>link.close())
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  socket.receive({type:'history-request',id:'older',session:'shared'})
  await setImmediate()
  const frames=packets.filter(packet=>packet.type==='frame').map(packet=>packet.frame)
  const snapshot=frames.find(frame=>frame.type==='snapshot')
  assert.equal(snapshot.result,'max-tokens')
  assert.equal(snapshot.messages[0].text,'已有正文')
  assert.deepEqual(snapshot.messages[1],{seq:11,role:'assistant',turn:1,text:'',outputLimited:true})
  assert.deepEqual(frames.filter(frame=>frame.type==='message').map(frame=>frame.message),snapshot.messages)
  assert.deepEqual(packets.find(packet=>packet.type==='history-response')?.messages,snapshot.messages)
  socket.receive({type:'prompt',id:'continue1',session:'shared',mode:'queue',text:'继续'})
  await setImmediate()
  assert.deepEqual(prompts,[{sessionId:'shared',requestId:'vacp:continue1',mode:'queue',content:[{type:'text',text:'继续'}]}])
})

test('queue frames follow the host inbox and a steer request answers with a receipt', async t=>{
  const packets=[], steered=[]
  let socket
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    constructor(){socket=this}
    send(value){packets.push(JSON.parse(value))}
    close(){this.onclose({code:1000})}
    receive(value){this.onmessage({data:JSON.stringify(value)})}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.after(()=>{globalThis.WebSocket=original})
  let queue=[{id:'item-1',placement:'queued',content:[{type:'text',text:'稍后处理'}]}]
  const controller={
    async *follow(){
      yield {type:'snapshot',records:[]}
      yield {type:'event',event:{seq:5,type:'agent/inbox/spliced',data:{}}}
      // 真实宿主的流保持打开；挂起等待避免 finally 提前清理去抖定时器。
      await new Promise(()=>{})
    },
    async state(){return {queue}},
    async updateQueue(request){steered.push(request);queue=[];return {accepted:true}},
  }
  const shared=new Map([['shared',{id:'shared',groups:[]}]])
  const link=connectDshChannel(controller,null,{address:'http://localhost:3320',token:'test'},'default',()=>shared,()=>true,{},
    undefined,()=>false,undefined,()=>[],undefined,undefined,async()=>true,new Map())
  t.after(()=>link.close())
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  const hello=packets.find(packet=>packet.type==='hello')
  assert.equal(hello.queueDock,true)
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await new Promise(resolve=>setTimeout(resolve,300))
  const frames=packets.filter(packet=>packet.type==='frame').map(packet=>packet.frame)
  assert.deepEqual(frames.filter(frame=>frame.type==='queue').map(frame=>frame.items),
    [[{id:'item-1',text:'稍后处理',placement:'queued'}]])
  socket.receive({type:'queue-update',id:'steer1',session:'shared',itemId:'item-1'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(steered,[{sessionId:'shared',itemId:'item-1',action:{kind:'steer'}}])
  assert.equal(packets.find(packet=>packet.id==='steer1')?.status,'accepted')
  // 未共享的会话一律拒绝，不做宿主调用。
  socket.receive({type:'queue-update',id:'steer2',session:'private',itemId:'item-1'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(steered.length,1)
  assert.equal(packets.find(packet=>packet.id==='steer2')?.status,'rejected')
})

test('steering targets the original shared session and image requests resolve through its recorded message', async t=>{
  const pixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8fkAAAAASUVORK5CYII='
  const ref={attachmentId:'reference',mediaType:'image/png',bytes:Buffer.from(pixel,'base64').length}
  const prompts=[],reads=[],packets=[]
  let socket
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    constructor(){socket=this}
    send(message){packets.push(JSON.parse(message))}
    close(){this.onclose({code:1000})}
    receive(message){this.onmessage({data:JSON.stringify(message)})}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.after(()=>{globalThis.WebSocket=original})
  const controller={
    async prompt(input){prompts.push(input);return {accepted:true}},
    async page(query){
      assert.deepEqual(query.address,{kind:'session',sessionId:'shared'})
      return {records:[{event:{seq:42,type:'user/message',data:{source:{kind:'user'},message:{content:[{type:'image',attachment:ref}]}}}}]}
    },
    async attachment(request){reads.push(request);return {attachment:ref,data:pixel}},
  }
  const shared=new Map([['shared',{id:'shared',groups:[]}]])
  let archived=false
  const link=connectDshChannel(controller,null,{address:'http://localhost:3320',token:'test'},'default',
    ()=>shared,()=>!archived,{},undefined,()=>false,undefined,()=>[],undefined,undefined,async()=>true,new Map(),
    undefined,undefined,undefined,async(session,valid)=>{
      assert.equal(session,'shared')
      assert.equal(valid(),true)
      archived=true
      return true
    })
  t.after(()=>link.close())
  socket.onopen()
  assert.equal(packets[0].steer,true)
  assert.equal(packets[0].chatImages,true)
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'prompt',id:'steer1',session:'shared',mode:'steer',text:'Use the new input'})
  socket.receive({type:'prompt',id:'private1',session:'private',mode:'steer',text:'Private'})
  socket.receive({type:'model-request',id:'image1',session:'shared',image:{seq:42,index:0,maxBytes:512}})
  socket.receive({type:'model-request',id:'image2',session:'shared',image:{seq:43,index:0,maxBytes:512}})
  await setImmediate()
  assert.equal(prompts.length,1)
  assert.deepEqual(prompts[0],{sessionId:'shared',requestId:'vacp:steer1',mode:'steer',content:[{type:'text',text:'Use the new input'}]})
  assert.deepEqual(reads,[{sessionId:'shared',attachment:ref}])
  const result=Object.fromEntries(packets.filter(packet=>packet.id).map(packet=>[packet.id,packet.result??packet.status??null]))
  assert.deepEqual(result,{steer1:'accepted',private1:'rejected',image1:pixel,image2:null})
  assert.equal(packets[0].archiveChat,true)
  socket.receive({type:'model-request',id:'archive',session:'shared',archive:true,owner:true})
  await setImmediate()
  assert.deepEqual(packets.find(packet=>packet.id==='archive').result,{archived:true})
  assert.deepEqual(packets.findLast(packet=>packet.type==='catalog').sessions,[])
})

test('new grants are personal, and remote pause preserves granted workspaces and member sharing', async t=>{
  const workspace='a1111111-1111-1111-1111-111111111111'
  const other='a2222222-2222-2222-2222-222222222222'
  const account={address:'http://localhost:3320',token:'test'}
  const sockets=[],packets=[]
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    constructor(){sockets.push(this)}
    send(message){packets.push(JSON.parse(message))}
    close(){this.onclose({code:1000})}
    receive(message){this.onmessage({data:JSON.stringify(message)})}
  }
  const original={fetch:globalThis.fetch,WebSocket:globalThis.WebSocket}
  globalThis.WebSocket=Socket
  const workspaces=[{id:workspace,role:'member'},{id:other,role:'member'}]
  globalThis.fetch=async()=>Response.json(workspaces)
  t.after(()=>Object.assign(globalThis,original))
  let handler,record
  const credentials=new Map(), credentialReads=[]
  const listeners=new Map()
  const ctx={
    profileContext:{dir:process.cwd(),name:'desktop'},
    workspaceRegistry:{archivedSessionIds:[],list:()=>[{id:'main',title:'Main',path:process.cwd(),sessionIds:['shared']}]},
    sessionController:{
      list:async()=>({items:[{sessionId:'shared',updatedAt:1}]}),
      rename:async({sessionId,title})=>{assert.equal(sessionId,'shared');return {title,seq:2}},
    },
    credentials:{
      readRecord:async key=>{credentialReads.push(key);return credentials.get(key)},
      modifyRecord:async(key,save)=>{
        const value=await save(credentials.get(key))
        credentials.set(key,value)
        if (key==='vacp-remote/desktop') record=value
      },
    },
    webServer:{register:route=>{handler=route.handler}},
    effect:callback=>callback(),
    on:(name,listener)=>listeners.set(name,listener),
    get:()=>undefined,
  }
  const service=mountRemoteConversations(ctx,async()=>account,callback=>callback(),{})
  t.after(()=>service.close())
  async function change(query,scope=workspace,method='POST') {
    let status,body
    await handler({url:'/api/vacp-plugin/conversations?workspace='+scope+'&'+query,method,
      headers:{'x-vacp-account-action':'1'}},{writeHead(code){status=code},end(json){body=JSON.parse(json)}},
      {principal:{kind:'owner'}})
    assert.equal(status,200)
    return body
  }
  let state=await change('group=main')
  assert.equal(state.webConfigAllowed,true)
  assert.equal(state.teamSettings.webAllowed,true)
  assert.equal(state.chatSettings.webAllowed,true)
  assert.equal(state.groups[0].workspaceShared,false)
  assert.equal(state.groups[0].enabled,true)
  assert.equal(state.groups[0].canCreate,true)
  await change('group=main&creation=0')
  state=await change('group=main')
  assert.equal(state.groups[0].canCreate,false)
  state=await change('group=main&memberAccess=read')
  assert.equal(state.groups[0].memberAccess,'read')
  assert.equal(state.groups[0].workspaceShared,false)
  assert.deepEqual(record.payload.readOnlyGroups,['main'])
  state=await change('group=main&memberAccess=operate')
  assert.equal(state.groups[0].workspaceShared,true)
  await change('group=main&creation=1')
  const socket=sockets[0]
  socket.receive({type:'welcome',v:1})
  await setImmediate()
  const catalog=()=>packets.findLast(packet=>packet.type==='catalog')
  await t.test('a failed status lookup is retryable and a checked unknown is cached',async()=>{
    let reads=0
    ctx.sessionController.page=async({address,maxMessages})=>{
      assert.deepEqual(address,{kind:'session',sessionId:'shared'})
      assert.equal(maxMessages,8)
      if (++reads===1) throw Error('temporary host timeout')
      return {records:[]}
    }
    for (const [id,session,checked] of [['failed','shared',false],['retry','shared',true],['cached','shared',true],['private','private',false]]) {
      socket.receive({type:'status-request',id,session})
      await setImmediate()
      assert.deepEqual(packets.find(p=>p.type==='status-response' && p.id===id),{type:'status-response',id,checked})
    }
    assert.equal(reads,2)
  })
  await t.test('persist a completed turn under a DSH-compatible key, separate from the grants',async()=>{
    ctx.sessionController.page=async()=>({records:[{event:{type:'turn/end',data:{reason:{kind:'completed'}}}}]})
    await listeners.get('api-session/status')('shared',false)
    await setImmediate()
    assert.deepEqual(credentials.get('vacp-outcomes/desktop')?.payload.entries,[['shared','completed',1]])
    for (const key of credentials.keys()) assert.match(key,/^[^/]+\/[^/]+$/)
  })
  await change('webConfigAllowed=0','default')
  assert.equal(record.payload.webConfigAllowed,false)
  const disabled=await change('',other,'GET')
  assert.equal(disabled.teamSettings.webAllowed,false)
  assert.equal(disabled.chatSettings.webAllowed,false)
  socket.receive({type:'chat-configure',id:'denied',group:'main',enabled:false})
  await setImmediate()
  assert.deepEqual(packets.at(-1),{type:'chat-configured',id:'denied',ok:false})
  await change('webConfigAllowed=1','default')
  const otherSocket=sockets.at(-1)
  otherSocket.receive({type:'welcome',v:1})
  otherSocket.receive({type:'team-configure',id:'enable-team',enabled:true})
  await setImmediate()
  assert.equal((await change('',other,'GET')).teamSettings.enabled,true)
  socket.receive({type:'chat-configure',id:'pause',group:'main',enabled:false})
  await setImmediate()
  assert.deepEqual(packets.at(-1),{type:'chat-configured',id:'pause',ok:true})
  assert.deepEqual(catalog().sessions,[])
  assert.deepEqual(catalog().groups,[])
  for(const patch of [{memberAccess:'off'},{membersCanChangePermissions:true},{canCreate:false}]){
    socket.receive({type:'chat-configure',id:'paused',group:'main',...patch})
    await setImmediate()
    assert.deepEqual(packets.at(-1),{type:'chat-configured',id:'paused',ok:false})
  }
  assert.deepEqual(catalog().chatSettings.groups,[{id:'main',name:'Main',enabled:false,memberAccess:'operate',membersCanChangePermissions:false,canCreate:true}])
  assert.deepEqual(record.payload.workspaceMemberGroups,['main'])
  assert.deepEqual(record.payload.groupCreation,['main'])
  service.close()
  ctx.sessionController.list=async()=>({items:[{sessionId:'shared',updatedAt:2,blank:true}]})
  const restored=mountRemoteConversations(ctx,async()=>account,callback=>callback(),{})
  t.after(()=>restored.close())
  credentialReads.length=0
  await restored.sync(account,workspaces)
  assert.ok(credentialReads.includes('vacp-outcomes/desktop'))
  const reopened=sockets.at(-2)
  reopened.receive({type:'welcome',v:1})
  await setImmediate()
  assert.deepEqual(catalog().sessions,[])
  reopened.receive({type:'chat-configure',id:'resume',group:'main',enabled:true})
  await setImmediate()
  assert.deepEqual(packets.at(-1),{type:'chat-configured',id:'resume',ok:true})
  assert.equal(catalog().groups[0].workspaceShared,true)
  assert.equal(catalog().groups[0].canCreate,true)
  assert.equal(catalog().sessions[0].id,'shared')
  assert.equal(catalog().sessions[0].blank,true)
  reopened.receive({type:'model-request',id:'rename',session:'shared',rename:'新标题'})
  await setImmediate()
  assert.equal(catalog().sessions[0].title,'新标题')
  assert.equal(catalog().sessions[0].blank,undefined)
  assert.deepEqual(packets.at(-1),{type:'model-response',id:'rename',result:{title:'新标题',seq:2}})
  async function configure(change,ok=true){
    reopened.receive({type:'chat-configure',id:'edit',group:'main',...change})
    await setImmediate()
    assert.deepEqual(packets.at(-1),{type:'chat-configured',id:'edit',ok})
  }
  await configure({membersCanChangePermissions:true})
  assert.equal(catalog().groups[0].membersCanChangePermissions,true)
  await configure({memberAccess:'read'})
  assert.equal(catalog().chatSettings.groups[0].membersCanChangePermissions,false)
  await configure({membersCanChangePermissions:true},false)
  await configure({canCreate:false})
  assert.equal(catalog().groups[0].canCreate,false)
  await configure({memberAccess:'off'})
  await configure({group:'private',enabled:true},false)
  await configure({memberAccess:'admin'},false)
  await configure({enabled:true,canCreate:true},false)

})
