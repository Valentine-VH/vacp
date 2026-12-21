import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {runPlanner} from '../codex-plan.js'
import {apply,registerPlanner} from '../host.js'
import manifest from '../package.json' with {type:'json'}

test('VACP registers codex-plan for DSH without needing a remote account',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-planner-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const skills=[]
  let ready
  const ctx={profileContext:{dir},effect(){},skills:{register(s){skills.push(s);return ()=>skills.pop()}},
    inject(names,fn){
      if(names.length===1 && names[0]==='profileContext')ready=fn(ctx)
      if(names.includes('skills'))fn(ctx)
    }}
  apply(ctx)
  await ready
  assert.equal(skills.length,1)
  skills.pop()
  const planner=await registerPlanner(ctx)
  assert.equal(skills.length,1)
  await planner.set(false)
  assert.equal(skills.length,0)
  const restored=await registerPlanner(ctx)
  assert.equal(skills.length,0)
  await restored.set(true)
  assert.equal(skills.length,1)
  assert.equal(skills[0].name,'codex-plan')
  assert.ok(manifest.files.includes('codex-plan.js') && manifest.files.includes('codex-skill.js'))
})

test('model confirmation, probe, review choice and single use tickets',async()=>{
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
