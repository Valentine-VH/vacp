import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

const wire=value=>JSON.parse(JSON.stringify(value))

test('private conversation notes and explicit workspace skill sharing', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async t=>{
  const schema='insights_'+randomUUID().replaceAll('-','')
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const db=new pg.Client({connectionString:url.href})
  await db.connect()
  await db.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await db.query('DROP SCHEMA '+schema+' CASCADE')
    await db.end()
  })
  const {IdentityController}=await import('../dist/identity.js')
  const {ConversationInsightsController}=await import('../dist/conversation-insights.js')
  const auth=new IdentityController(), api=new ConversationInsightsController()
  await migrateIdentity()
  await migrateIdentity()
  async function login(email) {
    const credentials={email,password:randomUUID()}
    await auth.register(credentials)
    let cookie
    await auth.login(credentials,{header:(_,v)=>{cookie=v.split(';')[0]}})
    return {email,headers:{cookie}}
  }
  const owner=await login('owner@example.test'), member=await login('member@example.test')
  const {id:space}=await auth.create(owner,{name:'First'})
  const {id:other}=await auth.create(owner,{name:'Second'})
  await auth.assign(owner,space,{email:member.email,role:'member'})
  const ref={session:'session-1',scope:space,device:'device-1',group:'A',plugin:'dsh',title:'私有会话',from:2,to:10}
  const draft={kind:'skill',name:'release',description:'发布流程',content:'校验并发布',reason:'两次操作相同',sources:[ref]}

  await t.test('personal notes are distinct from every workspace, including duplicate checks',async()=>{
    const input={...draft,kind:'experience',sources:[{...ref,scope:'default',plugin:'va-harness'}]}
    const saved=await api.save(owner,undefined,input)
    await assert.rejects(api.save(owner,undefined,input),{status:409})
    assert.deepEqual((await api.notes(owner)).map(n=>n.id),[saved.id])
    assert.deepEqual(await api.notes(owner,space),[])
    await assert.rejects(api.note(owner,space,saved.id),{status:404})
    await assert.rejects(api.note(member,undefined,saved.id),{status:404})
    await assert.rejects(api.save(owner,undefined,draft),{status:400})
    assert.equal((await api.settings(owner)).canShare,false)
    await api.remove(owner,undefined,saved.id)
    await assert.rejects(api.note(owner,undefined,saved.id),{status:404})
  })

  await t.test('only the author can read or edit a workspace note and stale changes fail',async()=>{
    const first=wire(await api.save(member,space,draft))
    assert.deepEqual(wire(await api.note(member,space,first.id)),first)
    assert.deepEqual(first.sources,[ref])
    assert.deepEqual((await api.notes(member,space)).map(n=>[n.id,n.sourceTitle]),[[first.id,ref.title]])
    await assert.rejects(api.save(member,space,{...draft,name:'renamed'}),{status:409})
    assert.deepEqual(await api.notes(owner,space),[])
    await assert.rejects(api.note(owner,space,first.id),{status:404})
    await assert.rejects(api.remove(owner,space,first.id),{status:404})
    await assert.rejects(api.save(owner,space,{...first,content:'forged edit'}),{status:409})
    await assert.rejects(api.notes(member,other),{status:404})
    await assert.rejects(api.save(owner,other,draft),{status:400})
    const own=await api.save(owner,space,draft)
    await assert.rejects(api.note(owner,other,own.id),{status:404})
    await assert.rejects(api.remove(owner,other,own.id),{status:404})
    const next=wire(await api.save(member,space,{...first,content:'更新后的操作'}))
    assert.notEqual(next.updatedAt,first.updatedAt)
    await assert.rejects(api.save(member,space,{...first,content:'stale edit'}),{status:409})
    assert.equal((await api.note(member,space,first.id)).content,next.content)
    assert.equal((await pool.query('SELECT id FROM vacp_skills')).rowCount,0)
  })

  await t.test('sharing is permission checked, uses optimistic revisions and only writes a draft',async()=>{
    assert.equal((await api.settings(member,space)).canShare,false)
    await assert.rejects(api.share(member,space,draft),{status:403})
    await auth.assign(owner,space,{email:member.email,role:'maintainer'})
    assert.equal((await api.settings(member,space)).canShare,true)
    const {id}=await api.share(member,space,draft)
    await assert.rejects(api.share(member,space,draft),{status:409})
    const original=await api.original(owner,space,id)
    assert.equal(original.content,draft.content)
    assert.ok(!JSON.stringify(original).includes(ref.title))
    const replace={id,revision:original.revision}
    const edit={...draft,replace,content:'先执行回归测试'}
    await assert.rejects(api.original(owner,other,id),{status:404})
    await assert.rejects(api.share(owner,other,edit),{status:409})
    await assert.rejects(api.share(member,space,{...edit,name:'different'}),{status:409})
    assert.deepEqual(await api.share(member,space,edit),{id})
    await assert.rejects(api.share(owner,space,{...edit,content:'stale'}),{status:409})
    assert.equal((await api.original(owner,space,id)).content,edit.content)
    const linked=await api.save(member,space,{...edit,matchId:id})
    assert.equal(linked.matchId,id)
    const {rows:[counts]}=await pool.query(`
      SELECT (SELECT count(*)::int FROM vacp_skill_releases) AS releases,
        (SELECT count(*)::int FROM vacp_skill_scan_jobs) AS scans,
        (SELECT count(*)::int FROM vacp_skill_installs) AS installs
    `)
    assert.deepEqual(counts,{releases:0,scans:0,installs:0})
    await auth.remove(owner,space,{email:member.email})
    await assert.rejects(api.note(member,space,linked.id),{status:404})
    await assert.rejects(api.share(member,space,edit),{status:404})
  })

  await t.test('an imported skill cannot be matched or replaced, even with a valid prior revision',async()=>{
    const {id}=await api.share(owner,space,{...draft,name:'imported'})
    const {revision}=await api.original(owner,space,id)
    await pool.query('UPDATE vacp_skills SET origin=$2 WHERE id=$1',[id,{kind:'skillhub',label:'fixture',version:'1.0.0'}])
    await assert.rejects(api.original(owner,space,id),{status:404})
    await assert.rejects(api.save(owner,space,{...draft,matchId:id}),{status:400})
    await assert.rejects(api.share(owner,space,{...draft,name:'imported',replace:{id,revision},content:'new'}),{status:409})
    assert.equal((await pool.query('SELECT content FROM vacp_skills WHERE id=$1',[id])).rows[0].content,draft.content)
  })
})
