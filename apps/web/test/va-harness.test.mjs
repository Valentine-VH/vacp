import test from 'node:test'
import assert from 'node:assert/strict'
import { clientNames, grantRequest, readRequest } from '../src/client-authorization.ts'
import { vahInstallSteps, vahLinks } from '../src/vah-install.ts'
import { names, filterDevices, groupDevices, loginDevices, deviceStatus } from '../src/agent-devices.ts'

test('VAH desktop download stays in the current workspace and requires its paired plugin',()=>{
  const plugin={version:'0.0.1',build:1,sha256:'a'.repeat(64),bytes:10,filename:'vacp-plugin-va-harness-0.0.1.tgz'}
  const release={version:'0.0.1',build:2,sha256:'b'.repeat(64),bytes:512,filename:'vah-desktop-0.0.1-b2-win32-x64.zip',pluginSha256:plugin.sha256}
  const both=vahLinks('my space',{release,plugin})
  assert.equal(both.desktop,'/api/v1/workspaces/my%20space/agent-plugins/apps/va-harness/'+release.filename)
  assert.equal(both.addOn,'/api/v1/workspaces/my%20space/agent-plugins/va-harness/versions/0.0.1/download')
  assert.equal(vahLinks('my space',{release:null,plugin}).addOn,both.addOn)
  assert.deepEqual(vahLinks('my space',{release,plugin:null}),{desktop:undefined,addOn:undefined})
  for(const bad of [{filename:'../unknown.zip'},{build:0},{build:3},{bytes:0},{sha256:'xxx'},{pluginSha256:'b'.repeat(64)}]) {
    assert.equal(vahLinks('my space',{release:{...release,...bad},plugin}).desktop,undefined)
  }
})

test('VAH install guide explains the bundled origin and entering another source',()=>{
  const digest='a'.repeat(64)
  const guide=vahInstallSteps('https://vacp.example.test:8181',digest).join('\n')
  assert.ok(guide.includes(digest))
  assert.match(guide,/提示粘贴目标实例的证书指纹/)
  assert.match(guide,/vah plugin install/)
  assert.match(guide,/下载默认源 https:\/\/vacp\.example\.test:8181/)
  assert.match(guide,/输入其他 VACP 服务根地址/)
  assert.match(guide,/--fingerprint/)
  assert.match(guide,/\/logout/)
})

test('Vector Agent Harness authorization binds the challenge without a browser console grant', () => {
  const challenge='a'.repeat(64)
  const parsed=readRequest('va-harness:'+challenge)
  assert.deepEqual(parsed,{client:'va-harness',challenge})
  assert.equal(clientNames[parsed.client],'Vector Agent Harness 模型插件')
  assert.equal(grantRequest(parsed,'owner').console,false)
  assert.equal(grantRequest(readRequest('dsh:'+challenge),'owner').console,true)
  assert.equal(readRequest('va-harness:'+challenge.slice(1)),undefined)
  assert.equal(readRequest('unknown:'+challenge),undefined)
})

test('Vector Agent Harness appears by name and is a model client without chat presence', () => {
  const records=loginDevices([{id:'account',userId:'owner',email:'member@example.test',
    plugin:'va-harness',device:'Desktop',status:'active',createdAt:'2026-01-01',lastSeen:'2026-01-01'}])
  const groups=groupDevices(records)
  assert.equal(names[records[0].plugin],'Vector Agent Harness (VAH)')
  assert.equal(deviceStatus(records[0]),'已登录')
  assert.equal(filterDevices(groups,'vah',false).length,1)
  assert.equal(filterDevices(groups,'',true).length,0)
})
