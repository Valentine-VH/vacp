import assert from 'node:assert/strict'
import test from 'node:test'
import { mountQuestionBridge, questionFrame } from '../remote-conversations.js'

function setup() {
  const hooks=new Map(), frames=[]
  const links=new Map([['workspace',{online:()=>true,shares:id=>id==='shared',questionChanged:(_,card)=>frames.push(card)}]])
  const questions=mountQuestionBridge({on:(event,fn)=>hooks.set(event,fn)},links)
  function ask(next,{session='shared',tool='ask_user_question',intent}={}) {
    const agent={session:{id:session}}
    const request={agent,questions:[{id:'a',question:'Which?',options:[{label:'One'}],intent},{id:'b',question:'Why?'}]}
    return hooks.get('tools/execute')({agent,name:tool},()=>hooks.get('user-questions/request')(request,()=>next(request)))
  }
  return {questions,frames,ask,hooks,links}
}

test('a Team approval never waits for a desktop answer or reaches a Chat subscriber',async()=>{
  const {hooks,frames}=setup()
  const decision=await hooks.get('approval/request')({toolName:'shell',agent:{session:{id:'session-vacp-team-qa'}}},
    ()=>assert.fail('unexpected native approval dialog'))
  assert.equal(decision,'rejected')
  assert.deepEqual(frames,[])
  const team={session:{id:'session-vacp-team-qa'}}
  const q={id:'grant',intent:{kind:'approval',approve:'Allow',reject:'Deny'},options:[{label:'Allow'},{label:'Deny'}]}
  const ask=hooks.get('user-questions/request')
  assert.deepEqual(await ask({agent:team,questions:[q]},()=>assert.fail()),{answers:[{id:'grant',selected:['Deny']}]})
  assert.throws(()=>ask({agent:team,questions:[{id:'plan',intent:{kind:'plan-review'}}]},()=>assert.fail()),/房间/)
})

test('remote can join an open native question and settle it once',async()=>{
  const {questions,frames,ask}=setup()
  let dismissed=false
  const pending=ask(({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>{dismissed=true;reject(signal.reason)})))
  await Promise.resolve()
  const {id}=frames[0], entry=questions.get('shared')
  const answers=[{id:'a',selected:['One']},{id:'b',selected:[],custom:'reason'}]
  assert.equal(entry.answer({id:'stale',answers}),false)
  assert.equal(entry.answer({id,answers:[]}),false)
  assert.equal(entry.answer({id,answers}),true)
  assert.equal(entry.answer({id,answers}),false)
  assert.deepEqual(await pending,{answers})
  assert.equal(dismissed,true)
  assert.equal(frames.at(-1),null)
  assert.equal(questions.get('shared'),undefined)
})

test('native answer closes the remote card and private sessions never broadcast',async()=>{
  const {ask,frames,questions}=setup()
  await ask(()=>({answers:[]}))
  assert.equal(frames.length,2)
  assert.equal(questions.get('shared'),undefined)
  assert.equal(await ask(()=>42,{session:'private'}),42)
  assert.equal(frames.length,2)
})

test('native approval and direct plan review queue in session order and require the device owner',async()=>{
  const {hooks,questions}=setup()
  const agent={session:{id:'shared'}}
  const approval=hooks.get('approval/request')({agent,toolName:'echo',reason:'test'},async()=>'unavailable')
  const plan=hooks.get('user-questions/request')({agent,questions:[{id:'p',question:'Approve?',detail:'Plan',
    intent:{kind:'plan-review',approve:'Yes'},options:[{label:'Yes'},{label:'No'}]}]},()=>new Promise(()=>{}))
  const head=questions.get('shared')
  assert.deepEqual(questionFrame(head.card,false),{type:'owner-action'})
  assert.deepEqual(questionFrame(head.card,undefined),{type:'owner-action'})
  assert.equal(questionFrame(head.card,true).pending.kind,'approval')
  const decide={id:head.card.id,answers:[{id:'decision',selected:['仅允许这一次']}]}
  assert.equal(head.answer(decide,false),false)
  assert.equal(head.answer(decide,true),true)
  assert.equal(await approval,'allowed-once')
  const next=questions.get('shared')
  assert.equal(next.card.kind,'plan-review')
  assert.equal(next.card.items[0].detail,'Plan')
  assert.equal(next.answer({id:next.card.id,answers:[{id:'p',selected:[],custom:'Yes'}]},true),false)
  const answers=[{id:'p',selected:['No']}]
  assert.equal(next.answer({id:next.card.id,answers},true),true)
  assert.deepEqual(await plan,{answers})
})

test('newly shared sessions can present an already pending question and abort rejects stale replies',async()=>{
  const {hooks,links,frames,questions}=setup()
  const controller=new AbortController()
  const pending=hooks.get('user-questions/request')({agent:{session:{id:'other'}},signal:controller.signal,
    questions:[{id:'q',question:'Choose'}]},()=>new Promise(()=>{}))
  assert.deepEqual(frames,[])
  links.get('workspace').shares=id=>id==='other'
  const head=questions.get('other')
  assert.equal(questionFrame(head.card,true).pending.items[0].question,'Choose')
  controller.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(head.answer({id:head.card.id,answers:[{id:'q',selected:[]}]},true),false)
  assert.equal(questions.get('other'),undefined)
})

test('a tagged permission card never accepts a persistent grant or an empty decision',async()=>{
  const {hooks,questions}=setup()
  const pending=hooks.get('user-questions/request')({agent:{session:{id:'shared'}},questions:[{
    id:'access',question:'Permit?',detail:'Scope',intent:{kind:'approval',approve:'Once',reject:'No',always:'Always'},
    options:['Once','No','Always'].map(label=>({label}))}]},()=>new Promise(()=>{}))
  const head=questions.get('shared')
  for (const selected of [[],['Always'],['Once','No']]) {
    assert.equal(head.answer({id:head.card.id,answers:[{id:'access',selected}]},true),false)
  }
  const answers=[{id:'access',selected:['No']}]
  assert.equal(head.answer({id:head.card.id,answers},true),true)
  assert.deepEqual(await pending,{answers})
})

test('unknown intents keep their native interaction and only publish a desktop handoff',async()=>{
  const {hooks,frames}=setup()
  const request=Object.freeze({agent:{session:{id:'shared'}},questions:[
    {id:'q',question:'private details',intent:{kind:'future-intent'}}]})
  assert.equal(await hooks.get('user-questions/request')(request,async()=>'native-result'),'native-result')
  assert.deepEqual(questionFrame(frames[0],true),{type:'desktop-action'})
  assert.equal(frames.at(-1),null)
})
