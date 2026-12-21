import test from 'node:test'
import assert from 'node:assert/strict'
import {projectSession} from '../dist/team-project-session.js'

test('project fixed sessions are stable and scoped, task binding remains isolated',()=>{
  const args=['project','workspace','room','member']
  const session=projectSession(...args,false)
  assert.equal(session.binding,'task')
  assert.match(session.projectSessionKey,/^p-[0-9a-f]{64}$/)
  assert.deepEqual(projectSession(...args,false),session)
  for (const i of args.keys()) {
    const changed=[...args]
    changed[i]+='2'
    assert.notEqual(projectSession(...changed,false).projectSessionKey,session.projectSessionKey)
  }
  assert.deepEqual(projectSession(...args,true),{projectId:'project',binding:'task'})
  assert.deepEqual(projectSession(null,...args.slice(1),false),{})
})
