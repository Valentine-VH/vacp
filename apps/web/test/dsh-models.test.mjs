import assert from 'node:assert/strict'
import test from 'node:test'
import {describeModel,modelGroups} from '../src/dsh-models.ts'

const gateway='vacp-bc6711a5-b214-4d44-a351-f8b91676fe1c'
const groups=[
  {id:'native',name:'DSH',models:[{id:'chat',name:'Chat'}]},
  {id:gateway,name:'开发 · 工作空间',models:[
    {id:'chat',name:'通用',supportsImage:true,reasoning:{efforts:[{id:'high',name:'高'}]}},
    {id:'quick',name:'快速'},
  ]},
  {id:'empty',name:'不可用',models:[]},
]
const fallback={provider:'native',model:'chat'}
const selection={provider:gateway,model:'chat',reasoningEffort:'high'}
const catalogue={groups,fallback,current:null}

test('model search matches provider labels and model identifiers without merging identical aliases',()=>{
  assert.deepEqual(modelGroups(groups,'  '),groups.slice(0,2))
  assert.deepEqual(modelGroups(groups,'ChAt').map(group=>group.id),['native',gateway])
  assert.deepEqual(modelGroups(groups,'  开发   CHAT  '),[{...groups[1],models:groups[1].models.slice(0,1)}])
  assert.deepEqual(modelGroups(groups,'native 快速'),[])
  assert.equal(modelGroups(groups,'快速')[0].models[0].id,'quick')
  assert.equal(groups[1].models.length,2)
})

test('the exact provider controls image and effort metadata, including when the selection is cleared',()=>{
  const selected=describeModel(catalogue,selection)
  assert.equal(selected.label,'开发 · 工作空间 · 通用 · 高')
  assert.equal(selected.model.supportsImage,true)
  assert.equal(selected.missing,false)
  const reset=describeModel(catalogue,null)
  assert.equal(reset.label,'DSH · Chat')
  assert.equal(reset.model.supportsImage,undefined)
})

test('a removed gateway model stays visible instead of silently switching to a native namesake',()=>{
  const empty={...catalogue,current:selection,groups:groups.slice(0,1),modelIssue:'gateway-empty'}
  const stale=describeModel(empty,selection)
  assert.equal(stale.missing,true)
  assert.equal(stale.name,'chat')
  assert.equal(stale.current,selection)
  assert.equal(describeModel(undefined,selection).missing,false)
  for (const modelIssue of ['catalogue-unavailable','gateway-unavailable']) {
    assert.equal(describeModel({...empty,modelIssue},selection).missing,false)
  }
  const custom={provider:'vacp-local',model:'unlisted'}
  assert.equal(describeModel({...empty,current:custom},custom).missing,false)
})

test('an unfamiliar selection from another device requests a fresh directory before warning about removal',()=>{
  const before={...catalogue,current:fallback,groups:groups.slice(0,1),modelIssue:'gateway-empty'}
  const incoming=describeModel(before,selection)
  assert.equal(incoming.stale,true)
  assert.equal(incoming.warning,'')
  const updated=describeModel({...catalogue,current:selection})
  assert.equal(updated.stale,false)
  assert.equal(updated.label,'开发 · 工作空间 · 通用 · 高')
  assert.equal(describeModel({...before,current:selection},selection).stale,false)
  assert.equal(describeModel({...catalogue,current:selection},null).current,fallback)
})

test('when the current reasoning level disappears the picker can reset it to default',()=>{
  const selected={...selection,reasoningEffort:'medium'}
  assert.equal(describeModel({...catalogue,current:selection},selected).stale,true)
  const saved={...catalogue,current:selected}
  assert.equal(describeModel(saved,selected).unsupportedEffort,true)
  const plain={...selected,model:'quick'}
  assert.equal(describeModel({...catalogue,current:plain},plain).unsupportedEffort,true)
  const reset={provider:plain.provider,model:plain.model}
  assert.equal(describeModel({...catalogue,current:plain},reset).warning,'')
})
