import assert from 'node:assert/strict'
import test from 'node:test'
import {openChatDrafts,forgetChatDrafts,persistChatDraft} from '../src/mobile/chat-drafts.ts'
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
