import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compactMessageTime} from '../src/components/chat/message-time.ts'

test('mobile message headers keep zero-padded local time at midnight',()=>{
  const today=new Date(2026,9,5,18,20)
  assert.equal(compactMessageTime(new Date(2026,9,5,0,3,12),today),'00:03')
})

test('mobile message headers preserve the date across midnight and the year across New Year',()=>{
  const today=new Date(2026,0,2,0,5)
  assert.equal(compactMessageTime(new Date(2026,0,1,23,55),today),'1/1 23:55')
  assert.equal(compactMessageTime(new Date(2025,0,2,14,45),today),'2025/1/2 14:45')
})
