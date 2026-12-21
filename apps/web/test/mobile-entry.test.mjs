import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mobilePage, mobilePages, routeKey } from '@vacp/mobile-workbench/routes'
import { consoleDirectory } from '../../server/src/console-directory.ts'
import { addressStore, fixedMobileEntry, reloadableWorkbench, restoreHttpChoice, rememberHttpChoice, secureWorkbenchUrl, webEntry, workbenchUrl } from '../src/mobile/entry.ts'

const address = url => new URL(url, 'https://vacp.example.test')
const entry = (url, narrow = false, secure = true) =>
  webEntry(address(url), narrow, secure, consoleDirectory)

test('the fixed URL and the original phone entry use the same directory as the APK', () => {
  assert.deepEqual(mobilePages.map(page => page.id), ['chat', 'agent-teams', 'agent', 'more'])
  assert.equal(mobilePage(''), 'chat')
  assert.equal(mobilePage('#projects?ignored=1'), 'agent-teams')
  for (const {id} of mobilePages) {
    assert.equal(entry('/#' + id, true), 'workbench')
    assert.equal(entry('/#' + id), 'console')
    assert.equal(workbenchUrl(id), '/m/#' + id)
    for (const path of ['/m', '/m/', '/m/index.html', '/?view=mobile']) {
      for (const narrow of [false, true]) assert.equal(entry(path + '#' + id, narrow), 'workbench')
    }
  }
  assert.equal(entry('/m'), 'workbench')
  assert.equal(entry('/m/#chat?source=bookmark'), 'workbench')
  assert.equal(entry('/', true), 'workbench')
  assert.equal(entry('/'), 'console')
  assert.equal(entry('/models'), 'console')
})

test('only the fixed paths and the mobile view opt wide screens into the workbench', () => {
  for (const path of ['/m', '/m/?source=a', '/m/index.html?view=desktop', '/?x=1&view=mobile&y=2']) {
    assert.equal(fixedMobileEntry(address(path)), true)
    assert.equal(entry(path + '#chat?view=desktop'), 'workbench')
  }
  for (const path of ['/models', '/m/other', '/m/index.html/', '/?preview=mobile', '/#chat?view=mobile']) {
    assert.equal(fixedMobileEntry(address(path)), false)
    assert.equal(entry(path), 'console')
  }
})

test('unknown and outdated bookmarks stay in the mobile workbench', () => {
  for (const hash of ['#unknown', '#system-old', '#setup-old', '#authorize-old', '#bad%ZZ?setup=x', '#?view=desktop']) {
    assert.equal(entry('/m/?ref=link' + hash), 'workbench')
    assert.equal(entry('/?view=mobile' + hash), 'workbench')
    assert.equal(entry('/' + hash, true), 'workbench')
    assert.equal(entry('/' + hash), 'console')
  }
})

test('More, account setup, embedded console and browser authorization remain reachable', () => {
  for (const {key} of consoleDirectory) {
    if (mobilePage(key)) continue
    assert.equal(routeKey('#' + key + '?from=more'), key)
    assert.equal(entry('/m/#' + key), 'console')
    assert.equal(entry('/#' + key + '?from=more', true), 'console')
  }
  assert.equal(entry('/#setup=bootstrap', true), 'console')
  assert.equal(entry('/m/#setup=bootstrap&ref=invite'), 'console')
  assert.equal(entry('/?view=dsh-console#chat', true), 'console')
  assert.equal(entry('/?view=desktop#chat', true), 'console')
  assert.equal(entry('/m/?view=desktop#chat', true), 'workbench')
  assert.equal(entry('/?view=desktop#authorize', true), 'authorization')
  assert.equal(entry('/m/#authorize?request=example'), 'authorization')
  assert.equal(entry('/#authorize?request=example', true, false), 'authorization')
})

