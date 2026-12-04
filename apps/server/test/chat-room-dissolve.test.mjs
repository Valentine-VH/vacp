import assert from 'node:assert/strict'
import test from 'node:test'
import {AgentTeamsController} from '../dist/agent-teams.js'
import {pool} from '../dist/database.js'
import {watchTeam} from '../dist/team-updates.js'

const workspace='a1111111-1111-1111-1111-111111111111'
const room='a2222222-2222-2222-2222-222222222222'
const req={headers:{cookie:'vacp_session='+'a'.repeat(43)}}

test('workspace room dissolution is restricted to creators and administrators', async t=>{
  let role='maintainer', creator='another-user', exists=true
  const writes=[],calls=[]
  t.mock.method(pool,'query',async()=>({rows:[{id:'actor',platformRole:'user'}]}))
  t.mock.method(pool,'connect',async()=>({
    async query(sql,args){
      calls.push(sql.trim())
      if (sql.includes("AS role FROM vacp_members")) return {rows:[{role}]}
      if (sql.trimStart().startsWith('SELECT') && sql.includes('FROM vacp_chat_rooms')) {
        assert.deepEqual(args.slice(0,2),[room,workspace])
        assert.match(sql,/FOR UPDATE/)
        return {rowCount:Number(exists),rows:exists ? [{id:room,kind:'direct',createdBy:creator}] : []}
      }
      if (sql.startsWith('DELETE')) {
        writes.push(sql)
        if (sql.startsWith('DELETE FROM vacp_chat_rooms')) exists=false
      }
      return {rowCount:1,rows:[]}
    },
    release(){},
  }))
  const events=[]
  t.after(watchTeam(room,()=>events.push(calls.at(-1))))
  const controller=new AgentTeamsController()
  const dissolve=()=>controller.dissolve(req,workspace,room)
  await assert.rejects(dissolve(),{status:403})
  role='viewer'
  creator='actor'
  await assert.rejects(dissolve(),{status:403})
  assert.deepEqual(writes,[])
  role='member'
  assert.equal((await dissolve()).id,room)
  assert.deepEqual(events,['COMMIT'])
  assert.match(writes[0],/DELETE FROM vacp_mock_tasks/)
  assert.match(writes[1],/DELETE FROM vacp_chat_rooms/)
  assert.equal(exists,false)
  await assert.rejects(dissolve(),{status:404})
  exists=true
  creator=null
  role='admin'
  assert.equal((await dissolve()).id,room)
  assert.deepEqual(events,['COMMIT','COMMIT'])
})

test('room archive and private-chat naming are personal preferences with membership checks',async t=>{
  let joined=true
  const writes=[]
  t.mock.method(pool,'query',async()=>({rows:[{id:'actor',platformRole:'user'}]}))
  t.mock.method(pool,'connect',async()=>({
    release(){},
    async query(sql,args){
      if(sql.includes('FROM vacp_chat_rooms')) {
        assert.deepEqual(args,[room,workspace,'actor'])
        return {rows:joined?[{id:room,kind:'direct'}]:[]}
      }
      if(sql.includes('INSERT INTO vacp_chat_room_preferences'))writes.push(args)
      else assert.ok(['BEGIN','COMMIT','ROLLBACK'].includes(sql))
      return {rows:[]}
    },
  }))
  const controller=new AgentTeamsController()
  assert.deepEqual(await controller.archive(req,workspace,room,{archived:true}),{archived:true})
  assert.deepEqual(await controller.rename(req,workspace,room,{title:'私聊备注'}),{title:'私聊备注'})
  assert.deepEqual(await controller.archive(req,workspace,room,{archived:false}),{archived:false})
  joined=false
  await assert.rejects(controller.archive(req,workspace,room,{archived:true}),{status:404})
  assert.deepEqual(writes,[[room,'actor',true],[room,'actor','私聊备注'],[room,'actor',false]])
})
