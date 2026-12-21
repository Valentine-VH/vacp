import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
import {Module} from '@nestjs/common'
import {NestFactory} from '@nestjs/core'
import {FastifyAdapter} from '@nestjs/platform-fastify'
import {connectDshChannel} from '../../../plugins/dsh/remote-conversations.js'
import {devices,deviceKey} from '../dist/agent-presence.js'
import {pool} from '../dist/database.js'
import {DshConversationsController,installDshConnector} from '../dist/dsh-conversations.js'
import {rewriteMobileUrl} from '../dist/mobile-access.js'

test('Web and Android read modelController.catalog and switch the same DSH session after a live gateway check', {timeout:15000},async t=>{
  const workspace=randomUUID(),device=randomUUID(),provider='vacp-'+workspace
  const native={provider:'local',model:'chat'}
  const gateway={provider,model:'chat',reasoningEffort:'high'}
  let mobileUser='owner',gatewayState='empty',catalogueDown=false,partial=false,mismatch
  let current=null,choices=[],refreshes=0,blocked=false
  const prompts=[]
  t.mock.method(pool,'query',async sql=>{
    if (sql.includes('FROM vacp_plugin_accounts')) return {rows:[{id:device,userId:'owner',name:'DSH'}]}
    if (sql.includes('FROM vacp_sessions')) return {rows:[{id:'owner'}]}
    if (sql.includes('FROM vacp_mobile_sessions')) return {rows:[{id:mobileUser}]}
    if (sql.includes('FROM vacp_workspaces')) return {rows:[{id:workspace,name:'Shared',role:'member'}]}
    if (sql.includes('INSERT INTO vacp_agent_workspace_devices')) return {rows:[]}
    if (sql.includes('vacp_remote_prompts')) return {rowCount:1,rows:[]}
    assert.fail('Unexpected query')
  })
  const modelController={
    async catalog(){
      assert.equal(this,modelController)
      if (blocked) return new Promise(()=>{})
      if (catalogueDown) throw Error('internal diagnostics must stay local')
      const groups=[{id:'local',name:'Host',models:[{id:'chat',name:'Local'}]}]
      if (partial) return {default:native,groups,failures:[{id:provider,message:'private provider failure'}]}
      return {default:native,groups:[...groups,...choices]}
    },
  }
  const controller={
    async projections(){if(blocked)return new Promise(()=>{});return {values:{modelSelection:{next:current},permissions:{currentValue:'read-only'}}}},
    async selectModel({sessionId,...selection}){
      assert.equal(sessionId,'shared')
      if (mismatch) return {selected:mismatch}
      current=selection
      return {selected:selection}
    },
    async prompt({sessionId}){prompts.push({sessionId,current});return {accepted:true}},
  }
  const registry={
    modelController,
    async refresh(){
      refreshes++
      if (gatewayState==='timeout') throw new DOMException('timeout','TimeoutError')
      if (gatewayState==='denied') throw Object.assign(new Error('denied'),{status:403})
      if (gatewayState==='down') throw Error('private upstream failure')
      choices=gatewayState==='empty'?[]:[{id:provider,name:'VACP · Shared',models:[{id:'chat',name:'chat',
        reasoning:{efforts:[{id:'high',name:'高'}],defaultEffort:'high'}}]}]
      return choices.length
    },
    hasModel:(_,id,model)=>id===provider && model==='chat',
    supportsImage:id=>id===provider?true:undefined,
  }
  class TestModule {}
  Module({controllers:[DshConversationsController]})(TestModule)
  const app=await NestFactory.create(TestModule,new FastifyAdapter({rewriteUrl:rewriteMobileUrl}),{logger:false})
  await app.listen(0,'127.0.0.1')
  const origin=await app.getUrl(),oldOrigin=process.env.VACP_MOBILE_HTTPS_ORIGIN
  process.env.VACP_MOBILE_HTTPS_ORIGIN=origin.replace('http:','https:')
  const stop=installDshConnector(app.getHttpServer())
  const shared=new Map([['shared',{id:'shared',title:'Shared',groups:['main']}]])
  const link=connectDshChannel(controller,{}, {address:origin,token:'vacp_account_'+'a'.repeat(43)},workspace,
    ()=>shared,()=>true,undefined,undefined,()=>false,undefined,()=>[{id:'main',name:'Main',memberAccess:'operate'}],
    undefined,()=>undefined,async()=>true,new Map(),undefined,undefined,undefined,undefined,undefined,registry)
  t.after(async()=>{
    link.close()
    stop()
    await app.close()
    if (oldOrigin===undefined) delete process.env.VACP_MOBILE_HTTPS_ORIGIN
    else process.env.VACP_MOBILE_HTTPS_ORIGIN=oldOrigin
  })
  for (let i=0;i<100 && !devices.get(deviceKey(workspace,device))?.ready;i++) await delay(20)
  assert.equal(devices.get(deviceKey(workspace,device))?.modelPicker,true,'the device must advertise model switching before Web/App request the list')
  const path='workspaces/'+workspace+'/dsh-conversations/'+device+'/shared/'
  const client=(prefix,headers)=>async (body,status=200,resource='model')=>{
    const response=await fetch(origin+'/api/v1/'+prefix+path+resource,{
      method:body ? resource==='model'?'PUT':'POST' : 'GET',
      headers:body?{...headers,'content-type':'application/json'}:headers,body:JSON.stringify(body),
    })
    const data=await response.json()
    assert.equal(response.status,status,JSON.stringify(data))
    return data
  }
  const web=client('',{cookie:'vacp_session='+'o'.repeat(43)})
  const mobile=client('mobile/app/',{authorization:'Bearer vacp_ma_'+'m'.repeat(43),'x-forwarded-proto':'https'})
  const sessions=await fetch(origin+'/api/v1/workspaces/'+workspace+'/dsh-conversations/devices/'+device+'/catalogue?group=main',
    {headers:{cookie:'vacp_session='+'o'.repeat(43)}})
  assert.equal(sessions.status,200)
  assert.equal((await sessions.json()).sessions[0].modelPicker,true)
  const first=await web()
  assert.equal(first.modelIssue,'gateway-empty')
  assert.deepEqual(first.fallback,native)
  assert.equal(first.groups.length,1)
  gatewayState='enabled'
  const live=await mobile()
  assert.equal(live.groups[1].models[0].supportsImage,true)
  assert.equal(live.groups[1].models[0].reasoning.defaultEffort,'high')
  assert.deepEqual(await mobile(gateway),gateway)
  assert.deepEqual((await web()).current,gateway)
  assert.equal((await web({id:randomUUID(),text:'test'},200,'messages')).status,'accepted')
  assert.deepEqual(prompts,[{sessionId:'shared',current:gateway}])
  assert.match((await web({...gateway,reasoningEffort:'low'},409)).message,/思考等级/)
  mobileUser='member'
  await mobile(native,403)
  mobileUser='owner'
  partial=true
  const available=await mobile()
  assert.equal(available.modelIssue,'gateway-unavailable')
  assert.deepEqual(available.groups,first.groups)
  assert.doesNotMatch(JSON.stringify(available),/private provider/)
  assert.match((await web(gateway,409)).message,/读取 DSH 模型/)
  partial=false
  gatewayState='timeout'
  const delayed=await mobile()
  assert.equal(delayed.modelIssue,'gateway-unavailable')
  assert.deepEqual(delayed.groups,live.groups)
  assert.match((await mobile(gateway,409)).message,/同步/)
  gatewayState='denied'
  assert.deepEqual((await web()).groups,first.groups)
  gatewayState='down'
  const degraded=await web()
  assert.equal(degraded.modelIssue,'gateway-unavailable')
  assert.deepEqual(degraded.groups,first.groups)
  assert.doesNotMatch(JSON.stringify(degraded),/private upstream/)
  assert.match((await mobile(gateway,409)).message,/同步/)
  const reads=refreshes
  assert.deepEqual(await web(native),native)
  assert.equal(refreshes,reads)
  gatewayState='enabled'
  for (mismatch of [native,{...gateway,model:'other'},{provider,model:'chat'}]) {
    assert.match((await mobile(gateway,409)).message,/不一致/)
  }
  mismatch=undefined
  registry.pickerGroups=()=>choices
  blocked=true
  const recovered=await mobile()
  assert.deepEqual(recovered.groups,[live.groups[1]])
  assert.equal(recovered.modelIssue,'gateway-unavailable')
  blocked=false
  catalogueDown=true
  assert.deepEqual((await web()).groups,[live.groups[1]])
  assert.deepEqual(await mobile(gateway),gateway)
  await web(native,409)
  gatewayState='denied'
  assert.deepEqual((await mobile()).groups,[])
  catalogueDown=false
  assert.deepEqual(await mobile(native),native)
  gatewayState='empty'
  assert.match((await web(gateway,409)).message,/已不可用/)
  assert.deepEqual((await mobile()).current,native)
  catalogueDown=true
  const offline=await mobile()
  assert.equal(offline.modelIssue,'catalogue-unavailable')
  assert.equal(offline.permissions.current,'read-only')
  assert.doesNotMatch(JSON.stringify(offline),/internal diagnostics/)
  await web(native,409)
})
