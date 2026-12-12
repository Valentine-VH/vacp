import assert from 'node:assert/strict'
import test from 'node:test'
import {httpStatus,isAccessDenied} from '../src/mobile/access-denied.ts'

test('use explicit status before bridge codes, never infer from the message',()=>{
  assert.equal(httpStatus({code:'HTTP_404'}),404)
  assert.equal(httpStatus({status:500,code:'HTTP_404'}),500)
  assert.equal(httpStatus({code:'HTTP_403_TOO_LONG'}),undefined)
  assert.equal(httpStatus(Error('HTTP_403')),undefined)
})

test('browser and Android access failures invalidate the affected source',()=>{
  for(const status of [401,403,404]) {
    assert.equal(isAccessDenied(Object.assign(Error('拒绝访问'),{status})),true)
    assert.equal(isAccessDenied({code:'HTTP_'+status}),true)
  }
})

test('timeouts, conflicts, connection failures and service errors permit retries',()=>{
  for(const error of [null,undefined,Error('HTTP_403'),{code:'CONNECTION_FAILED'},{code:'HTTP_502'},
    {status:500,code:'HTTP_403'},...[0,400,408,409,429,500,503].map(status=>({status}))]) {
    assert.equal(isAccessDenied(error),false)
  }
})
