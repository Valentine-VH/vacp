import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import {AgentPluginAccountController,AgentPluginSessionsController} from '../dist/agent-plugin-sessions.js'
import {pool} from '../dist/database.js'

test('workspace members can read the tag catalogue and administrators can change it',async t=>{
  const workspace=randomUUID(),user=randomUUID()
  const req={headers:{cookie:'vacp_session='+'a'.repeat(43)}}
  const tags=new AgentPluginSessionsController()
  let role='member'
  t.mock.method(pool,'query',async (sql,args)=>{
    if (sql.includes('FROM vacp_sessions')) return {rows:[{id:user}]}
    if (sql.includes('FROM vacp_workspaces')) return {rows:[{role}]}
    if (sql.includes('SELECT id,name,color FROM vacp_agent_tags')) {
      assert.deepEqual(args,[workspace])
      return {rows:[]}
    }
    if (sql.includes('INSERT INTO vacp_agent_tags')) {
      assert.equal(args[0],workspace)
      return {rows:[{id:args[1],name:args[2],color:args[3]}]}
    }
    assert.fail('Unexpected SQL')
  })
  assert.deepEqual(await tags.tags(req,workspace),[])
  await assert.rejects(tags.createTag(req,workspace,{name:'测试',color:'#8877AA'}),{status:403})
  role='admin'
  await assert.rejects(tags.createTag(req,workspace,{name:'测试',color:'initial'}),{status:400})
  const {name,color}=await tags.createTag(req,workspace,{name:' 测试 ',color:'#8877AA'})
  assert.deepEqual({name,color},{name:'测试',color:'#8877aa'})
})

test('DSH replaces its own workspace tag assignments only after validating every ID',async t=>{
  const workspace=randomUUID(),userId=randomUUID(),instance=randomUUID(),id=randomUUID()
  const req={headers:{authorization:'Bearer vacp_account_'+'x'.repeat(43)}}
  const controller=new AgentPluginAccountController()
  const writes=[]
  let allowed=true
  t.mock.method(pool,'connect',async()=>({release(){},async query(sql,args){
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return {rows:[]}
    if (sql.includes('FROM vacp_plugin_accounts')) {
      assert.equal(args[1],workspace)
      assert.equal(args[2],instance)
      return {rows:allowed?[{userId}]:[]}
    }
    if (sql.includes('pg_advisory_xact_lock')) return {rows:[]}
    if (sql.startsWith('SELECT t.id')) return {rows:[{id,name:'办公机',color:'#8877aa',selected:false}]}
    if (/^(DELETE|INSERT)/.test(sql)) {
      writes.push(args)
      return {rows:[]}
    }
    assert.fail('Unexpected SQL')
  }}))
  await assert.rejects(controller.setTags(req,workspace,instance,{tagIds:[randomUUID()]}),{status:400})
  assert.equal(writes.length,0)
  const updated=await controller.setTags(req,workspace,instance,{tagIds:[id,id.toUpperCase()]})
  assert.deepEqual(updated.tagIds,[id])
  assert.deepEqual(writes,[[workspace,userId,instance],[workspace,userId,instance,[id]]])
  allowed=false
  await assert.rejects(controller.setTags(req,workspace,instance,{tagIds:[]}),{status:403})
  assert.equal(writes.length,2)
})
