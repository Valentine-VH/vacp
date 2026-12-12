import assert from 'node:assert/strict'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import test from 'node:test'
import { isMobileRequest, mobilePrefix, mobileRoute, rewriteMobileUrl } from '../dist/mobile-access.js'

const workspace = 'fc104269-659d-43c2-9fc5-6f4d1a51c69e'
const room = 'f26f308c-5825-4d98-99ac-fd109a485801'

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
    ['POST', 'app/dsh-conversations/client/session/queue'],
    ['DELETE', 'app/dsh-conversations/client/session/cancel'],
    ['GET', 'app/dsh-conversations/client/session/history?before=-1'],
    ['GET', 'app/dsh-conversations/client/session/history?before=10&before=1'],
  ]) assert.equal(mobileRoute(method, mobilePrefix + path), undefined)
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
