import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConversationStatus } from '../src/components/chat/ConversationStatus.ts'

const render = (status, part) => renderToStaticMarkup(createElement(ConversationStatus, { status, part }))

test('Chat and Team use the same accessible dot and separate visible activity label', () => {
  for (const [status, label] of Object.entries({ running: '执行中', question: '待处理', error: '异常' })) {
    const dot = render(status, 'dot')
    assert.ok(dot.includes('data-status="' + status + '"'))
    assert.ok(dot.includes('role="status"'))
    assert.ok(dot.includes('aria-label="' + label + '"'))
    assert.ok(dot.includes('title="' + label + '"'))
    const text = render(status, 'label')
    assert.ok(text.includes('aria-hidden="true"'))
    assert.ok(text.includes('>' + label + '</small>'))
  }
})

test('Chat retains its accessible completed and unknown dots without extra text', () => {
  for (const [status, label] of Object.entries({ completed: '完成', unknown: '状态未知' })) {
    assert.ok(render(status, 'dot').includes('aria-label="' + label + '"'))
    assert.equal(render(status, 'label'), '')
  }
})

test('idle Team rooms, old server responses and device availability are not activity', () => {
  for (const status of [null, undefined, 'offline', 'online']) {
    assert.equal(render(status, 'dot'), '')
    assert.equal(render(status, 'label'), '')
  }
})
