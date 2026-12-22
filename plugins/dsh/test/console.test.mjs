import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {consoleDirectory} from '../../../apps/server/src/console-directory.ts'

const client=readFileSync(new URL('../client.js',import.meta.url),'utf8')

test('Chat keeps member operation behind confirmation and resumes with existing permissions',async()=>{
  const requests=[],state=[],effects=[]
  let index=0
  const group={id:'main',title:'工作区',shared:true,enabled:true,canCreate:true,memberAccess:'read'}
  const start=client.indexOf('function ConversationSharing(')
  const render=runInNewContext('('+client.slice(start,client.indexOf('\n    }',start)+6)+')',{
    Button:'button',Fragment:'fragment',AbortController,
    h:(type,props,...children)=>({type,props,children:children.flat()}),
    useState(value){
      const i=index++
      if(!(i in state))state[i]=value
      return [state[i],next=>{state[i]=next}]
    },
    useRef:()=>({current:null}),useEffect:fn=>effects.push(fn),
    request:async(method,_,signal,url)=>{
      if(method!=='GET')requests.push([method,url.split('&').slice(1).join('&')])
      return {groups:[group],teamSettings:{enabled:true}}
    },
  })
  function view(){
    index=0
    const nodes=[]
    function visit(node){
      if(!node?.children)return
      nodes.push(node)
      node.children.forEach(visit)
    }
    visit(render({workspaces:[{id:'workspace',name:'测试',role:'owner'}]}))
    return nodes
  }
  const button=text=>view().find(n=>n.type==='button' && n.children.includes(text)).props
  view()
  effects[0]()
  await nextTurn()
  assert.equal(view().filter(n=>n.props?.className==='vacp-grant-options').length,2)
  assert.equal(view().filter(n=>n.props?.['aria-label']==='启用 Chat · 工作区').length,1)
  button('可操作').onClick()
  assert.ok(view().some(n=>n.children.includes('允许工作空间成员操作？')))
  button('取消').onClick()
  assert.deepEqual(requests,[])
  button('可操作').onClick()
  button('确认开启').onClick()
  await nextTurn()
  assert.deepEqual(requests,[['POST','group=main&memberAccess=operate']])
  group.enabled=false
  group.memberAccess='operate'
  assert.equal(button('可操作').disabled,true)
  for(const label of ['允许成员切换会话权限','允许 VACP 创建新对话'])
    assert.equal(view().find(n=>n.props?.['aria-label']===label+' · 工作区').props.disabled,true)
  view().find(n=>n.props?.['aria-label']==='启用 Chat · 工作区').props.onChange({target:{checked:true}})
  assert.equal(requests.length,1)
  button('确认开启').onClick()
  await nextTurn()
  assert.deepEqual(requests[1],['POST','group=main&enabled=1'])
})

// Model DSH's module loader and slot disposal without starting Electron or a VACP server.
function desktop({enabled=false,protocolVersion=1,unavailable=false,react={},webview,fetch,layout={},
  updates,storage=new Map(),timers={setTimeout,clearTimeout}}={}) {
  const slots=new Map(),renders=new Map(),cleanups=[]
  let plugin,opens=0
  runInNewContext(client,{
    window:{__ModuleLoader__:{load(entry){plugin=entry.factory(id=>id==='react'?react:{})}}},
    document:{head:{appendChild(){}},createElement(tag){return tag==='webview'?webview():{dataset:{},remove(){}}}},
    localStorage:{
      getItem(key){
        if(unavailable)throw Error('storage unavailable')
        return key==='vacp.console.enabled'?(enabled?'1':null):storage.get(key)??null
      },
      setItem(key,value){if(unavailable)throw Error('storage unavailable');storage.set(key,value)},
    },
    sessionStorage:{getItem:()=>null,setItem(){}},crypto,
    dshDesktop:{protocolVersion,updates,browser:{
      async acquire(partition){return {lease:'lease-'+(++opens),partition}},async release(){},
    }},
    AbortController,AbortSignal,URL,...timers,
    fetch:fetch??(async()=>Response.json({account:{email:'user@example.test',address:'https://example.test'}})),
  })
  const ctx={
    layout,
    effect(start){cleanups.push(start())},
    inject(names,start){if(names.length===1 && names[0]==='layout')start(ctx)},
    slots:{
      inject(_,start){return start()},
      register(options,render){
        const key=options.name+'/'+(options.id??options.key)
        assert.ok(!slots.has(key),'duplicate registration: '+key)
        slots.set(key,options)
        renders.set(key,render)
        return ()=>{slots.delete(key);renders.delete(key)}
      },
    },
  }
  plugin.apply(ctx)
  return {slots,renders,opened:()=>opens,unload(){for(const stop of cleanups.reverse())stop()}}
}

