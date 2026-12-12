import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import pg from 'pg'

const hash=text=>createHash('sha256').update(text).digest('hex')
const token=()=>randomBytes(32).toString('base64url')

test('Room history, sync and stream permissions on PostgreSQL',{skip:!process.env.VACP_TEST_DATABASE_URL},async t=>{
  const schema='room_history_'+randomUUID().replaceAll('-','')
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
  const {checkRoomAccess}=await import('../dist/team-stream-access.js')
  const {rewriteMobileUrl}=await import('../dist/mobile-access.js')
  const api=new AgentTeamsController()
  const workspace=randomUUID(),user=randomUUID(),room=randomUUID(),other=randomUUID()
  const browser=token(),mobile='vacp_ma_'+token()
  const request={headers:{cookie:'vacp_session='+browser}}
  await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'test@example.test','unused','')",[user])
  await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(browser),user])
  await pool.query(`INSERT INTO vacp_mobile_sessions(id,user_id,device,access_hash,refresh_hash,access_until,expires_at)
    VALUES($1,$2,'Mobile',$3,$4,now()+interval '1 hour',now()+interval '1 day')`,[randomUUID(),user,hash(mobile),token()])
  await pool.query("INSERT INTO vacp_workspaces VALUES($1,'Room test')",[workspace])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')",[workspace,user])
  await pool.query("INSERT INTO vacp_chat_rooms(id,workspace_id,kind) VALUES($1,$3,'group'),($2,$3,'group')",[room,other,workspace])
  await pool.query("INSERT INTO vacp_chat_people VALUES($1,$2)",[room,user])
  const insert=(start,end)=>pool.query(`INSERT INTO vacp_chat_messages(id,room_id,sender_id,body,sequence,created_at)
    SELECT gen_random_uuid(),$1,$2,'msg-'||i,CASE WHEN i>48 THEN i END,now() FROM generate_series($3::int,$4::int) i`,
    [room,user,start,end])
  await insert(1,147)
  const outside=randomUUID()
  await pool.query("INSERT INTO vacp_chat_messages(id,room_id,sender_id,body) VALUES($1,$2,$3,'private')",[outside,other,user])
  const sync=body=>api.syncMessages(request,workspace,room,body)
  const ids=(await pool.query('SELECT id FROM vacp_chat_messages WHERE room_id=$1 ORDER BY sequence NULLS FIRST,created_at,id',[room])).rows.map(row=>row.id)
  const newest=await sync({})
  await t.test('older and newer pages stay contiguous across tied timestamps and concurrent appends',async()=>{
    assert.equal((await api.messages(request,workspace,room)).length,100)
    assert.equal((await api.list(request,workspace))[0].messageSync,true)
    assert.deepEqual(newest.ids,ids.slice(-40))
    await insert(148,235)
    const all=[...newest.ids]
    let page=newest
    while(page.more) {
      page=await sync({before:all[0]})
      assert.ok(page.ids.length)
      all.unshift(...page.ids)
    }
    assert.deepEqual(all,ids)
    const added=[]
    do {
      page=await sync({after:added.at(-1)??all.at(-1)})
      added.push(...page.ids)
    } while(page.more)
    assert.equal(new Set(added).size,88)
    assert.equal(added.length,88)
    assert.equal(page.items.at(-1).body,'msg-235')
  })
  await t.test('cached pages and pending multi-agent updates return only changed rows',async()=>{
    const known=newest.items.map(({id,tag})=>({id,tag}))
    const head=await sync({})
    const next={after:head.ids.at(-1),watch:[ids.at(-1),ids.at(-2),outside],known}
    assert.deepEqual((await sync(next)).items,[])
    const node=randomUUID(),task=randomUUID()
    await pool.query("INSERT INTO vacp_mock_nodes(id,workspace_id,name,credential) VALUES($1,$2,'mock',$3)",[node,workspace,token()])
    await pool.query(`INSERT INTO vacp_mock_tasks(id,node_id,input,status,lease_until,live_text)
      VALUES($1,$2,'test','running',now()+interval '1 minute','draft')`,[task,node])
    await pool.query('UPDATE vacp_chat_messages SET task_id=$1 WHERE id=$2',[task,ids.at(-1)])
    const delta=await sync(next)
    assert.deepEqual(delta.items.map(item=>item.id),[ids.at(-1)])
    assert.equal(delta.items[0].agentDraft,'draft')
    next.known=delta.items.map(({id,tag})=>({id,tag})).concat(known.slice(0,-1))
    assert.deepEqual((await sync(next)).items,[])
    await pool.query(`INSERT INTO vacp_mock_tasks(id,node_id,input,status,parent_task_id,result)
      VALUES($1,$2,'test','succeeded',$3,'child result')`,[randomUUID(),node,task])
    const changed=await sync(next)
    assert.equal(changed.items.length,1)
    assert.equal(changed.items[0].childTasks[0].result,'child result')
    const cached=await sync({known:head.items.map(({id,tag})=>({id,tag}))})
    assert.deepEqual(cached.ids,head.ids)
    assert.deepEqual(cached.items,[])
    await assert.rejects(sync({before:outside}),{status:409})
    await assert.rejects(sync({after:'bad'}),{status:400})
    await assert.rejects(sync({after:ids[0],before:ids[1]}),{status:400})
    await assert.rejects(sync({watch:Array(61).fill(ids[0])}),{status:400})
  })
  await t.test('one check for multiple tabs and mobile, expiry and membership loss close only affected streams',async t=>{
    process.env.VACP_MOBILE_HTTPS_ORIGIN='https://mobile.example.test'
    const headers={host:'mobile.example.test','x-forwarded-proto':'https',authorization:'Bearer '+mobile}
    const raw={socket:{remoteAddress:'127.0.0.1'},method:'GET',headers,url:'/api/v1/mobile/app/workspaces/'+workspace+'/agent-teams/rooms/'+room+'/updates'}
    raw.url=rewriteMobileUrl(raw)
    async function connect(req) {
      const stream=Object.assign(new EventEmitter(),{
        writableEnded:false, frames:[],writeHead(){},
        write(value){this.frames.push(value);return true},
        end(){this.writableEnded=true;this.emit('close')},
      })
      await api.updates(req,workspace,room,{hijack(){},raw:stream})
      t.after(()=>stream.end())
      return stream
    }
    const streams=await Promise.all([connect(request),connect(request),connect({raw,headers})])
    const query=t.mock.method(pool,'query')
    await checkRoomAccess()
    assert.equal(query.mock.callCount(),1)
    assert.equal(JSON.parse(query.mock.calls[0].arguments[1][0]).length,2)
    assert.ok(streams.every(s=>s.frames.at(-1).startsWith(': heartbeat')))
    await pool.query("UPDATE vacp_mobile_sessions SET access_until=now()-interval '1 second'")
    await checkRoomAccess()
    assert.deepEqual(streams.map(s=>s.writableEnded),[false,false,true])
    await pool.query('DELETE FROM vacp_chat_people WHERE room_id=$1',[room])
    await checkRoomAccess()
    assert.ok(streams.every(s=>s.writableEnded))
    await assert.rejects(sync({after:ids[0]}),{status:404})
  })
})
