import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

const hash=text=>createHash('sha256').update(text).digest('hex')
const token=()=>randomBytes(32).toString('base64url')

test('Team retry permissions, isolation and idempotency on PostgreSQL',{skip:!process.env.VACP_TEST_DATABASE_URL},async t=>{
  const schema='team_retry_'+randomUUID().replaceAll('-','')
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-csearch_path='+schema)
  process.env.DATABASE_URL=url.href
  const {migrateIdentity,pool}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const {AgentTeamsController}=await import('../dist/agent-teams.js')
  const api=new AgentTeamsController()
  const workspace=randomUUID(),room=randomUUID(),other=randomUUID(),agentId=randomUUID()
  await pool.query("INSERT INTO vacp_workspaces VALUES($1,'Retry test')",[workspace])
  await pool.query("INSERT INTO vacp_chat_rooms(id,workspace_id,kind) VALUES($1,$3,'group'),($2,$3,'group')",[room,other,workspace])
  async function participant(role) {
    const id=randomUUID(),session=token()
    await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,$2,'unused','')",[id,id+'@example.test'])
    await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(session),id])
    await pool.query("INSERT INTO vacp_members VALUES($1,$2,$3)",[workspace,id,role])
    await pool.query('INSERT INTO vacp_chat_people(room_id,user_id) VALUES($1,$3),($2,$3)',[room,other,id])
    return {id,req:{headers:{cookie:'vacp_session='+session}}}
  }
  const owner=await participant('owner'),peer=await participant('member')
  await pool.query("INSERT INTO vacp_mock_nodes(id,workspace_id,name,credential) VALUES($1,$2,'retry',$3)",[agentId,workspace,token()])
  await pool.query('INSERT INTO vacp_chat_agents(room_id,node_id) VALUES($1,$2)',[room,agentId])
  const send=data=>api.send(owner.req,workspace,room,data)
  const first=await send({agentId,content:'original'})
  const data={retryMessageId:first.id}
  await assert.rejects(send(data),{status:409})
  await pool.query("UPDATE vacp_mock_tasks SET status='succeeded' WHERE id=$1",[first.taskId])
  await assert.rejects(send(data),{status:409})
  await pool.query("UPDATE vacp_mock_tasks SET runtime_error='error' WHERE id=$1",[first.taskId])
  await assert.rejects(api.send(peer.req,workspace,room,data),{status:404})
  const viewer=await participant('viewer')
  await assert.rejects(api.send(viewer.req,workspace,room,data),{status:403})
  await assert.rejects(api.send(owner.req,workspace,other,data),{status:404})
  await assert.rejects(send({...data,content:'changed'}),{status:400})
  const messages=()=>api.messages(owner.req,workspace,room)
  assert.equal((await messages())[0].canRetry,true)
  const [retry,duplicate]=await Promise.all([send(data),send(data)])
  assert.deepEqual(retry,duplicate)
  assert.notEqual(retry.taskId,first.taskId)
  const rows=await messages()
  assert.equal(rows.length,2)
  assert.equal(rows[0].canRetry,false)
  assert.equal(rows[1].body,'original')
  assert.equal(rows[1].targetAgentId,agentId)
  await pool.query("UPDATE vacp_mock_tasks SET dispatch_until=now()-interval '1 minute' WHERE id=$1",[retry.taskId])
  assert.equal((await messages())[1].canRetry,true)
  await send({retryMessageId:retry.id})
  assert.equal((await messages()).length,3)
})