test('VACP-Console stays opt-in and does not affect the account menu on older clients',()=>{
  for(const options of [{},{enabled:true,protocolVersion:0},{enabled:true,unavailable:true}]){
    const app=desktop(options)
    assert.equal(app.slots.get('sidebar.panellist/vacp-account').label,'VACP')
    assert.equal(app.slots.has('sidebar.panellist/vacp-console'),false)
    assert.equal(app.slots.has('main/vacp-console'),false)
    app.unload()
  }
})

test('enabled console restores a matching menu and panel, without opening a guest until selected',()=>{
  const app=desktop({enabled:true})
  const menu=app.slots.get('sidebar.panellist/vacp-console')
  assert.equal(menu.label,'VACP-Console')
  assert.equal(app.slots.get('main/vacp-console').key,menu.id)
  assert.equal(app.opened(),0)
  app.unload()
  assert.equal(app.slots.has('sidebar.panellist/vacp-console'),false)
  assert.equal(app.slots.has('main/vacp-console'),false)
})

function mountPage(t,slot,options) {
  const state=[],effects=[]
  let hook=0
  const react={
    createElement:(type,props,...children)=>({type,props,children:children.flat()}),
    useSyncExternalStore:(_,snapshot)=>snapshot(),
    useState(initial){
      const i=hook++
      if(!(i in state))state[i]=initial
      return [state[i],value=>{state[i]=value}]
    },
    useEffect(start){effects.push(start)},
  }
  const app=desktop({react,...options})
  t.after(app.unload)
  const page=app.renders.get(slot)()
  function render(){
    hook=0
    return page.type(page.props)
  }
  render()
  for(const start of effects)t.after(start())
  return render
}

test('account and console can return to the conversation while loading and after owner denial',async t=>{
  for(const slot of ['main/vacp-account','main/vacp-console','settings.section/vacp-account']){
    const selections=[],methods=[]
    const render=mountPage(t,slot,{enabled:true,layout:{selectPanel:id=>selections.push(id)},
      fetch:async(_,options)=>{
        methods.push(options.method)
        return Response.json({message:'需要所有者权限'},{status:403})
      }})
    function findButton(node) {
      if (!node?.children) return
      if (node.children.includes('返回会话')) return node
      if (typeof node.type==='function') return findButton(node.type(node.props))
      for (const child of node.children) {
        const found=findButton(child)
        if (found) return found
      }
    }
    const loading=render()
    await nextTurn()
    const denied=render()
    assert.match(JSON.stringify(denied),/需要所有者权限/)
    for(const view of [loading,denied]){
      const back=findButton(view)
      if(slot.startsWith('settings.')) assert.equal(back,undefined)
      else {
        assert.equal(back.props.type,'button')
        back.props.onClick()
      }
    }
    assert.deepEqual(selections,slot.startsWith('settings.')?[]:[null,null])
    assert.ok(methods.length && methods.every(method=>method==='GET'))
  }
})

test('missing local account routes give a restart hint after retries, and retry can recover',async t=>{
  let ready=false,attempts=0
  const render=mountPage(t,'main/vacp-account',{fetch:async url=>{
    if(url.endsWith('/services'))return Response.json({services:[]})
    attempts++
    return ready?Response.json({account:null,workspaces:[]}):new Response('not found',{status:404})
  }})
  await t.waitFor(()=>assert.match(JSON.stringify(render()),/本机 DSH 未加载 VACP 账号服务/))
  assert.equal(attempts,3)
  const card=render().children[0].children.at(-1)
  const retry=card.children.find(node=>node?.children?.includes('重试'))
  ready=true
  retry.props.onClick()
  await nextTurn()
  assert.equal(attempts,4)
  assert.match(JSON.stringify(render()),/授权码登录/)
})

function desktopUpdater() {
  let listener
  const updates={
    current:{phase:'available',version:'0.3.0-rc.4'},opened:0,
    status:async()=>updates.current,
    subscribe(fn){listener=fn;return ()=>{listener=undefined}},
    emit(status){updates.current=status;listener?.(status)},
    async open(){updates.opened++},
  }
  return updates
}

