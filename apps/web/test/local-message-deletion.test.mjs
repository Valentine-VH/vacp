import assert from 'node:assert/strict'
import test from 'node:test'
import {deletionPrefix, visibleMessages} from '../src/components/chat/local-message-deletion.ts'

test('a local DM deletion survives reload and is isolated by account, room, workspace, server and device',()=>{
  const messages=[{id:'1'},{id:'2'}]
  const saved=new Map()
  const storage={getItem:key=>saved.get(key)??null}
  const prefix=deletionPrefix('https://a','u','w','r')
  saved.set(prefix+'1','1')
  assert.deepEqual(visibleMessages(storage,deletionPrefix('https://a','u','w','r'),messages),[messages[1]])
  for(const args of [['https://b','u','w','r'],['https://a','v','w','r'],['https://a','u','x','r'],['https://a','u','w','s']]) {
    assert.deepEqual(visibleMessages(storage,deletionPrefix(...args),messages),messages)
  }
  assert.deepEqual(visibleMessages({getItem:()=>null},prefix,messages),messages)
})
