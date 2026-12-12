import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { connectDshChannel, mountRemoteConversations } from '../remote-conversations.js'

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
  assert.deepEqual(catalog().chatSettings.groups,[{id:'main',name:'Main',enabled:false}])
  assert.deepEqual(record.payload.workspaceMemberGroups,['main'])
  assert.deepEqual(record.payload.groupCreation,['main'])
  service.close()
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
  reopened.receive({type:'model-request',id:'rename',session:'shared',rename:'新标题'})
  await setImmediate()
  assert.equal(catalog().sessions[0].title,'新标题')
  assert.deepEqual(packets.at(-1),{type:'model-response',id:'rename',result:{title:'新标题',seq:2}})
})