test('history traversal can switch views with an unchanged hash and unsubscribe cleanly', () => {
  const browser = new EventTarget()
  const { subscribe, getSnapshot } = addressStore(browser)
  const entries = []
  const unsubscribe = subscribe(() => entries.push(entry(getSnapshot())))
  function visit(url, event) {
    browser.location = address(url)
    browser.dispatchEvent(new Event(event))
  }
  visit('/m/#chat', 'popstate')
  visit('/?view=desktop#chat', 'popstate')
  visit('/?view=mobile#chat', 'popstate')
  visit('/?view=mobile#workspace', 'hashchange')
  visit('/?view=mobile#chat', 'popstate')
  unsubscribe()
  visit('/#chat', 'popstate')
  visit('/#authorize', 'hashchange')
  assert.deepEqual(entries, ['workbench', 'console', 'workbench', 'console', 'workbench'])
})

test('untrusted mobile links cannot fall through to a password form', () => {
  for (const href of ['/m', '/m/#agent', '/m/#workspace', '/m/#unknown', '/m/#setup=secret', '/?view=mobile#chat']) {
    assert.equal(entry(href, false, false), 'access')
  }
  assert.equal(entry('/#setup=secret', true, false), 'access')
  assert.equal(entry('/#unknown?view=desktop', true, false), 'access')
  assert.equal(entry('/#chat', true, false), 'access')
  assert.equal(entry('/#workspace', true, false), 'access')
  assert.equal(entry('/?view=desktop#chat', true, false), 'access')
  assert.equal(entry('/?view=dsh-console#chat', true, false), 'access')
  assert.equal(entry('/m/?view=dsh-console#chat', false, false), 'access')
})

test('HTTP consent opens the requested mobile tab without changing client authorization', () => {
  for (const path of ['/m','/m/#chat','/m/#team','/m/#agent']) {
    assert.equal(webEntry(address(path),false,false,consoleDirectory,true),'workbench')
    assert.equal(entry(path,false,false),'access')
  }
  assert.equal(webEntry(address('/m/#authorize'),false,false,consoleDirectory,true),'authorization')
})

test('HTTP reload consent is opt-in and scoped to a plain workbench URL, this origin and a reload',t=>{
  const url=new URL('http://vacp.test:5777/m/#chat')
  const nav={type:'reload'}
  const store=new Map()
  const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage')
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    setItem:(name,value)=>store.set(name,value),getItem:name=>store.get(name),removeItem:name=>store.delete(name),
  }})
  t.after(()=>{if(original)Object.defineProperty(globalThis,'sessionStorage',original);else delete globalThis.sessionStorage})
  t.mock.method(performance,'getEntriesByType',()=>[nav])
  assert.equal(restoreHttpChoice(url),false)
  rememberHttpChoice(url,true)
  assert.equal(restoreHttpChoice(url),true)
  assert.equal(restoreHttpChoice(new URL('/?view=mobile#chat',url)),true)
  assert.equal(restoreHttpChoice(new URL('http://vacp.test:5778/m/#chat')),false)
  for(const path of ['https://vacp.test/m/','/m/#authorize','/m/#setup=code','/m/?request=code#chat','/m/#chat?secret',
    '/?view=dsh-console#chat','/other?view=mobile#chat','/m/#unknown','http://user@vacp.test:5777/m/']) {
    assert.equal(reloadableWorkbench(new URL(path,url)),false,path)
  }
  nav.type='navigate'
  assert.equal(restoreHttpChoice(url),false)
  nav.type='reload'
  rememberHttpChoice(url,false)
  assert.equal(restoreHttpChoice(url),false)
  Object.defineProperty(globalThis,'sessionStorage',{get(){throw Error('Storage denied')}})
  rememberHttpChoice(url,true)
  assert.equal(restoreHttpChoice(url),false)
})

test('only the configured HTTPS origin and a tab ID can cross the access page', () => {
  const origin = 'https://mobile.example.test:5443'
  assert.equal(secureWorkbenchUrl(origin, '#projects?ignored=1'), origin + '/m/#agent-teams')
  assert.equal(secureWorkbenchUrl(origin + '/', '#setup=secret'), origin + '/m/#chat')
  assert.equal(workbenchUrl('#authorize?request=test'), '/m/#chat')
  for (const setting of [undefined, '', '//evil.test', 'http://example.test', 'javascript:alert(1)',
    'https://name:pass@example.test', origin + '/else', origin + '?next=x', origin + '#secret']) {
    assert.equal(secureWorkbenchUrl(setting, 'chat'), undefined)
  }
})
