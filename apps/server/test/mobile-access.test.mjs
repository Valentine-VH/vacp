import assert from 'node:assert/strict'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import test from 'node:test'
import { isMobileRequest, mobilePrefix, mobileRoute, rewriteMobileUrl } from '../dist/mobile-access.js'

const workspace = 'fc104269-659d-43c2-9fc5-6f4d1a51c69e'
const room = 'f26f308c-5825-4d98-99ac-fd109a485801'

test('conversation insights allow only private operations or workspace-scoped draft review',()=>{
  const path='workspaces/'+workspace+'/conversation-insights'
  for(const [method,route] of [['GET',path],['GET',path+'/notes'],['GET',path+'/notes/'+room],
    ['POST',path+'/analyze'],['POST',path+'/notes'],['DELETE',path+'/notes/'+room],
    ['GET',path+'/skills/'+room],['POST',path+'/share'],['POST','conversation-insights/analyze']])
    assert.equal(mobileRoute(method,mobilePrefix+'app/'+route),'/api/v1/'+route)
  for(const [method,route] of [['GET',path+'/analyze'],['POST','conversation-insights/share'],
    ['DELETE',path+'/skills/'+room],['POST',path+'/publish'],['GET',path+'/notes?user='+room]])
    assert.equal(mobileRoute(method,mobilePrefix+'app/'+route),undefined)
})

