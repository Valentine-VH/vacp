import assert from 'node:assert/strict'
import test from 'node:test'
import {openChatDrafts,forgetChatDrafts,persistChatDraft,saveDraft,settleTeamDraft} from '../src/mobile/chat-drafts.ts'
import {mergeAttachmentSelection} from '../src/components/chat/attachment-selection.ts'

test('reselecting one of two same-name attachments preserves order and the other placeholder',()=>{
  const first={uid:'first',name:'report.txt',size:12,type:'text/plain'}
  const second={...first,uid:'second',size:8}
  const added={...second,uid:'picked',originFileObj:{}}
  const separate={...added,uid:'extra',name:'notes.txt'}
  assert.deepEqual(mergeAttachmentSelection([first,second],[first,second,added,separate]),[first,added,separate])
  const same={...first,uid:'same'}
  const matching={...first,uid:'picked',originFileObj:{}}
  assert.deepEqual(mergeAttachmentSelection([first,same],[first,same,matching]),[matching,same])
})

test('draft recovery stores attachment metadata, isolates origins, and clears the account on logout',async()=>{
  const data=new Map()
  Object.defineProperty(globalThis,'localStorage',{value:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},configurable:true})
  const channel='workspaces/space/dsh-conversations/device/chat'
  const drafts=openChatDrafts('https://a','user')
  drafts.set(channel,{text:'new draft',files:[{uid:'1',name:'photo.png',originFileObj:'sensitive image bytes',src:'blob:private'}],
    receipts:[{id:'id',key:'digest',label:'hi',version:1,mode:'queue'}]})
  persistChatDraft(drafts,channel)
  const fresh=await import('../src/mobile/chat-drafts.ts?reloaded')
  const restored=fresh.openChatDrafts('https://a','user').get(channel)
  assert.equal(restored.text,'new draft')
  assert.equal(restored.receipts[0].id,'id')
  assert.deepEqual(JSON.parse(JSON.stringify(restored.files)),[{uid:'1',name:'photo.png'}])
  assert.equal(fresh.openChatDrafts('https://b','user').size,0)
  assert.equal(fresh.openChatDrafts('https://a','other').size,0)
  forgetChatDrafts('https://a','user')
  persistChatDraft(drafts,channel)
  assert.equal(data.size,0)
})

test('Team late receipts clear only their own attempt and unchanged draft version',()=>{
  for (const change of [{text:'B'},{files:[{uid:'b',name:'B.pdf'}]},{target:'agent-b'},{quote:{id:'b',sender:'B',body:'B'}}]) {
    const drafts=new Map()
    const key='room-a', attempt={id:'one',key:'payload A'}
    saveDraft(drafts,key,{text:'A',files:[{uid:'a',name:'A.png'}],target:'agent-a',attempt})
    const version=drafts.get(key).version
    saveDraft(drafts,key,change)
    const updated={...drafts.get(key),attempt:undefined}
    assert.equal(settleTeamDraft(drafts,key,'one',version),false)
    assert.deepEqual(drafts.get(key),updated)
    saveDraft(drafts,key,{attempt:{id:'two',key:'payload B'}})
    assert.equal(settleTeamDraft(drafts,key,'one',version),false)
    assert.equal(drafts.get(key).attempt.id,'two')
    saveDraft(drafts,'room-b',{text:'独立草稿'})
    assert.equal(settleTeamDraft(drafts,key,'two',drafts.get(key).version),true)
    assert.equal(drafts.has(key),false)
    assert.equal(drafts.get('room-b').text,'独立草稿')
  }
})

test('a draft edited while attachments were being encoded survives the old send',()=>{
  const drafts=new Map()
  saveDraft(drafts,'room',{text:'changed',attempt:{id:'old',key:'old payload'}})
  assert.equal(settleTeamDraft(drafts,'room','old',undefined),false)
  assert.equal(drafts.get('room').text,'changed')
  assert.equal(drafts.get('room').attempt,undefined)
})
