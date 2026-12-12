import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentTeamsController } from '../dist/agent-teams.js'
test('Team text preview clips UTF-8 at a valid boundary and keeps markup inert', async t=>{
  const controller=new AgentTeamsController()
  const body=Buffer.from('<script>'+ 'a'.repeat(65526)+'中文')
  t.mock.method(controller,'roomFile',async()=>({name:'note.md',bytes:body.length,content:body}))
  const preview=await controller.preview({},'space','room','file')
  assert.equal(preview.type,'text/plain')
  assert.equal(preview.truncated,true)
  assert.equal(preview.text,'<script>'+'a'.repeat(65526))
})
test('Team text preview rejects binary bytes and large image previews keep their size limit', async t=>{
  const controller=new AgentTeamsController()
  let file={name:'binary.txt',content:Buffer.from([0,255]),bytes:2}
  t.mock.method(controller,'roomFile',async()=>file)
  await assert.rejects(controller.preview({},'space','room','file'),{status:400})
  file={name:'photo.png',content:Buffer.alloc(8),bytes:300000}
  await assert.rejects(controller.preview({},'space','room','file'),{status:413})
})