test('mobile Chat, Team and device requests use existing workspace handlers', () => {
  const routes = [
    ['POST', 'workspaces'],
    ['GET', 'workspaces/' + workspace + '/projects'],
    ['POST', 'workspaces/' + workspace + '/projects'],
    ['PATCH', 'workspaces/' + workspace + '/projects/' + room],
    ['DELETE', 'workspaces/' + workspace + '/agent-plugin-sessions/' + room],
    ['DELETE', 'workspaces/' + workspace + '/agent-plugin-sessions/' + room + '/instances/' + workspace],
    ['GET', 'dsh-conversations/devices/client/catalogue?group=ungrouped'],
    ['POST', 'dsh-conversations/devices/client/catalogue'],
    ['POST', 'workspaces/' + workspace + '/dsh-conversations/devices/client/catalogue'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/notifications/updates'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/devices'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/devices/client/catalogue?group=shared'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/team-hosts'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/pending'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/board'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/board/tasks/' + room],
    ['POST', 'workspaces/' + workspace + '/agent-teams/board/projects'],
    ['POST', 'workspaces/' + workspace + '/agent-teams/board/tasks'],
    ['PATCH', 'workspaces/' + workspace + '/agent-teams/board/projects/' + room],
    ['PATCH', 'workspaces/' + workspace + '/agent-teams/board/tasks/' + room],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/chat-settings'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/chat-settings'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/team-execution'],
    ['GET', 'dsh-conversations/client/session/stream'],
    ['GET', 'dsh-conversations/client/session/stream?known='+'a'.repeat(24)],
    ['GET', 'dsh-conversations/client/session/history'],
    ['GET', 'dsh-conversations/client/session/changes'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/changes'],
    ['GET', 'dsh-conversations/client/session/messages/' + room],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/messages/' + room],
    ['GET', 'dsh-conversations/client~instance/session/history?before=246'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/history?before=246'],
    ['GET', 'dsh-conversations/client/session/subagents/child-a/stream'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/subagents/child-a.child_2/history?before=246'],
    ['GET', 'dsh-conversations/client/session/images/42/0/preview'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/images/42/0/preview'],
    ['GET', 'dsh-conversations/client~instance/session/files/940/1'],
    ['GET', 'workspaces/' + workspace + '/dsh-conversations/client/session/files/940/11/preview'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/rooms?kind=member'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/rooms?archived=1'],
    ['GET', 'workspaces/' + workspace + '/agent-teams/rooms?kind=member&archived=1'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/session/teamwork'],
    ['PUT', 'dsh-conversations/client/session/teamwork'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/session/model'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/session/title'],
    ['PUT', 'dsh-conversations/client/session/title'],
    ['PUT', 'dsh-conversations/client/session/archive'],
    ['PUT', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/title'],
    ['PUT', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/archive'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/session/question'],
    ['PUT', 'dsh-conversations/client/session/question'],
    ['PUT', 'dsh-conversations/client/session/queue'],
    ['PUT', 'workspaces/' + workspace + '/dsh-conversations/client/session/queue'],
    ['POST', 'dsh-conversations/client/session/messages'],
    ['POST', 'dsh-conversations/client/session/status-refresh'],
    ['POST', 'workspaces/' + workspace + '/dsh-conversations/client~instance/session/status-refresh'],
    ['POST', 'dsh-conversations/client/session/command'],
    ['POST', 'workspaces/' + workspace + '/dsh-conversations/client/session/command'],
    ['POST', 'dsh-conversations/client/session/fork'],
    ['POST', 'workspaces/' + workspace + '/dsh-conversations/client/session/fork'],
    ['POST', 'dsh-conversations/client/session/cancel'],
    ['POST', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/messages'],
    ['POST', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/sync'],
    ['POST', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/agent-members'],
    ['POST', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/participants'],
    ['DELETE', 'workspaces/' + workspace + '/agent-teams/rooms/' + room],
    ['DELETE', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/participants/human/' + workspace],
    ['DELETE', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/participants/agent/' + workspace],
    ['PATCH', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/agent-members/' + workspace],
    ['GET', 'workspaces/' + workspace + '/agent-teams/rooms/' + room + '/updates'],
    ['GET', 'workspaces/' + workspace + '/agent-plugin-sessions'],
    ['GET', 'workspaces/' + workspace + '/agent-plugin-sessions?inventory=members'],
  ]
  for (const [method, path] of routes) {
    assert.equal(mobileRoute(method, mobilePrefix + 'app/' + path), '/api/v1/' + path)
    if (path.includes('dsh-conversations/')) {
      const canonical=path.replace('dsh-conversations/','agent-conversations/')
      assert.equal(mobileRoute(method,mobilePrefix+'app/'+canonical),'/api/v1/'+canonical)
    }
  }
  assert.equal(mobileRoute('POST', mobilePrefix + 'auth/refresh'), mobilePrefix + 'auth/refresh')
})

test('mobile operations expose only their declared methods and resources', () => {
  for (const [method, path] of [
    ['GET', 'auth/login'], ['POST', 'app/auth/login'], ['GET', 'app/system/settings'],
    ['PUT', 'app/dsh-conversations/client/team-execution'],
    ['POST', 'app/workspaces/' + workspace + '/dsh-conversations/client/team-execution'],
    ['DELETE', 'app/workspaces'], ['DELETE', 'app/workspaces/' + workspace + '/agent-plugin-sessions'],
    ['DELETE', 'app/workspaces/' + workspace + '/agent-plugin-sessions/not-a-login'],
    ['GET', 'app/workspaces/' + workspace + '/agent-plugin-sessions?inventory=members&extra=1'],
    ['POST', 'app/dsh-conversations/client/session/history'],
    ['POST', 'app/dsh-conversations/client/session/files/940/1'],
    ['GET', 'app/dsh-conversations/client/session/files/940/12'],
    ['GET', 'app/dsh-conversations/client/session/files/940/test-doc.docx'],
    ['GET', 'app/dsh-conversations/client/session/queue'],
    ['POST', 'app/dsh-conversations/devices/client/catalogue?group=shared'],
    ['GET', 'app/agent-teams/notifications/updates'],
    ['GET', 'app/workspaces/' + workspace + '/agent-teams/rooms/' + room + '/sync'],
    ['POST', 'app/workspaces/' + workspace + '/agent-teams/rooms/' + room + '/sync?before=anything'],
    ['POST', 'app/workspaces/' + workspace + '/agent-teams/notifications/updates'],
    ['GET', 'app/workspaces/' + workspace + '/agent-teams/notifications/updates?user=someone'],
    ['GET', 'app/dsh-conversations/client/session/stream?known=invalid'],
    ['PUT', 'app/dsh-conversations/client/session/command'],
    ['GET', 'app/dsh-conversations/client/session/status-refresh'],
    ['POST', 'app/dsh-conversations/client/session/status-refresh?extra=1'],
    ['POST', 'app/dsh-conversations/client/session/queue'],
    ['DELETE', 'app/dsh-conversations/client/session/cancel'],
    ['GET', 'app/dsh-conversations/client/session/history?before=-1'],
    ['GET', 'app/dsh-conversations/client/session/subagents/a..b/stream'],
    ['GET', 'app/dsh-conversations/client/session/subagents/a.b.c.d.e.f.g.h.i/history'],
    ['GET', 'app/dsh-conversations/client/session/subagents/child/files/1/0'],
    ['POST', 'app/dsh-conversations/client/session/subagents/child/messages'],
    ['PUT', 'app/dsh-conversations/client/session/subagents/child/question'],
    ['GET', 'app/dsh-conversations/client/session/history?before=10&before=1'],
  ]) {
    assert.equal(mobileRoute(method, mobilePrefix + path), undefined)
    if (path.includes('dsh-conversations/'))
      assert.equal(mobileRoute(method,mobilePrefix+path.replace('dsh-conversations/','agent-conversations/')),undefined)
  }
})

test('mobile board counts allow just GET summary=counts on the workspace board', () => {
  const board = 'workspaces/' + workspace + '/agent-teams/board'
  const counts = '?summary=counts'
  const route = (path, method='GET') => mobileRoute(method, mobilePrefix + 'app/' + path)
  assert.equal(route(board + counts), '/api/v1/' + board + counts)
  for (const path of [
    board + '?summary=', board + '?summary=full', board + '?counts=1', board + '?summary=Counts',
    board + counts + '&summary=counts', board + counts + '&owner=other', board + counts + '?extra=1',
    board + '/tasks/' + room + counts, board.replace(workspace,'0'.repeat(36)) + counts,
  ]) assert.equal(route(path), undefined, path)
  for (const method of ['POST','PATCH','DELETE']) assert.equal(route(board + counts, method), undefined)
})

test('mobile task history accepts only a single message UUID on the task detail route', () => {
  const board = 'workspaces/' + workspace + '/agent-teams/board'
  const task = board + '/tasks/' + room
  const before = '?before=2f92cd28-c250-4efe-8193-e040c1e53b18'
  const route = path => mobileRoute('GET', mobilePrefix + 'app/' + path)
  assert.equal(route(task + before), '/api/v1/' + task + before)
  for (const suffix of ['?reports=summary',before+'&reports=summary','/reports/'+workspace])
    assert.equal(route(task + suffix), '/api/v1/' + task + suffix)
  assert.equal(mobileRoute('PATCH', mobilePrefix + 'app/' + task + '/reports/' + workspace), undefined)
  for (const path of [
    task+'/reports/invalid',task+'/reports/'+room+before,task+'?reports=full',task+before+'&reports=summary&reports=summary',
    board + before, task + '?before=', task + '?before=10', task + '?before=' + '0'.repeat(36),
    task + '?after=' + room, task + before + '&limit=20', task + before + '&before=' + room,
    task + before + '?extra=1', task.replace(room, '0'.repeat(36)) + before,
    task.replace(workspace, '0'.repeat(36)) + before,
  ]) assert.equal(route(path), undefined, path)
  assert.equal(mobileRoute('PATCH', mobilePrefix + 'app/' + task + before), undefined)
})

test('mobile authentication is scoped to the explicitly configured local HTTPS ingress', t => {
  const previous = process.env.VACP_MOBILE_HTTPS_ORIGIN
  process.env.VACP_MOBILE_HTTPS_ORIGIN = 'https://mobile.example.test:8443'
  t.after(() => {
    if (previous === undefined) delete process.env.VACP_MOBILE_HTTPS_ORIGIN
    else process.env.VACP_MOBILE_HTTPS_ORIGIN = previous
  })
  function request(headers, address = '127.0.0.1') {
    const socket = new Socket()
    Object.defineProperty(socket, 'remoteAddress', { value: address })
    const raw = new IncomingMessage(socket)
    raw.url = mobilePrefix + 'app/auth/me'
    raw.method = 'GET'
    raw.headers = headers
    return raw
  }
  const headers = { host: 'mobile.example.test:8443', 'x-forwarded-proto': 'https' }
  const accepted = request(headers)
  assert.equal(rewriteMobileUrl(accepted), '/api/v1/auth/me')
  assert.equal(isMobileRequest({ raw: accepted, headers }), true)
  for (const raw of [
    request({ host: headers.host }),
    request({ ...headers, origin: 'https://mobile.example.test:8443' }),
    request({ ...headers, cookie: 'browser=1' }),
    request({ ...headers, host: 'other.example.test' }),
    request(headers, '192.0.2.10'),
  ]) {
    assert.equal(rewriteMobileUrl(raw), '/api/v1/mobile-unavailable')
    assert.equal(isMobileRequest({ raw, headers: raw.headers }), false)
  }
})
