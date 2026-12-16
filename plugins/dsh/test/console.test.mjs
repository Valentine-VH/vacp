import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {consoleDirectory} from '../../../apps/server/src/console-directory.ts'

const client=readFileSync(new URL('../client.js',import.meta.url),'utf8')

// Model DSH's module loader and slot disposal without starting Electron or a VACP server.
function desktop({enabled=false,protocolVersion=1,unavailable=false,react={},webview,fetch}={}) {
  const slots=new Map(),renders=new Map(),cleanups=[]
  let plugin,opens=0
  runInNewContext(client,{
    window:{__ModuleLoader__:{load(entry){plugin=entry.factory(id=>id==='react'?react:{})}}},
    document:{head:{appendChild(){}},createElement(tag){return tag==='webview'?webview():{dataset:{},remove(){}}}},
    localStorage:{getItem(key){
      assert.equal(key,'vacp.console.enabled')
      if(unavailable)throw Error('storage unavailable')
      return enabled?'1':null
    }},
    sessionStorage:{getItem:()=>null,setItem(){}},crypto,
    dshDesktop:{protocolVersion,browser:{
      async acquire(partition){return {lease:'lease-'+(++opens),partition}},async release(){},
    }},
    AbortController,AbortSignal,URL,setTimeout,clearTimeout,
    fetch:fetch??(async()=>Response.json({account:{email:'user@example.test',address:'https://example.test'}})),
  })
  const ctx={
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
