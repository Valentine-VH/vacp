import assert from 'node:assert/strict'
import test from 'node:test'
import { chatAgentOptions } from '../src/chat-agents.ts'
import { pendingChatRows } from '../src/pending-chats.ts'

const device=(id,extra={})=>({id,name:'工作电脑',instanceId:id,own:true,online:true,
  groups:[{id:'project',name:'项目'}],supportsGroups:true,...extra})
const pending=(deviceId,extra={})=>({deviceId,id:'same',title:'检查发布',group:'project',scope:'default',updatedAt:1,...extra})

test('pending links preserve the exact device, scope and session outside the three recent devices',()=>{
  const agents=chatAgentOptions(['one','two','three','four'].map(id=>device(id)))
  const rows=pendingChatRows([pending('four'),pending('one'),pending('four'),pending('four',{id:'second',scope:'space'})],agents)
  assert.deepEqual(rows.map(row=>[row.option.value,row.session.scope,row.session.group,row.session.id]),[
    ['four','default','project','same'],['one','default','project','same'],['four','space','project','second'],
  ])
  assert.notEqual(rows[0].device,rows[1].device)
  assert.equal(rows[0].group,'项目')
  assert.deepEqual(pendingChatRows([],agents),[])
})

test('a stale response cannot redirect to another login, a missing group, or an unavailable device',()=>{
  const agents=chatAgentOptions([device('login~abc',{instanceId:'abc'}),device('offline',{online:false}),
    device('vah',{plugin:'va-harness'}),device('disabled',{chatAllowed:false}),
    device('other',{own:false}),device('legacy',{capabilities:{questions:false}})])
  assert.deepEqual(pendingChatRows([pending('another~abc'),pending('login~abc',{group:'removed'}),
    pending('login~abc',{scope:undefined}),pending('offline'),pending('vah'),pending('disabled'),
    pending('other'),pending('legacy')],agents),[])
})

test('workspace requests support older replies without a scope and reject other workspaces and read-only routes',()=>{
  const agents=chatAgentOptions([device('shared',{own:false}),device('read',{own:false,
    groups:[{id:'project',name:'项目',memberAccess:'read'},{id:'another',name:'其他',memberAccess:'operate'}]})])
  const rows=pendingChatRows([pending('read',{scope:'space'}),pending('shared',{scope:'other'}),
    pending('shared',{scope:undefined,title:''})],agents,'space')
  assert.equal(rows.length,1)
  assert.deepEqual(rows[0].session,{scope:'space',id:'same',group:'project'})
  assert.equal(rows[0].title,'未命名会话')
})