test('host update is opt-in, follows native progress and never confirms a restart',async t=>{
  const updates=desktopUpdater(),storage=new Map()
  const fetch=async (url,options)=>{
    assert.equal(options.method,'GET')
    if(url.endsWith('/desktop-update'))return Response.json({state:'idle'})
    if(url.endsWith('/services'))return Response.json({services:[]})
    return Response.json({needsModelCatalog:true,account:{email:'test@example.test'},workspaces:[]})
  }
  const render=mountPage(t,'main/vacp-account',{fetch,updates,storage})
  await nextTurn()
  const notice=()=>render().children[0].children.find(child=>child?.type?.name==='DesktopUpdateNotice').type()
  const toggle=()=>notice().children[0].children.find(child=>child?.type==='label').children[0]
  assert.equal(toggle().props.checked,false)
  assert.equal(updates.opened,0)
  toggle().props.onChange({target:{checked:true}})
  await nextTurn()
  assert.equal(updates.opened,1)
  updates.emit({phase:'downloading',percent:42.7})
  assert.match(JSON.stringify(notice()),/42%/)
  assert.equal(notice().children[1].props.disabled,true)
  updates.emit({phase:'ready',version:'0.3.0-rc.4'})
  await nextTurn()
  assert.equal(updates.opened,1)
  assert.match(JSON.stringify(notice()),/安装并重启/)
  await notice().children[1].props.onClick()
  assert.equal(updates.opened,2)
  updates.emit({phase:'available',version:'0.3.0-rc.4'})
  await nextTurn()
  assert.equal(updates.opened,2)
  toggle().props.onChange({target:{checked:false}})
  updates.emit({phase:'available',version:'0.3.1'})
  await nextTurn()
  assert.equal(updates.opened,2)
})

test('a manual update wins over a pending idle check without opening the same release twice',async t=>{
  const updates=desktopUpdater(),storage=new Map()
  const pending=Promise.withResolvers()
  let signal
  const render=mountPage(t,'main/vacp-account',{updates,storage,fetch:async (url,options)=>{
    if(url.endsWith('/desktop-update')){
      signal=options.signal
      return pending.promise
    }
    if(url.endsWith('/services'))return Response.json({services:[]})
    return Response.json({needsModelCatalog:true,account:{email:'test@example.test'},workspaces:[]})
  }})
  await nextTurn()
  const notice=render().children[0].children.find(child=>child?.type?.name==='DesktopUpdateNotice').type()
  notice.children[0].children.find(child=>child?.type==='label').children[0].props.onChange({target:{checked:true}})
  assert.equal(signal.aborted,false)
  await notice.children[1].props.onClick()
  assert.equal(signal.aborted,true)
  pending.resolve(Response.json({state:'idle'}))
  await nextTurn()
  assert.equal(updates.opened,1)
  assert.equal(storage.get('vacp.dsh.lastDownload'),'0.3.0-rc.4')
})

test('automatic downloads skip cached releases before the catalog API and unknown candidates',async()=>{
  const updates=desktopUpdater(),storage=new Map([['vacp.dsh.downloadWhenIdle','1']])
  updates.current={phase:'available',version:'0.3.0-rc.1'}
  const app=desktop({updates,storage,fetch:async()=>Response.json({state:'idle'})})
  await nextTurn()
  for(const version of ['0.2.3','0.3.0-rc.3',undefined,'unknown']){
    updates.emit({phase:'available',version})
    await nextTurn()
    assert.equal(updates.opened,0)
  }
  for(const [i,version] of ['0.3.0-rc.10','0.3.0','0.3.1','0.4.0','1.0.0'].entries()){
    updates.emit({phase:'available',version})
    await nextTurn()
    assert.equal(updates.opened,i+1)
  }
  app.unload()
})

test('desktop download waits for idle, survives leaving the panel and runs once per version',async()=>{
  const updates=desktopUpdater(),storage=new Map([['vacp.dsh.downloadWhenIdle','1']])
  let retry,checks=0
  const options={updates,storage,fetch:async(url,req)=>{
    assert.equal(url,'/api/vacp-plugin/desktop-update')
    assert.equal(req.headers['X-VACP-Account-Action'],'1')
    return Response.json({state:++checks===1?'busy':'idle'})
  },timers:{setTimeout(fn,ms){assert.equal(ms,30000);retry=fn;return 1},clearTimeout(){retry=undefined}}}
  const app=desktop(options)
  await nextTurn()
  assert.equal(updates.opened,0)
  assert.equal(typeof retry,'function')
  await retry()
  await nextTurn()
  assert.equal(updates.opened,1)
  app.unload()
  const reloaded=desktop(options)
  await nextTurn()
  assert.equal(updates.opened,1)
  assert.equal(checks,2)
  reloaded.unload()
})

