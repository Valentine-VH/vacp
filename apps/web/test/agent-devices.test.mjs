import assert from 'node:assert/strict'
import test from 'node:test'
import {deviceStatus,filterDevices,groupDevices,loginDevices,loginKey} from '../src/agent-devices.ts'

const instance='88e1d8e9-1111-4000-8000-111111111111'
function login(id,fields={},profile={}) {
  const createdAt='2026-12-01T09:00:00Z'
  return {id,userId:'me',email:'me@example.test',plugin:'dsh',device:'DSH Desktop',status:'active',createdAt,
    instances:[{id:instance,hostName:'Laptop-Work',serviceAlias:'SD-MINI',lastSeen:createdAt,...profile}],...fields}
}

test('one profile groups login history without losing the login used for chat and management',()=>{
  const rows=loginDevices([
    login('new',{currentLogin:true},{currentInstance:true,online:true,canManage:false}),
    login('old',{}, {lastSeen:'2026-12-18T09:00:00Z',canManage:true}),
    login('revoked',{status:'revoked'},{online:true}),
  ])
  const groups=groupDevices(rows)
  assert.equal(groups.length,1)
  const [group]=groups
  assert.equal(group.local,true)
  assert.equal(group.primary.id,'new')
  assert.deepEqual(group.records.map(loginKey),['new/'+instance,'old/'+instance,'revoked/'+instance])
  assert.deepEqual(group.records.map(deviceStatus),['在线','离线','已撤销'])
  assert.equal(group.primary.canManage,false)
  assert.equal(group.records[1].canManage,true)
  assert.equal(rows.length,3)
})

test('matching names, prefixes, different users, clients and fallback login IDs never imply a shared profile',()=>{
  const rows=loginDevices([login('same'),login('other',{}, {id:instance.slice(0,-1)+'2'}),
    login('user',{userId:'them'}),login('client',{plugin:'opencode'}),login(instance,{instances:[]})])
  assert.equal(groupDevices(rows).length,5)
})

test('local profile comes first, then connected devices and recent activity, with no online inference from tags',()=>{
  const groups=groupDevices(loginDevices([
    login('server',{}, {id:'server',online:true,tags:[{name:'服务器'}]}),
    login('offline',{}, {id:'offline',lastSeen:'2026-12-16T08:00:00Z',tags:[{name:'服务器'}]}),
    login('mine',{currentLogin:true},{currentInstance:true}),
    login('old',{}, {serviceAlias:'Past name'}),
    login('inventory',{}, {inventoryOnly:true,online:true,id:'inventory'}),
  ]))
  assert.deepEqual(groups.map(g=>g.primary.id),['mine','server','offline','inventory'])
  assert.deepEqual(filterDevices(groups,'服务器',true).map(g=>g.primary.id),['server'])
  assert.equal(filterDevices(groups,' 88E1d8e9 ',false).length,1)
  assert.equal(filterDevices(groups,'past NAME',false)[0].primary.id,'mine')
  assert.equal(filterDevices(groups,'Laptop-work',false).length,4)
  assert.equal(filterDevices(groups,'',true).length,1)
  assert.equal(deviceStatus(groups.at(-1).primary),'未接入此空间')
})

test('after reconnect the group keeps the same key and uses the active connection, not a stale selected login',()=>{
  const a=login('old',{currentLogin:true},{currentInstance:true})
  const b=login('new',{}, {online:true})
  const [first]=groupDevices(loginDevices([a]))
  const [after]=groupDevices(loginDevices([a,b]))
  assert.equal(after.key,first.key)
  assert.equal(after.local,true)
  assert.equal(after.primary.id,'new')
  assert.equal(after.records.find(r=>loginKey(r)===loginKey(first.primary)).id,'old')
})
