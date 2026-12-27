import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {EventEmitter} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough,Readable} from 'node:stream'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {request,runPlanner} from '../../../apps/server/src/acp-plan/plan.mjs'
import {acpSkill} from '../../../apps/server/src/acp-plan/skill.mjs'
import {plannerRelease} from '../../../apps/server/src/official-skills.ts'
import {repositorySkill,officialId} from '../repository-download.js'
import pkg from '../../../apps/server/src/planner-package.json' with {type:'json'}
import manifest from '../package.json' with {type:'json'}

test('planner requires an explicit verified repository download and caches the package',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-planner-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  assert.ok(!manifest.files.some(f=>/^acp-plan|^plan\.mjs/.test(f)))
  assert.equal(officialId,plannerRelease.id)
  const {name,content,description}=acpSkill('__VACP_RUNNER__')
  const runner=await readFile(new URL('../../../apps/server/src/acp-plan/plan.mjs',import.meta.url),'utf8')
  assert.deepEqual(pkg,{name,content,description,runner:runner.replaceAll('\r\n','\n')})
  assert.equal(await repositorySkill(dir),undefined)
  const client={connectWorkspace:async()=>({accessToken:'ticket',expiresAt:new Date(Date.now()+60000)}),
    getSkill:async(token,id)=>{assert.equal(token,'ticket');return {id,content:'tampered'}}}
  const account={token:'repo-test'}
  await assert.rejects(repositorySkill(dir,client,account,'space'),/校验/)
  client.getSkill=async()=>({id:officialId,content:JSON.stringify(pkg)})
  const skill=await repositorySkill(dir,client,account,'space')
  assert.equal(skill.name,'acp-plan')
  assert.match(skill.content,/plan.mjs/)
  assert.match(skill.content,/1 小时/)
  assert.deepEqual(await repositorySkill(dir),skill)
})

test('model confirmation, probe, review choice and single use tickets',async t=>{
  configure(t,true)
  const calls=[]
  const run=(...args)=>runPlanner(args,Readable.from(['brief']),async(mode,model,body)=>{
    calls.push([mode,model,body])
    if(mode==='probe')return {ok:model==='chosen'}
    if(mode==='review')return {verdict:'pass',findings:[],unverified:[]}
    return {goal:'g',tasks:[{id:'a',objective:'task',scope:[],dependsOn:[],verify:'test'}]}
  })
  await assert.rejects(run('probe'),/选择/)
  await assert.rejects(run('probe','unavailable'),/未通过/)
  const {planKey}=await run('probe','chosen')
  assert.deepEqual(calls,[['probe','unavailable','OK'],['probe','chosen','OK']])
  await assert.rejects(run('plan','chosen',planKey),/终审/)
  await assert.rejects(run('plan','other',planKey,'yes'),/不匹配/)
  await assert.rejects(run('review','chosen',planKey),/不匹配/)
  delete process.env.VACP_ACP_COMMAND
  await assert.rejects(run('plan','chosen',planKey,'yes'),/Agent.*不匹配/)
  process.env.VACP_ACP_COMMAND=process.execPath
  assert.equal(calls.length,2)
  const no=await run('plan','chosen',planKey,'no')
  assert.equal(no.reviewKey,undefined)
  await assert.rejects(run('plan','chosen',planKey,'yes'),/已使用/)
  const next=await run('probe','chosen')
  const yes=await run('plan','chosen',next.planKey,'yes')
  assert.equal((await run('review','chosen',yes.reviewKey)).review.verdict,'pass')
  await assert.rejects(run('review','chosen',yes.reviewKey),/已使用/)
  assert.deepEqual(calls.map(x=>x[0]),['probe','probe','plan','probe','plan','review'])
})

function configure(t,acp){
  for(const key of ['VACP_ACP_COMMAND','VACP_ACP_ARGS','CODEX_CLI_PATH']){
    const original=process.env[key]
    delete process.env[key]
    t.after(()=>{
      if(original===undefined)delete process.env[key]
      else process.env[key]=original
    })
  }
  process.env.CODEX_CLI_PATH=process.execPath
  if(acp)process.env.VACP_ACP_COMMAND=process.execPath
}

function peer(mode='probe',model='default'){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}})
  const sent=[],launches=[]
  child.stdin.on('data',buffer=>sent.push(JSON.parse(buffer)))
  const result=request(mode,model,'OK',(...args)=>{launches.push(args);return child})
  const emit=data=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
  const reply=(id,result)=>emit({id,result})
  const update=(text,sessionId='s')=>emit({method:'session/update',params:{sessionId,update:{
    sessionUpdate:'agent_message_chunk',content:{type:'text',text}
  }}})
  function ready(session={}){
    reply(1,{protocolVersion:1,agentInfo:{name:'local-test'}})
    reply(2,{sessionId:'s',...session})
  }
  return {child,sent,launches,result,emit,reply,update,ready}
}

