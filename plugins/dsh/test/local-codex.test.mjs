import test from 'node:test'
import assert from 'node:assert/strict'
import {detectCodex} from '../local-codex.js'

test('Codex probe never sends a prompt or returns identity details',async()=>{
  const find=async()=>'/example/codex'
  const calls=[]
  const probe=async login=>detectCodex(find,async(file,args)=>{
    const name=args.join(' ')
    calls.push(name)
    if(name==='login status' && login instanceof Error) throw login
    return {stdout:name==='--version'?'codex-cli 0.179.0-alpha.5.1':name==='exec --help'?'--sandbox read-only':'',stderr:name==='login status'?login:''}
  })
  assert.deepEqual(await probe('Logged in using ChatGPT sensitive@example.org'),{
    status:'ready',auth:'signed-in',readOnly:true,version:'0.179.0-alpha.5.1'})
  assert.deepEqual(calls,['--version','login status','exec --help'])
  assert.equal((await probe(Object.assign(Error(),{code:1,stderr:'Not logged in'}))).auth,'signed-out')
  assert.equal((await probe(Error('timeout'))).auth,'unknown')
  assert.deepEqual(await detectCodex(async()=>null),{status:'missing'})
  assert.deepEqual(await detectCodex(find,async()=>{throw Error('denied')}),{status:'unknown'})
})
