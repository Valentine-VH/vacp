import test from 'node:test'
import assert from 'node:assert/strict'
import { insightMarkdown, shareDraft } from '../src/insight-markdown.ts'

const note={
  kind:'skill',id:'private-id',name:'ship-release',description:'打包并校验',content:'## 步骤\n运行打包命令',
  reason:'private-reason',sources:[{title:'private-title',session:'private-session'}],matchId:'workspace-id',
}
const old={id:'workspace-id',name:'release',description:'原描述',content:'原稿',revision:'old-revision'}

test('skill exports have exactly two single-line YAML fields and no private evidence',()=>{
  const markdown=insightMarkdown(note)
  assert.equal(markdown,'---\nname: "ship-release"\ndescription: "打包并校验"\n---\n\n## 步骤\n运行打包命令\n')
  const hostile=insightMarkdown({...note,name:'a "name": #',description:'Z\r\n---\ncode: !tag \u0085\u2028\u2029\'"\\'})
  const lines=hostile.split('\n')
  assert.equal(lines[1],"name: 'a \"name\": #'")
  assert.equal(lines[3],'---')
  assert.doesNotMatch(lines[2],/[\r\n\u0085\u2028\u2029]/)
  assert.equal(JSON.parse(lines[2].slice('description: '.length)), 'Z --- code: !tag  \'"\\')
})

test('notes export as plain Markdown without source references',()=>{
  for(const kind of ['experience','summary']) {
    assert.equal(insightMarkdown({...note,kind}), '# ship-release\n\n打包并校验\n\n## 步骤\n运行打包命令\n')
  }
})

test('a new workspace draft never gets private metadata or a replacement target',()=>{
  assert.deepEqual(shareDraft(note,'new',old),{name:note.name,description:note.description,content:note.content})
})

test('merges and replacements pin the reviewed revision and preserve the target name',()=>{
  const replace={id:old.id,revision:old.revision}
  assert.deepEqual(shareDraft(note,'append',old),{name:old.name,description:old.description,
    content:'原稿\n\n'+note.content,replace})
  assert.deepEqual(shareDraft(note,'replace',old),{name:old.name,description:note.description,
    content:note.content,replace})
  for(const mode of ['append','replace']){
    assert.throws(()=>shareDraft(note,mode))
    assert.throws(()=>shareDraft(note,mode,{...old,revision:''}))
  }
})
