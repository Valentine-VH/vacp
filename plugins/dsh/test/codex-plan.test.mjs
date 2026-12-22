import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {runPlanner} from '../../../apps/server/src/codex-plan/plan.mjs'
import {repositorySkill,officialId} from '../repository-download.js'
import pkg from '../../../apps/server/src/planner-package.json' with {type:'json'}
import manifest from '../package.json' with {type:'json'}

test('planner requires an explicit verified repository download and caches the package',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-planner-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  assert.ok(!manifest.files.some(f=>/^codex-/.test(f)))
  assert.equal(await repositorySkill(dir),undefined)
  const client={connectWorkspace:async()=>({accessToken:'ticket',expiresAt:new Date(Date.now()+60000)}),
    getSkill:async(token,id)=>{assert.equal(token,'ticket');return {id,content:'tampered'}}}
  const account={token:'repo-test'}
  await assert.rejects(repositorySkill(dir,client,account,'space'),/校验/)
  client.getSkill=async()=>({id:officialId,content:JSON.stringify(pkg)})
  const skill=await repositorySkill(dir,client,account,'space')
  assert.equal(skill.name,'codex-plan')
  assert.match(skill.content,/plan.mjs/)
  assert.deepEqual(await repositorySkill(dir),skill)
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
