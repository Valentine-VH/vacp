import assert from 'node:assert/strict'
import test from 'node:test'
import {loginDevices} from '../src/agent-devices.ts'
import {chatAgents,chatAgentOptions,matchedWorkspaces,matchesChatAgent,prioritizeAgents,readPinnedAgents,recentAgentLabels,togglePinnedAgent} from '../src/dsh-chat-agents.ts'

const user={id:'me',email:'me@example.test'}
const instance='88e1d8e9-1111-4000-8000-111111111111'
const login=(id,fields={},profile={})=>({id,userId:user.id,email:user.email,plugin:'dsh',device:'DSH Desktop',
  status:'active',instances:[{id:instance,hostName:'Laptop-Work',serviceAlias:'SD-MINI',...profile}],...fields})
const device=(id,fields={})=>({id:id+'~'+instance,name:'DSH Desktop',instanceId:instance,own:true,email:user.email,
  groups:[{id:'bot',name:'Bot'}],supportsGroups:true,...fields})

test('Chat routes stay separate when different logins on one instance share workspaces',()=>{
  const one=device('login001'), two=device('login002',{groups:[{id:'dev',name:'Development'}]})
  const {devices,single}=chatAgents([one,two],loginDevices([
    login('login001'),login('login002',{currentLogin:true},{currentInstance:true}),login('inactive'),
  ]),user,false)
  assert.equal(single,undefined)
  const options=chatAgentOptions(devices)
  assert.deepEqual(options.map(o=>o.value),[two.id,one.id])
  assert.deepEqual(options.map(o=>o.agent.groups),[two.groups,one.groups])
  assert.equal(new Set(recentAgentLabels(options).values()).size,2)
  assert.equal(options[0].login,'login002')
  assert.equal(options[0].local,true)
  assert.equal(matchesChatAgent(options[0],'development'),true)
  assert.equal(matchesChatAgent(options[1],'development'),false)
  assert.equal(matchesChatAgent(options[0],'LAPTOP ＃８８ｅ１ dev'),true)
  assert.equal(matchesChatAgent(options[0],'Laptop Bot'),false)
  assert.deepEqual(matchedWorkspaces(options[0],'Laptop dev'),['Development'])
  assert.deepEqual(matchedWorkspaces(options[1],''),['Bot'])
})

test('fold unavailable duplicates, preserve a previously selected login and never drop cached groups',()=>{
  const connected=device('new')
  const {devices,single}=chatAgents([connected],loginDevices([login('new'),login('old')]),user,false)
  assert.equal(single,connected.id)
  const [shown]=chatAgentOptions(devices)
  assert.equal(shown.value,connected.id)
  assert.equal(shown.loginCount,2)
  assert.equal(chatAgentOptions(devices).length,1)
  const previous='old~'+instance
  assert.equal(chatAgentOptions(devices,previous)[1].value,previous)
  const cached=devices.map(item=>item.id===previous?{...item,groups:connected.groups}:item)
  assert.equal(chatAgentOptions(cached)[1].status,'Chat 离线')
  assert.equal(chatAgentOptions(cached)[1].ready,false)
})

test('Chat readiness follows discovery and authorized groups, not a login heartbeat',()=>{
  const other='abcdef01-1111-4000-8000-111111111111'
  const {devices}=chatAgents([device('work'),device('empty',{id:'empty',instanceId:'empty',groups:[]})],loginDevices([
    login('work',{}, {online:false}),login('live',{}, {id:other,online:true}),login('away',{instances:[]}),
  ]),user,false)
  const options=chatAgentOptions(devices)
  assert.deepEqual(options.map(o=>o.status),['可会话','未共享工作区','Chat 未授权','Chat 离线'])
  assert.deepEqual(options.filter(o=>o.ready).map(o=>o.value),['work~'+instance])
  assert.deepEqual(options.filter(o=>o.disabled).map(o=>o.value),['live~'+other])
  assert.equal(options.some(o=>o.local),false)
  assert.equal(chatAgents([device('empty',{groups:[]})],[],user,false).single,undefined)
})

