import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { connectDshChannel, mountRemoteConversations } from '../remote-conversations.js'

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
  const ctx={
    profileContext:{dir:process.cwd()},
    workspaceRegistry:{archivedSessionIds:[],list:()=>[{id:'main',title:'Main',path:process.cwd(),sessionIds:['shared']}]},
    sessionController:{
      list:async()=>({items:[{sessionId:'shared',updatedAt:1}]}),
      rename:async({sessionId,title})=>{assert.equal(sessionId,'shared');return {title,seq:2}},
    },
    credentials:{readRecord:async()=>record,modifyRecord:async(_,save)=>{record=await save()}},
    webServer:{register:route=>{handler=route.handler}},
    effect:callback=>callback(),
    on:()=>{},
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
  await restored.sync(account,workspaces)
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