test('no automatic desktop action on a stale check, sign-out, storage failure or disposed UI',async()=>{
  for(const reason of ['ready','inactive','unavailable','unloaded','error']){
    const updates=desktopUpdater(),storage=new Map([['vacp.dsh.downloadWhenIdle','1']])
    const pending=Promise.withResolvers()
    const app=desktop({updates,storage,unavailable:reason==='unavailable',fetch:()=>pending.promise})
    await nextTurn()
    if(reason==='ready')updates.current={phase:'ready',version:'0.3.0-rc.4'}
    if(reason==='unloaded')app.unload()
    pending.resolve(reason==='error'?Response.json({message:'denied'},{status:403}):
      Response.json({state:reason==='inactive'?'inactive':'idle'}))
    await nextTurn()
    assert.equal(updates.opened,0,reason)
    if(reason!=='unloaded')app.unload()
  }
})

test('account menu groups resources and device actions, keeping offline recovery visible',async t=>{
  for (const remote of [true,false]) {
    let ready=remote
    const view=mountPage(t,'main/vacp-account',{fetch:async url=>Response.json(url.endsWith('/services')?{services:[]}:{
      account:{address:'https://example.test',email:'user@example.test'},
      connection:{reachable:remote,checkedAt:Date.now()},remoteConversations:ready,missingRemoteServices:ready?[]:["fileUploads"],workspaces:[],
    })})
    const render=()=>view().children[0].children.filter(Boolean)
    const toggleOf=elements=>elements.find(child=>child.type==='header').children.at(-1)
    await nextTurn()
    const elements=render()
    const toggle=toggleOf(elements)
    assert.equal(toggle.props['aria-expanded'],!remote)
    toggle.props.onClick()
    assert.equal(toggleOf(render()).props['aria-expanded'],remote)
    const menu=elements.at(-1).children[0]
    const [resources,devices]=menu.type(menu.props).children
    assert.equal(resources.props['aria-label'],'空间与资源')
    assert.equal(devices.props['aria-label'],'设备与接入')
    const buttons=group=>group.children[1].children
    assert.deepEqual(buttons(resources).map(btn=>btn.props.key),['models','skills','mcps','plugins'])
    assert.deepEqual(buttons(devices).map(btn=>btn.props.key),
      ['conversations','settings','update'])
    buttons(devices).find(btn=>btn.props.key==='conversations').props.onClick()
    const panel=render().at(-1).children[1].children[0]
    if (!remote) {
      assert.equal(panel.children.at(-1).children[0],'重新检测')
      assert.match(JSON.stringify(panel.children),/fileUploads/)
      ready=true
      panel.children.at(-1).props.onClick()
      await nextTurn()
      assert.equal(render().at(-1).children[1].children[0].type.name,'ConversationSharing')
    } else assert.equal(panel.type.name,'ConversationSharing')
    buttons(devices).find(btn=>btn.props.key==='settings').props.onClick()
    assert.equal(render().at(-1).children[0].props.section,'settings')
  }
})