test('only exact console profile gets the local badge, and search covers alias, owner, host, tag and full ID',()=>{
  const other='3d8e5a0a-1111-4000-8000-111111111111'
  const sessions=loginDevices([login('profile',{currentLogin:true,nickname:'Studio',instances:[
    {id:other,serviceAlias:'SD-MINI',hostName:'Laptop-Work'},
    {id:instance,serviceAlias:'SD-MINI',hostName:'Laptop-Work',currentInstance:true,tags:[{name:'测试机'}]},
  ]})])
  const {devices}=chatAgents([device('profile',{id:'profile~'+other,instanceId:other}),device('profile')],sessions,user,false)
  const options=chatAgentOptions(devices)
  assert.deepEqual(options.map(o=>o.local),[true,false])
  assert.deepEqual([...recentAgentLabels(options).values()],['SD-MINI · #88e1d8e9','SD-MINI · #3d8e5a0a'])
  for(const query of ['sd-mini','LAPTOP','studio','测试机','#88E1',instance,'profile','本机'])assert.ok(matchesChatAgent(options[0],query),query)
  assert.equal(matchesChatAgent(options[1],'本机'),false)
})

test('inventory never expands visible Chat routes or merges different users, fallback IDs or matching prefixes',()=>{
  const other={userId:'them',email:'other@example.test'}
  const mine=device('my')
  const shared=device('shared',{own:false,email:other.email})
  const sessions=loginDevices([login('my'),login('shared',other),login('hidden',other,{inventoryOnly:true}),
    login('revoked',{status:'revoked'}),login('other-client',{plugin:'opencode'})])
  const found=[mine,shared,device('no-groups',{own:false,email:other.email,groups:[]})]
  assert.deepEqual(chatAgents(found,sessions,user,false).devices.map(d=>d.id),[mine.id])
  const {devices}=chatAgents(found,sessions,user,true)
  assert.deepEqual(devices.map(d=>d.id),[mine.id,shared.id])
  const visible=chatAgentOptions(devices)
  assert.deepEqual(visible.map(item=>item.login),['my','shared'])
  assert.equal(new Set(recentAgentLabels(visible).values()).size,2)
  const samePrefix=instance.slice(0,-1)+'2'
  const offline=[...devices,{...devices[0],id:instance},{...devices[0],id:'second~'+samePrefix,instanceId:samePrefix}]
    .map(d=>({...d,groups:[],online:false}))
  assert.equal(chatAgentOptions(offline).length,4)
  const mineOptions=chatAgentOptions([offline[0],offline[3]])
  assert.notEqual(mineOptions[0].shortId,mineOptions[1].shortId)
  assert.ok(mineOptions.every(item=>item.shortId.length<=14))
  assert.ok(mineOptions.every(item=>matchesChatAgent(item,item.shortId)))
})

test('local and pinned choices are exact, search can surface a matching workspace',()=>{
  const entry=(id,extra)=>device(id,{id:id+'~'+id,instanceId:id,serviceAlias:id,...extra})
  const rows=chatAgentOptions([
    entry('away',{online:false}),entry('regular',{groups:[{id:'one',name:'Region A'},{id:'two',name:'Region B'}]}),
    entry('favorite'),entry('last'),entry('local',{currentInstance:true}),
  ])
  const pins=togglePinnedAgent(['away~away'],'favorite~favorite')
  const ranked=prioritizeAgents(rows,pins,'last~last')
  assert.deepEqual(ranked.map(option=>option.name),['local','favorite','last','regular','away'])
  assert.deepEqual(matchedWorkspaces(ranked[3],'regular B'),['Region B'])
  assert.deepEqual(togglePinnedAgent(pins,'favorite~favorite'),['away~away'])
  assert.deepEqual(readPinnedAgents('["a","a",7,{},"b",null,""]'),['a','b'])
  for(const input of [undefined,'invalid','{}','false','null'])assert.deepEqual(readPinnedAgents(input),[])
})

test('recent labels identify both dimensions when logins span multiple identically named instances',()=>{
  const devices=['88e1d8e9-1111-4000-8000-111111111111','88e1d8e9-1111-4000-8000-111111111112']
    .flatMap(instanceId=>['login-001','login-002'].map(id=>device(id,{
      id:id+'~'+instanceId,instanceId,serviceAlias:'SD-MINI',
    })))
  const options=chatAgentOptions(devices)
  assert.equal(options.length,4)
  assert.equal(new Set(recentAgentLabels(options).values()).size,4)
  assert.equal(new Set(options.map(row=>row.shortId)).size,4)
  for(const row of options){
    assert.ok(row.distinguish)
    assert.deepEqual(options.filter(other=>matchesChatAgent(other,row.label)).map(o=>o.value),[row.value])
  }
})
