import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createWorkspaceResources} from '../workspace-resources.js'

test('profile skills load in unbound sessions across catalogs and disappear on disable, revocation or logout',async t=>{
  const w1='11111111-1111-4111-8111-111111111111'
  const w2='22222222-2222-4222-8222-222222222222'
  const s1='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const s2='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const content='Reviewed skill body'
  const digest=createHash('sha256').update(content).digest('hex')
  let revoked=false
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const path=new URL(url).pathname
    if(path.endsWith('/session'))return Response.json({accessToken:path.includes(w1)?w1:w2,expiresAt:new Date(Date.now()+60000).toISOString()})
    if(path.endsWith('/config')){
      const workspace=options.headers.get('Authorization').slice(7)
      const id=workspace===w1?s1:s2
      return Response.json({plugin:'dsh',workspaceId:workspace,skills:revoked?[]:[{id,name:'Skill '+id,version:'1',digest}],mcps:revoked?[]:[{id,name:id}]})
    }
    if(path.includes('/skills/'))return Response.json({id:path.split('/').at(-1),content})
    throw Error('Unexpected request '+path)
  })
  function session(){
    let provider
    const manager=createWorkspaceResources({inject(services,fn){fn({skills:{registerProvider(factory){provider=factory({invalidate(){}})}}})}})
    return {manager,get provider(){return provider}}
  }
  const a=session(),b=session()
  const account={address:'https://skills.example.test',token:'profile-skills-test'}
  const selected={[w1]:[s1],[w2]:[s2]}
  for(const entry of [a,b]){
    await entry.manager.sync(account,undefined)
    await entry.manager.syncSkills(account,selected)
    assert.equal((await entry.provider.list()).length,2)
  }
  const candidate=(await a.provider.list())[0]
  assert.equal((await a.provider.get(candidate,{})).content,content)
  await a.manager.syncSkills(account,{[w2]:[s2]})
  assert.equal(await a.provider.get(candidate,{}),undefined)
  assert.equal((await a.provider.list()).length,1)
  await a.manager.syncMcps(account,selected)
  assert.deepEqual(a.manager.status().mcps.map(m=>m.id),[s1,s2])
  await a.manager.syncMcps(account,{[w2]:[s2]})
  assert.deepEqual(a.manager.status().mcps.map(m=>m.id),[s2])
  revoked=true
  await a.manager.syncMcps(account,selected)
  assert.deepEqual(a.manager.status().mcps,[])
  await a.manager.syncSkills(account,selected)
  assert.deepEqual(await a.provider.list(),[])
  await b.manager.clear()
  assert.deepEqual(await b.provider.list(),[])
})