test('ACP uses configured argv, lists grouped model IDs and waits for end_turn after streaming',async t=>{
  configure(t,true)
  process.env.VACP_ACP_ARGS='["agent with spaces.mjs","--stdio"]'
  const model=JSON.stringify(['provider','long model'])
  const options=currentValue=>({configOptions:[{category:'model',id:'route',type:'select',currentValue,
    options:[{group:'provider',options:[{value:'first'},{value:model}]}]}]})
  const list=peer('models')
  list.ready(options('first'))
  assert.deepEqual(await list.result,{agent:'local-test',models:['first',model]})
  assert.deepEqual(list.sent.map(m=>m.method),['initialize','session/new'])
  const p=peer('probe',model)
  const [[file,args,flags]]=p.launches
  assert.equal(file,process.execPath)
  assert.deepEqual(args,['agent with spaces.mjs','--stdio'])
  assert.equal(flags.shell,false)
  assert.equal(p.sent[0].params.protocolVersion,1)
  p.ready(options('first'))
  await nextTurn()
  assert.deepEqual(p.sent[2],{jsonrpc:'2.0',id:3,method:'session/set_config_option',
    params:{sessionId:'s',configId:'route',value:model}})
  p.reply(3,options(model))
  p.update('ignored','another-session')
  p.emit({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ignored'}}}})
  p.update('{"ok":')
  p.update('true}')
  await nextTurn()
  assert.equal(p.sent[3].method,'session/prompt')
  assert.match(p.sent[3].params.prompt[0].text,/\nOK$/)
  assert.ok(!p.child.killed)
  p.reply(4,{stopReason:'end_turn'})
  p.child.stdout.end()
  assert.deepEqual(await p.result,{ok:true})
  assert.ok(p.child.killed)
})

test('no ACP configuration retains Codex read-only app-server and reports errors immediately',async t=>{
  configure(t,false)
  const p=peer('probe','chosen')
  assert.deepEqual(p.launches[0][1],['app-server','--stdio'])
  p.reply(1,{})
  p.reply(2,{thread:{id:'thread',ephemeral:true},model:'chosen'})
  p.reply(3,{turn:{id:'turn'}})
  p.emit({method:'error',params:{threadId:'thread',error:{message:'turn rejected'}}})
  await assert.rejects(p.result,/turn rejected/)
  assert.equal(p.sent[2].params.sandbox,'read-only')
  assert.equal(p.sent[3].method,'turn/start')
  assert.ok(p.child.killed)
})

test('Codex can complete just before the same one-hour deadline',async t=>{
  configure(t,false)
  t.mock.timers.enable({apis:['setTimeout']})
  const p=peer('probe','chosen')
  p.reply(1,{})
  p.reply(2,{thread:{id:'thread',ephemeral:true},model:'chosen'})
  p.reply(3,{turn:{id:'turn',status:'inProgress'}})
  await nextTurn()
  t.mock.timers.tick(3_599_999)
  p.emit({method:'item/completed',params:{threadId:'thread',item:{type:'agentMessage',text:'{"ok":true}'}}})
  p.emit({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})
  assert.deepEqual(await p.result,{ok:true})
})

test('ACP requires explicit default selection and confirms a changed model before sending the prompt',async t=>{
  configure(t,true)
  const list=peer('models')
  list.ready()
  assert.deepEqual(await list.result,{agent:'local-test',models:['default'],agentDefault:true})
  const unknown=peer('probe','other')
  unknown.ready()
  await assert.rejects(unknown.result,/默认模型/)
  const mismatch=peer('probe','chosen')
  const configOptions=[{id:'model',currentValue:'other',options:[{value:'chosen'},{value:'other'}]}]
  mismatch.ready({configOptions})
  mismatch.reply(3,{configOptions})
  await assert.rejects(mismatch.result,/模型设置不匹配/)
  assert.ok(!mismatch.sent.some(m=>m.method==='session/prompt'))
})

test('malformed ACP settings never start the Codex fallback',async t=>{
  configure(t,false)
  process.env.VACP_ACP_ARGS='["acp"]'
  const missing=peer()
  await assert.rejects(missing.result,/VACP_ACP_COMMAND/)
  assert.equal(missing.launches.length,0)
  process.env.VACP_ACP_COMMAND=process.execPath
  process.env.VACP_ACP_ARGS='[123]'
  const invalid=peer()
  await assert.rejects(invalid.result,/VACP_ACP_ARGS/)
  assert.equal(invalid.launches.length,0)
})

test('one-hour deadline includes silence and is not extended by partial messages',async t=>{
  configure(t,true)
  t.mock.timers.enable({apis:['setTimeout']})
  const slow=peer()
  slow.ready()
  await nextTurn()
  t.mock.timers.tick(3_599_999)
  slow.update('{"ok":true}')
  slow.reply(4,{stopReason:'end_turn'})
  assert.deepEqual(await slow.result,{ok:true})
  const pending=peer()
  pending.ready()
  await nextTurn()
  t.mock.timers.tick(3_599_999)
  pending.update('{"ok":')
  await nextTurn()
  assert.ok(!pending.child.killed)
  t.mock.timers.tick(1)
  await assert.rejects(pending.result,/超时.*1 小时/)
  assert.ok(pending.child.killed)
})

test('ACP failures, aborted turns and disconnects end the wait without restarting',async t=>{
  configure(t,true)
  for(const [stop,reason] of [
    [p=>p.emit({id:4,error:{code:-32000,message:'agent problem'}}),/agent problem/],
    [p=>p.emit({method:'session/error',params:{sessionId:'s',message:'session failed'}}),/session failed/],
    [p=>p.reply(4,{stopReason:'cancelled'}),/cancelled/],
    [p=>p.emit({id:9,method:'session/request_permission',params:{}}),/拒绝/],
    [p=>p.emit({method:'session/closed',params:{sessionId:'s'}}),/已关闭/],
    [p=>p.reply(2,{sessionId:'s'}),/不匹配/],
    [p=>p.child.emit('error',Error('process failed')),/process failed/],
    [p=>p.child.stdout.end(),/连接已关闭/],
    [p=>p.child.emit('close',1),/连接已关闭/],
    [p=>p.child.stdin.emit('error',Error('broken pipe')),/broken pipe/],
    [p=>p.child.stdout.emit('error',Error('read failed')),/read failed/],
  ]){
    const p=peer()
    p.ready()
    p.update('{"ok":true}')
    await nextTurn()
    stop(p)
    await assert.rejects(p.result,reason)
    assert.ok(p.child.killed)
    assert.equal(p.launches.length,1)
  }
})
