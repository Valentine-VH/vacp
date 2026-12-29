const authPath = '/api/v1/agent-plugin-auth'

export function createVacpClient(serverAddress) {
  const server = new URL(serverAddress)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(server.hostname)
  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password ||
      server.search || server.hash || server.pathname !== '/') {
    throw new Error('请填写 HTTP 或 HTTPS 服务地址，只包含协议、主机和端口。')
  }
  // HTTP service origins reach this client through the verified local tunnel.
  if (server.protocol === 'http:' && !loopback) {
    throw new Error('此 HTTP 服务尚未建立加密连接。请在 VACP 设置中核对证书指纹后重新连接。')
  }

  async function send(path, { method = 'GET', token, body, raw = false, purpose, signal } = {}) {
    const headers = new Headers()
    if (token) headers.set('Authorization', 'Bearer ' + token)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    if (purpose) headers.set('X-VACP-Session-Purpose',purpose)
    const response = await fetch(new URL(authPath + path, server), {
      method, headers, redirect: 'error', signal: signal ?? AbortSignal.timeout(15000),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      const details = await response.json().catch(() => null)
      if (loopback && response.status===502 && details?.code==='vacp_handshake') {
        throw Object.assign(new Error(details.message),{code:'vacp_handshake'})
      }
      // Workspace sessions, console grants and model providers have their own credentials.
      const accountRejected = response.status === 401 && (path === '/account/instance' || path === '/account/workspaces')
      throw Object.assign(new Error(details?.message ?? 'VACP 请求失败'), { status: response.status, accountRejected })
    }
    if (raw) return response
    if (response.status !== 204) return response.json()
  }

  return {
    login: ({ email, password, code, verifier, device, version, console }) =>
      send('/account/login', { method: 'POST', body: { ...(code ? {code,verifier} : {email,password}), device, version, plugin: 'dsh', console } }),
    consoleSession: (token,grant) => send('/account/console',{method:'POST',token,body:{grant}}),
    listWorkspaces: (accountToken, signal) => send('/account/workspaces', { token: accountToken, signal }),
    reportInstance: (accountToken, body) => send('/account/instance', { method: 'PUT', token: accountToken, body }),
    instanceTags: (token, workspace, instance, body) => send(
      '/account/workspaces/'+encodeURIComponent(workspace)+'/instances/'+encodeURIComponent(instance)+'/tags',
      {method:body===undefined?'GET':'PUT',token,body}),
    addWorkspaceModel: (accountToken, workspaceId, body) => send(
      '/account/workspaces/' + encodeURIComponent(workspaceId) + '/model-gateway/routes',
      { method: 'POST', token: accountToken, body }),
    modelUpstreams: (token, workspace) => send('/account/workspaces/'+encodeURIComponent(workspace)+'/model-gateway/upstreams',{token}),
    saveModelUpstream: (token, workspace, {id,...body}) => send(
      '/account/workspaces/'+encodeURIComponent(workspace)+'/model-gateway/upstreams'+(id?'/'+encodeURIComponent(id):''),
      {method:id?'PATCH':'POST',token,body}),
    removeModelUpstream: (token, workspace, id) => send(
      '/account/workspaces/'+encodeURIComponent(workspace)+'/model-gateway/upstreams/'+encodeURIComponent(id),{method:'DELETE',token}),
    discoverModels: (token, workspace, upstreamId) => send(
      '/account/workspaces/'+encodeURIComponent(workspace)+'/model-gateway/upstream-models',{method:'POST',token,body:{upstreamId}}),
    importModels: (token, workspace, body) => send(
      '/account/workspaces/'+encodeURIComponent(workspace)+'/model-gateway/routes/batch',{method:'POST',token,body}),
    listWorkspaceResources: (accountToken, workspaceId) =>
      send('/account/workspaces/' + encodeURIComponent(workspaceId) + '/resources', { token: accountToken }),
    listPlugins: (accountToken, workspaceId) =>
      send('/account/workspaces/' + encodeURIComponent(workspaceId) + '/plugins', { token: accountToken }),
    listPluginSources: (accountToken, workspaceId) =>
      send('/account/workspaces/' + encodeURIComponent(workspaceId) + '/plugins/sources?include=builtins', { token: accountToken }),
    fetchGitHubPlugin: (accountToken, workspaceId, id, host, sha256) => send(
      '/account/workspaces/' + encodeURIComponent(workspaceId) + '/plugins/sources/' + encodeURIComponent(id)
      + '/' + encodeURIComponent(host) + '/download/' + encodeURIComponent(sha256), { token: accountToken, raw: true }),
    fetchPlugin: (accountToken, workspaceId, id, version) => send(
      '/account/workspaces/' + encodeURIComponent(workspaceId) + '/plugins/' + encodeURIComponent(id)
      + '/versions/' + encodeURIComponent(version) + '/download', { token: accountToken, raw: true }),
    connectWorkspace: (accountToken, workspaceId, purpose) => send('/account/workspaces/' + encodeURIComponent(workspaceId) + '/session',
      { method: 'POST', token: accountToken,purpose }),
    async catalog(token,kind,q,page,size) {
      if (!['skill','mcp'].includes(kind) || !Number.isSafeInteger(page) || page<1 || page>9999999 ||
          !Number.isSafeInteger(size) || size<1 || size>50 || q.length>200) throw new Error('分页或关键词无效')
      try {return await send('/catalog/'+kind+'?'+new URLSearchParams({q,page,size}),{token})}
      catch(error){if(error.status!==404)throw error}
      // Older 0.0.1 servers expose only the authenticated workspace config.
      const config=await send('/config',{token})
      const selected=new Set(kind==='skill'?config.defaults?.skillIds:config.defaults?.mcpIds)
      const rows=(kind==='skill'?config.skills:config.mcps)
        .filter(row=>[row.name,row.description,row.id].join(' ').toLowerCase().includes(q.toLowerCase()))
        .map(({id,name,description,version})=>({id,name,description,version,selected:selected.has(id)}))
        .sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id))
      return {workspaceId:config.workspaceId,page,size,total:rows.length,hasNext:page*size<rows.length,
        items:rows.slice((page-1)*size,page*size)}
    },
    listResources: accessToken => send('/config', { token: accessToken }),
    issueModelKey: (accessToken, model) => send('/model-key', { method: 'POST', token: accessToken, body: { model } }),
    getSkill: (accessToken, id) => send('/skills/' + encodeURIComponent(id), { token: accessToken }),
    logout: accountToken => send('/account/session', { method: 'DELETE', token: accountToken }),
  }
}