for (const sso of [false,true]) test('reopening a guest restores the last console page and skips temporary authorization links, sso='+sso,async t=>{
  const state=[]
  let hook=0,effect,view,loaded
  const react={
    createElement:(type,props,...children)=>({type,props,children}),
    useSyncExternalStore:(_,snapshot)=>snapshot(),
    useRef:()=>({current:{append(node){node.dispatchEvent(new Event('dom-ready'))}}}),
    useState(initial){
      const i=hook++
      if(!(i in state))state[i]=initial
      return [state[i],value=>{state[i]=value}]
    },
    useEffect(start){effect=start},
  }
  function emit(type,url){
    view.dispatchEvent(Object.assign(new Event(type),{url,isMainFrame:true,httpResponseCode:200}))
  }
  const launches=[]
  const app=desktop({enabled:true,react,fetch:async(url,options)=>{
    if(url.endsWith('/console')){
      const data=JSON.parse(options.body)
      launches.push(data)
      return Response.json({origin:'http://127.0.0.1:12345',launch:'a'.repeat(43)})
    }
    return Response.json({account:{email:'user@example.test',address:'https://example.test',consoleReady:sso||undefined}})
  },webview(){
    view=Object.assign(new EventTarget(),{
      setAttribute(){},remove(){},
      async loadURL(url,options){
        if (sso) assert.equal(options.extraHeaders,'X-VACP-Launch: '+'a'.repeat(43)+'\r\n')
        loaded=url;emit('did-navigate',url)
      },
    })
    return view
  }})
  t.after(app.unload)
  const panel=app.renders.get('main/vacp-console')()
  panel.type(panel.props)
  t.after(effect())
  await nextTurn()
  hook=0
  const guest=panel.type(panel.props).children.at(-1)
  const base=sso?'http://127.0.0.1:12345/?view=dsh-console&sso=1':'https://example.test/?view=dsh-console'
  let expected=base
  for(const {key} of [...consoleDirectory,{key:'more'}, {key:'agent'}]){
    loaded=undefined
    guest.type(guest.props)
    const close=effect()
    try {
      await nextTurn()
      assert.equal(loaded,expected)
      expected=base+'#'+key
      emit('did-navigate-in-page',expected)
      for(const hash of ['#authorize','#authorize?request=dsh:example','#setup=example','#unknown']){
        emit('did-navigate-in-page',base+hash)
      }
    } finally { close() }
  }
  if (sso) {
    assert.deepEqual(launches[0],{address:'https://example.test',email:'user@example.test'})
    assert.deepEqual(launches[1],{close:'http://127.0.0.1:12345'})
  } else assert.equal(launches.length,0)
})
test('skill, planner and MCP switches work independently without DSH group bindings',async()=>{
  const state=[],effects=[],saves=[],skillSaves=[]
  let skillSettings={}
  let hook=0
  const context={
    Button:'button',Fragment:'fragment',AbortController,authLabels:{},
    h:(type,props,...children)=>({type,props,children:children.flat()}),
    useState(value){
      const i=hook++
      if(!(i in state))state[i]=value
      return [state[i],next=>{state[i]=typeof next==='function'?next(state[i]):next}]
    },
    useEffect(fn,deps){
      const i=hook++
      if(JSON.stringify(state[i])!==JSON.stringify(deps)){state[i]=deps;effects.push(fn)}
    },
    request:async(method,body,signal,url)=>{
      if(url.includes('/skill-settings')){
        if(method==='PUT'){
          skillSaves.push(body)
          skillSettings={...skillSettings,[body.kind]:{...skillSettings[body.kind],[body.id==='p'?'official':body.workspace]:body.enabled?[body.id]:[]}}
        }
        return skillSettings
      }
      if(url.includes('/resources?'))return {official:[{name:'codex-plan',id:'p',source:'official'}],skills:[{id:'s',installed:true,name:'Skill'}],mcps:[{id:'m',name:'MCP'}]}
      if(method==='PUT')saves.push(body)
      return {groups:[{id:'g',title:'Work'}],binding:saves.at(-1)??null}
    }
  }
  const render=runInNewContext(client.slice(client.indexOf('function useResourceDefaults('),client.indexOf('function PluginUpdate('))+';WorkspaceResources',context)
  function view(kind='skills',workspaces=[{id:'w',name:'Space'}]){
    hook=0
    const root=render({kind,workspaces})
    while(effects.length)effects.shift()()
    const nodes=[]
    function walk(node){
      if(!node)return
      nodes.push(node)
      if(typeof node.type==='function')walk(node.type({...node.props,children:node.children[0]}))
      else node.children?.forEach(walk)
    }
    walk(root)
    return nodes
  }
  assert.ok(!view('skills',[]).includes('codex-plan'))
  view()
  await nextTurn()
  assert.ok(view().includes('codex-plan'))
  assert.equal(view().filter(n=>n.type==='select').length,1)
  assert.ok(!view().includes('DSH 工作区'))
  const toggle=(kind,name)=>view(kind).find(n=>n.props?.role==='switch'&&n.props['aria-label']===name).props
  await toggle('skills','Skill').onChange()
  assert.equal(toggle('skills','Skill').checked,true)
  await toggle('skills','codex-plan').onChange()
  assert.equal(toggle('skills','codex-plan').checked,true)
  assert.equal(view('mcps').filter(n=>n.type==='select').length,1)
  await toggle('mcps','MCP').onChange()
  assert.equal(toggle('mcps','MCP').checked,true)
  await toggle('skills','Skill').onChange()
  assert.equal(toggle('skills','Skill').checked,false)
  assert.equal(toggle('mcps','MCP').checked,true)
  assert.equal(saves.length,0)
  assert.deepEqual(skillSaves.map(s=>s.kind),['skills','skills','mcps','skills'])
})
