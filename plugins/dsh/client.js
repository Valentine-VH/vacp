window.__ModuleLoader__.load({
  id: '@vacp/dsh-vacp',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useRef, useState, useSyncExternalStore } = require('react')
    const ui = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Button, Input, IconLinkOutlineRegular } = ui
    const path = '/api/vacp-plugin/account'
    const panelId = 'vacp-account'
    const consoleId = 'vacp-console'
    const consoleSearch = '?view=dsh-console'
    // The plugin is shipped independently of the web app. Restore only known console routes.
    const consolePages = new Set([
      'chat', 'agent-teams', 'projects', 'workspace', 'skills', 'mcp', 'models', 'agent', 'plugin-market', 'apps', 'more',
      'system-status', 'system-workspaces', 'system-teams', 'system-users', 'system-roles', 'system-menus',
      'system-file-cache', 'system-certificates',
    ])
    const consolePreference = 'vacp.console.enabled'
    const desktop = globalThis.dshDesktop?.protocolVersion === 1 ? globalThis.dshDesktop : undefined
    const browser = desktop?.browser
    const consoleListeners = new Set()
    let consoleEnabled = false
    try { consoleEnabled = Boolean(browser && localStorage.getItem(consolePreference) === '1') } catch {}
    // Non-secret partition namespace. Never reuse the general browser or an earlier plugin login.
    function partitionKey(renew = false) {
      if (!browser) return ''
      const key = 'vacp.console.partition'
      const id = crypto.randomUUID()
      try {
        const saved = sessionStorage.getItem(key)
        if (!renew && saved) return saved
        sessionStorage.setItem(key, id)
      } catch { /* The in-memory key still isolates this renderer. */ }
      return id
    }
    let consoleSession = partitionKey()
    let lastConsolePage
    function observeConsole(listener) {
      consoleListeners.add(listener)
      return () => consoleListeners.delete(listener)
    }
    function resetConsole() {
      consoleSession = partitionKey(true)
      lastConsolePage = undefined
      for (const listener of consoleListeners) listener()
    }

    async function request(method, body, signal, url = path) {
      const timeoutSignal = AbortSignal.timeout(15000)
      const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const options = {
        method, signal: effectiveSignal,
        headers: { 'Content-Type': 'application/json', 'X-VACP-Account-Action': '1' },
        body: body && JSON.stringify(body),
      }
      let response
      const attempts = method === 'GET' ? 3 : 1
      for (let attempt = 0; attempt < attempts; attempt++) {
        signal?.throwIfAborted()
        response = await fetch(url, options).catch(() => null)
        if (response && ![404, 503].includes(response.status)) break
        if (attempt + 1 < attempts) {
          await response?.body?.cancel()
          await new Promise(resolve => setTimeout(resolve, 180))
        }
      }
      if (!response) throw new Error(timeoutSignal.aborted ? '请求超时，请重试。' : '无法连接 DSH 插件，请重试。')
      const data = await response.json().catch(() => null)
      if (url === path && method === 'GET' && !data?.message) {
        if (response.status === 404 || (response.ok && !data)) {
          throw new Error('本机 DSH 未加载 VACP 账号服务。请确认插件已启用，完全退出并重新启动 DSH 后重试。')
        }
        if (response.status === 503) throw new Error('本机 DSH 服务尚未就绪，请稍后重试。')
        if (response.status === 401 || response.status === 403) {
          throw new Error('本机 DSH 未能验证此窗口的身份。请从 DSH 主窗口重新打开 VACP。')
        }
      }
      if (!response.ok || !data) throw new Error(data?.message ?? '无法访问 VACP 插件。')
      return data
    }

    const authLabels = { none: '无需认证', bearer: 'Bearer 认证', header: '自定义 Header 认证' }

    // A previously cached candidate can still predate the catalog API.
    function supportsCatalogUpdate(version) {
      const match=/^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(version)
      if (!match) return false
      const [,major,minor,patch,rc]=match
      return Number(major)>0 || Number(minor)>3 ||
        (Number(minor)===3 && (Number(patch)>0 || rc===undefined || Number(rc)>=4))
    }

    // DSH owns the feed, verification and restart confirmation. Only ask its
    // updater to open automatically for a pending download, never a ready install.
    function desktopUpdateStore(bridge) {
      if (!bridge || !['status','open','subscribe'].every(key=>typeof bridge[key]==='function')) return
      const preference='vacp.dsh.downloadWhenIdle'
      const attempted='vacp.dsh.lastDownload'
      const listeners=new Set()
      let state={automatic:false,opening:false},revision=0,timer,check,active=false
      try { state.automatic=localStorage.getItem(preference)==='1' } catch {}
      function update(changes) {
        state={...state,...changes}
        for (const notify of listeners) notify()
      }
      function cancelCheck() {
        clearTimeout(timer)
        check?.abort()
        check=undefined
      }
      async function refresh() {
        const current=++revision
        try {
          const status=await bridge.status()
          if (active && current===revision) receive(status)
        } catch {
          if (active && current===revision) {
            cancelCheck()
            update({failed:true})
          }
        }
      }
      async function open(automatic=false) {
        if (!active || state.opening) return
        cancelCheck()
        // A manual attempt also supersedes an outstanding idle check.
        if (state.status?.phase==='available' && state.status.version) {
          try { localStorage.setItem(attempted,state.status.version) }
          catch { if (automatic) return }
        }
        update({opening:true,failed:false})
        try { await bridge.open() }
        catch { if (active) update({failed:true}) }
        finally {
          if (active) {
            update({opening:false})
            if (!state.failed) void refresh()
          }
        }
      }
      async function schedule() {
        cancelCheck()
        const {automatic,opening,status,failed}=state
        if (!active || !automatic || opening || failed || status?.phase!=='available' || status.configurationError) return
        const version=status.version
        if (!supportsCatalogUpdate(version)) return
        const controller=check=new AbortController()
        try {
          if (localStorage.getItem(attempted)===version) return
          const result=await request('GET',undefined,controller.signal,'/api/vacp-plugin/desktop-update')
          if (controller.signal.aborted || result.state==='inactive') return
          if (result.state==='busy') {
            timer=setTimeout(schedule,30000)
            return
          }
          if (result.state!=='idle') return
          const latest=await bridge.status()
          if (controller.signal.aborted || latest.phase!=='available' || latest.version!==version || latest.configurationError) return
          if (localStorage.getItem(preference)!=='1' || localStorage.getItem(attempted)===version) return
          void open(true)
        } catch { /* When task status is unknown, leave the manual action available. */ }
      }
      function receive(status) {
        revision++
        update({status,failed:false})
        void schedule()
      }
      return {
        start() {
          active=true
          let unsubscribe
          try { unsubscribe=bridge.subscribe(receive) } catch { update({failed:true}) }
          void refresh()
          return ()=>{active=false; revision++; cancelCheck(); unsubscribe?.()}
        },
        subscribe(notify) { listeners.add(notify); return ()=>listeners.delete(notify) },
        snapshot:()=>state,
        setAutomatic(automatic) {
          try { localStorage.setItem(preference,automatic?'1':'0') }
          catch { update({storageFailed:true}); return }
          update({automatic,storageFailed:false})
          void schedule()
        },
        open:()=>open(), schedule,
      }
    }
    const desktopUpdate=desktopUpdateStore(desktop?.updates)

    function DesktopUpdateNotice() {
      if (!desktopUpdate) return h('aside',{className:'vacp-desktop-update'},
        '在 Web 和 App 中切换模型需要 DSH 的模型目录。请将主程序更新至 0.3.0-rc.4 或更高版本后重启。')
      const {status,automatic,opening,failed,storageFailed}=useSyncExternalStore(desktopUpdate.subscribe,desktopUpdate.snapshot)
      useEffect(()=>{void desktopUpdate.schedule()},[])
      const phase=status?.configurationError || failed?'error':status?.phase
      const version=status?.version?' '+status.version:''
      const progress=Number.isFinite(status?.percent)?' '+Math.max(0,Math.min(100,Math.floor(status.percent)))+'%':''
      const busy=opening || ['checking','downloading','verifying','installing'].includes(phase)
      const label={
        checking:'正在检查更新…',available:'更新 DSH',downloading:'正在下载'+progress,
        verifying:'正在校验…',ready:'安装并重启…',installing:'正在安装…',error:'重试更新',
      }[phase] ?? '检查 DSH 更新'
      const detail=phase==='error'?'请在 DSH 的「应用 → 检查更新」中重试。'
        : version && !supportsCatalogUpdate(status.version)?'需要 DSH 0.3.0-rc.4 或更高版本。请在「应用 → 检查更新」中获取新版。'
        : phase==='ready'?'DSH'+version+' 已下载，可在方便时确认重启。'
        : phase==='downloading' || phase==='verifying'?'正在准备 DSH'+version+'，完成后会请你确认重启。'
        : phase==='available' && version?'可更新至 DSH'+version+'。下载完成后，DSH 会请你确认重启。'
        : '需要 DSH 0.3.0-rc.4 或更高版本。安装前，DSH 会请你确认重启。'
      return h('aside',{className:'vacp-desktop-update','aria-label':'DSH 主程序更新'},
        h('div',null,
          h('strong',null,'更新 DSH 后可在 Web 和 App 中切换模型'),
          h('p',{className:'vacp-muted',role:'status'},detail),
          h('label',null,h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch',
            checked:automatic,onChange:event=>desktopUpdate.setAutomatic(event.target.checked)}),'空闲时自动下载 DSH 更新'),
          storageFailed && h('small',{role:'alert'},'无法保存此设置，请使用更新按钮。')),
        h(Button,{type:'button',variant:'outline',size:'sm',disabled:busy,onClick:desktopUpdate.open},
          opening && phase==='ready'?'等待确认重启…':opening && !['downloading','verifying','installing'].includes(phase)?'正在打开更新…':label))
    }

    async function savePlugin(url, release) {
      const response = await fetch(url)
      if (!response.ok) throw new Error('下载安装包失败，请刷新仓库后重试。')
      const blob = await response.blob()
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
      if (blob.size !== release.bytes || hex !== release.sha256) throw new Error('安装包校验失败，请刷新仓库后重试。')
      const objectUrl = URL.createObjectURL(blob)
      if (window.dshDesktop?.fileActions) {
        try {
          return await window.dshDesktop.fileActions.save({ url: objectUrl, name: release.filename,
            mediaType: blob.type || 'application/octet-stream', mode: 'download' })
        } finally { URL.revokeObjectURL(objectUrl) }
      }
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = release.filename
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000)
      return { status: 'requested' }
    }

    function useResourceDefaults(workspace,kind,revision) {
      const [state,set]=useState()
      const [busy,saving]=useState(false)
      const [message,notice]=useState('')
      const url='/api/vacp-plugin/skill-settings'
      useEffect(()=>{
        set(undefined);notice('')
        const abort=new AbortController()
        request('GET',undefined,abort.signal,url).then(data=>{
          if(!abort.signal.aborted)set(data)
        }).catch(error=>{if(!abort.signal.aborted)notice(error.message)})
        return ()=>abort.abort()
      },[revision])
      function action(item,builtin=false){
        if(kind==='skills'&&!builtin&&!item.installed)return null
        const selected=builtin ? state?.planner!==false : !!state?.[kind]?.[workspace]?.includes(item.id)
        return h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch',
          disabled:busy||!state,checked:selected,'aria-label':item.name,onChange:async()=>{
            saving(true);notice('')
            try{
              const body=builtin?{kind:'planner',enabled:!selected}:{kind,workspace,id:item.id,enabled:!selected}
              set(await request('PUT',body,undefined,url))
            }catch(error){notice(error.message)}finally{saving(false)}
          }})
      }
      return {action,busy,controls:message&&h('p',{role:'status'},message)}
    }

    function BuiltinPlanner({action}) {
      return h('div',{className:'vacp-card'},
        h('div',{style:{display:'flex',alignItems:'center',gap:'8px'}},
          h('strong',null,'codex-plan'),h('span',{className:'vacp-role',style:{flex:1}},'VACP 内置'),
          action({name:'codex-plan'},true)),
        h('p',null,'在 DSH 对话中输入「用 codex-plan 规划并施工」。'),
        h('p',{className:'vacp-muted'},'选择本机 Codex 模型 → 检测可用性 → 确认是否终审 → DSH 执行。需要已登录的 Codex CLI 和 Node.js。'))
    }

    function skillRepositoryStatus(item) {
      if (item.installed) return '已安装'
      if (item.status==='draft') return '待提交扫描'
      if (item.status==='revoked') return '已撤销'
      if (item.status==='rejected') return '已驳回'
      if (item.status==='pending') return {
        queued:'待扫描',running:'扫描中',passed:'待人工确认',blocked:'已阻断',failed:'扫描失败',
      }[item.scanStatus] ?? '待扫描'
      return '已发布'
    }

    const resourcesPerPage = 5

    function PagedResourceList({ label, items, renderItem, children }) {
      const [selectedPage, setPage] = useState(1)
      // Keep the selection while a refresh is pending. A shorter result can remove a page.
      const pageCount = items && Math.max(1, Math.ceil(items.length / resourcesPerPage))
      const page = Math.min(selectedPage, pageCount ?? selectedPage)
      useEffect(() => {
        if (page !== selectedPage) setPage(page)
      }, [page, selectedPage])

      if (!items?.length) return children
      const start = (page - 1) * resourcesPerPage
      return h(Fragment, null,
        h('ul', { className: 'vacp-workspaces', 'aria-label': label },
          items.slice(start, start + resourcesPerPage).map(renderItem)),
        pageCount > 1 && h('nav', { className: 'vacp-pagination', 'aria-label': label + '分页' },
          h('span', { role: 'status', className: 'vacp-muted' },
            '第 ' + page + ' / ' + pageCount + ' 页 · 共 ' + items.length + ' 项'),
          h('div', null,
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: page === 1,
              onClick: () => setPage(page - 1) }, '上一页'),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: page === pageCount,
              onClick: () => setPage(page + 1) }, '下一页'))))
    }

    function WorkspaceResources({ workspaces, kind }) {
      const [selection, setSelection] = useState('')
      const [result, setResult] = useState()
      const [revision, setRevision] = useState(0)
      const [download, setDownload] = useState()
      const workspace = workspaces.find(entry => entry.id === selection) ?? workspaces[0]
      const workspaceId = workspace?.id
      const defaults=useResourceDefaults(workspaceId,kind,revision)
      const active = result?.workspaceId === workspaceId && result?.revision === revision ? result : null

      useEffect(() => {
        if (!workspaceId) return
        const controller = new AbortController()
        const repository = kind === 'plugins'
        const url = (repository ? '/api/vacp-plugin/repository' : '/api/vacp-plugin/resources')
          + '?workspace=' + encodeURIComponent(workspaceId)
        void request('GET', undefined, controller.signal, url).then(data => {
          if (!controller.signal.aborted) setResult({ workspaceId, revision, repository, data })
        }).catch(error => {
          if (!controller.signal.aborted) setResult({ workspaceId, revision, repository, error: error.message })
        })
        return () => controller.abort()
      }, [workspaceId, revision, kind === 'plugins'])

      const releaseLabel=release=>release.version+(release.build?' B'+release.build:'')
      async function downloadRelease(plugin,install=false) {
        const key = workspaceId + '/' + plugin.id + '/' + plugin.host
        setDownload({ key, pending: true })
        try {
          const builtin = plugin.kind==='builtin'
          const query = new URLSearchParams({workspace:workspaceId,sha256:plugin.release.sha256,
            ...(builtin ? {id:plugin.id,version:plugin.release.version} : {github:plugin.id,host:plugin.host})})
          if (install && plugin.action==='reinstall') query.set('reinstall','1')
          const url='/api/vacp-plugin/repository?'+query
          if (install) {
            const result=await request('POST',undefined,undefined,url)
            const action=plugin.installed?'已更新':'已安装'
            setDownload({key,text:result.alreadyInstalled?'本机已安装此版本或更高版本。':
              action+'至 '+plugin.release.version+(result.restartRequired?'，重启 DSH 后生效。':'。')})
            setRevision(value=>value+1)
          } else {
            const result=await savePlugin(url,plugin.release)
            setDownload({key,text:result?.status==='cancelled'?'已取消下载。':
              builtin?'请在 DSH「插件 → 添加插件」选择下载的安装包。':'请按 GitHub 发布页中的说明安装。'})
          }
        } catch (error) {
          setDownload({ key, error: error.message })
        }
      }

      if (!workspace) return kind==='skills' ? h(BuiltinPlanner,{action:defaults.action}) : h('p', { className: 'vacp-card vacp-muted' }, '此账号暂时没有可用的工作空间。')
      const skills = kind === 'skills'
      const repository = kind === 'plugins'
      const visible = active?.repository === repository ? active : null
      const data = visible?.data
      const items = data && (repository ? data : skills ? [...(data.skills ?? []), ...(data.skillDrafts ?? [])] : data.mcps)
      const label = repository ? '插件仓库' : skills ? '技能仓库' : 'MCP 仓库'
      const empty = repository ? '该工作空间暂无可用插件。' : skills ? '此工作空间暂无额外技能。' : '该空间暂无已启用的 MCP 服务。'

      function renderPlugin(plugin) {
        const builtin = plugin.kind==='builtin'
        const action=plugin.action ?? (!plugin.installed?'install':plugin.updateAvailable?'update':null)
        const github = !builtin && 'https://github.com/' + plugin.fullName.split('/').map(encodeURIComponent).join('/')
        const status = download?.key === workspaceId + '/' + plugin.id + '/' + plugin.host ? download : null
        return h('li', { key: plugin.host + '/' + plugin.id },
          h('div', { className: 'vacp-workspace-name' },
            h('strong', null, builtin ? plugin.name : plugin.fullName),
            plugin.description && h('p', { className: 'vacp-muted' }, plugin.description),
            plugin.release && h('p', { className: 'vacp-muted' }, builtin
              ? (plugin.installed?'本机 '+(plugin.installedVersion??'版本未知')+(plugin.installedBuild?' B'+plugin.installedBuild:'')+' · ':'')+
                '仓库 '+releaseLabel(plugin.release)
              : plugin.release.tag + ' · ' + plugin.release.filename),
            builtin && plugin.installed && h('span',{className:'vacp-role'},plugin.enabled?'已启用':'已安装 · 可在 DSH 插件页启用'),
            builtin && !action && plugin.installedVersion && plugin.installedVersion===plugin.release?.version && h('span',{className:'vacp-muted'},' · 已是最新'),
            builtin && action && plugin.release && plugin.canInstall && h(Button,{
              size:'sm',disabled:download?.pending,onClick:()=>void downloadRelease(plugin,true)},
              action==='install'?'安装并启用':(action==='update'?'更新至 ':'重新安装 ')+releaseLabel(plugin.release)),
            !builtin && h('a', { href: github + '/releases', target: '_blank', rel: 'noopener noreferrer' }, '打开 GitHub 手动安装'),
            plugin.release && h(Button, { variant: 'outline', size: 'sm', disabled: download?.pending,
              onClick: () => void downloadRelease(plugin) }, status?.pending ? '处理中…' : '下载安装包'),
            status?.text && h('p', { role: 'status' }, status.text),
            status?.error && h('p', { role: 'alert', className: 'vacp-notice' }, status.error)),
          h('span', { className: 'vacp-role' }, builtin?'DSH 内置':plugin.host === 'dsh' ? 'DSH' : 'OpenCode'))
      }

      function renderResource(item) {
        return h('li', { key: item.id },
          h('div', { className: 'vacp-workspace-name' },
            h('strong', null, item.name),
            skills && h('span', { className: 'vacp-role' }, ' · ' +
              (item.source==='clawhub'?'ClawHub':item.source==='skillhub'?'SkillHub':'自有') +
              (item.version?' · '+item.version:'')),
            skills && item.description && h('p', { className: 'vacp-muted' }, item.description)),
          h('span', { className: 'vacp-role' }, skills ? skillRepositoryStatus(item) : authLabels[item.auth] ?? 'MCP'),defaults.action(item))
      }

      return h('section', { className: 'vacp-resource-list', 'aria-label': label },
        h('h2', null, label),
        skills && h(BuiltinPlanner,{action:defaults.action}),
        h('div', { className: 'vacp-resource-toolbar' },
          h('label', { className: 'vacp-field' },
            h('span', null, '工作空间'),
            h('select', { value: workspaceId, disabled:defaults.busy, onChange: event => setSelection(event.target.value) },
              workspaces.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name)))),
          h(Button, { variant: 'outline', disabled: !visible || defaults.busy, onClick: () => setRevision(value => value + 1) }, '刷新资源')),
        !repository && h('p',{className:'vacp-muted'},'开关适用于本机 DSH 的所有工作区。'),
        defaults.controls,
        h(PagedResourceList, { key: workspaceId + '/' + kind, label, items, renderItem: repository ? renderPlugin : renderResource },
          !visible ? h('p', { role: 'status', className: 'vacp-muted' }, '正在加载资源…')
            : visible.error ? h('p', { role: 'alert', className: 'vacp-notice' }, visible.error)
              : h('p', { className: 'vacp-card vacp-muted' }, empty)))
    }

    function PluginUpdate({ workspaces, address, onAvailable }) {
      const [selection, setSelection] = useState('')
      const [revision, setRevision] = useState(0)
      const [check, setCheck] = useState()
      const [action, setAction] = useState()
      const workspace = workspaces.find(item => item.id === selection) ?? workspaces[0]
      const id = workspace?.id
      const url = '/api/vacp-plugin/update?workspace=' + encodeURIComponent(id ?? '')
      const current = check?.id === id && check?.revision === revision ? check : null
      const status = current?.data
      const message = action?.id === id ? action : null

      useEffect(() => { onAvailable(Boolean(status?.available && !status.restartRequired && !status.waitingForIdle)) }, [onAvailable, status])
      useEffect(()=>{
        if (!status?.waitingForIdle) return
        const timer=setTimeout(()=>setRevision(value=>value+1),30000)
        return ()=>clearTimeout(timer)
      },[status])

      useEffect(() => {
        if (!id) return
        const abort = new AbortController()
        const load = (force=false) => request('GET', undefined, abort.signal, url+(force?'&fresh=1':'')).then(data => {
          if (!abort.signal.aborted) setCheck({ id, revision, data })
        }).catch(error => {
          if (!abort.signal.aborted) setCheck({ id, revision, error: error.message })
        })
        void load(revision>0)
        const timer=setInterval(()=>{if(!document.hidden)void load()},30*60000)
        return () => {clearInterval(timer);abort.abort()}
      }, [id, url, revision])

      async function update() {
        if (!status?.available || status.restartRequired || message?.busy) return
        setAction({ id, busy: true })
        try {
          if (status.canInstall) {
            const installed = await request('POST', { version: status.latest.version, build:status.latest.build, sha256: status.latest.sha256 }, undefined, url)
            const label=releaseLabel(installed.installed,installed.installedBuild)
            setAction({ id, text: installed.waitingForIdle ? '' : installed.restartRequired ? '已安装 ' + label + '，重启 DSH 后生效。' :
              installed.hotApplied ? '运行版本已切换至 ' + label + '，刷新页面可加载新版界面。' : '已更新至 ' + label + '。' })
            setRevision(value => value + 1)
          } else {
            const href = '/api/vacp-plugin/repository?' + new URLSearchParams({
              workspace: id, id: 'dsh', version: status.latest.version,
            })
            const result = await savePlugin(href, status.latest)
            setAction({ id, text: result.status === 'cancelled' ? '已取消下载。'
              : '已提交下载。请在 DSH 的「插件」中选择下载的安装包。' })
          }
        } catch (error) { setAction({ id, text: error.message, error: true }) }
      }
      function releaseLabel(version,build) {return version+(build?' · 构建 '+build:'')}
      async function setAutomatic(automatic) {
        setAction({id,busy:true})
        try {
          await request('POST',{automatic},undefined,url)
          setRevision(value=>value+1)
          setAction(undefined)
        } catch(error){setAction({id,text:error.message,error:true})}
      }

      return h('section', { className: 'vacp-resource-list', 'aria-label': '版本更新' },
        h('h2', null, 'VACP DSH 插件'),
        h('p', { className: 'vacp-muted' }, '更新来源 ' + address),
        id ? h('div', { className: 'vacp-resource-toolbar' },
          h('label', { className: 'vacp-field' }, h('span', null, '工作空间'),
            h('select', { value: id, disabled: message?.busy, onChange: event => {
              setSelection(event.target.value)
              setAction(undefined)
            } }, workspaces.map(item => h('option', { key: item.id, value: item.id }, item.name)))),
          h(Button, { variant: 'outline', disabled: message?.busy || !current, onClick: () => {
            setAction(undefined)
            setRevision(value => value + 1)
          } }, '检测更新'))
          : h('p', { className: 'vacp-muted' }, '此账号暂时没有可用的工作空间。'),
        status && h('div', { className: 'vacp-card vacp-resource-list' },
          h('p', null, '当前版本 ', h('code', null, releaseLabel(status.current,status.currentBuild))),
          h('p', null, '仓库最新版本 ', status.latest ? h('code', null, releaseLabel(status.latest.version,status.latest.build)) : '暂无版本'),
          status.canInstall && !status.linked && h('label',{className:'vacp-resource-toolbar'},
            h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch',checked:Boolean(status.automatic),
              disabled:message?.busy,onChange:event=>void setAutomatic(event.target.checked)}),'从此服务自动更新（每 30 分钟检查，空闲时安装）'),
          status.waitingForIdle ? h('p',{role:'status'},'已安装 '+releaseLabel(status.installed,status.installedBuild)+'，任务空闲后自动切换。')
            : status.restartRequired ? h('p', { role: 'status' }, '已安装 ' + releaseLabel(status.installed,status.installedBuild) + '，重启 DSH 后生效。')
            : status.available ? h('div', { className: 'vacp-resource-toolbar' },
              h(Button, { variant: 'primary', disabled: message?.busy, onClick: () => void update() },
                message?.busy ? '正在处理…' : status.canInstall ? '更新至 ' + releaseLabel(status.latest.version,status.latest.build) : '下载安装包'))
              : status.latest && h('p', { role: 'status', className: 'vacp-muted' }, '当前没有可用更新。')),
        id && !current && h('p', { role: 'status', className: 'vacp-muted' }, '正在检测版本…'),
        current?.error && h('p', { role: 'alert', className: 'vacp-notice' }, current.error),
        message?.text && !(status?.restartRequired && !message.error) &&
          h('p', { role: message.error ? 'alert' : 'status', className: message.error ? 'vacp-notice' : 'vacp-muted' }, message.text))
    }

    function ConversationSharing({ workspaces, instanceId, configOnly=false }) {
      const [selected, setSelected] = useState('')
      const [personal, setPersonal] = useState(false)
      const [revision, refresh] = useState(0)
      const [result, setResult] = useState()
      const [error, setError] = useState('')
      const [pending, setPending] = useState(false)
      const [copyStatus, setCopyStatus] = useState('')
      const [confirmation,setConfirmation]=useState(null)
      const dialog=useRef(null)
      const allowed = workspaces.filter(item => item.role !== 'viewer')
      const workspace = allowed.find(item => item.id === selected) ?? allowed[0]
      const id = configOnly || personal || !workspace ? 'default' : workspace.id
      const isDefault = id === 'default'
      const url = '/api/vacp-plugin/conversations?workspace=' + encodeURIComponent(id)
      useEffect(() => {
        const abort = new AbortController()
        async function load() {
          try {
            const data = await request('GET', undefined, abort.signal, url)
            if (!abort.signal.aborted) { setResult({ id, ...data }); setError('') }
          } catch (cause) {
            if (!abort.signal.aborted) setError(cause.message)
          }
        }
        setError('')
        void load()
        return () => abort.abort()
      }, [id, revision])
      useEffect(()=>{
        if (confirmation?.id===id && dialog.current && !dialog.current.open) dialog.current.showModal()
        else if (confirmation && confirmation.id!==id) setConfirmation(null)
      },[confirmation,id])
      function confirmGrant(query,title,detail,method='POST') {
        setConfirmation({id,query,title,detail,method})
      }
      async function changeGrant(method, query) {
        setPending(true)
        setError('')
        try {
          const data = await request(method, undefined, undefined, url + '&' + query)
          setResult({ id, ...data })
        } catch (cause) { setError(cause.message) }
        finally { setPending(false) }
      }
      const current = result?.id === id ? result : null
      const scopeButton = (caption, detail, active, disabled, activate) => h('button', {
        type:'button', className:'vacp-chat-scope', 'aria-pressed':active, disabled, onClick:activate,
      }, h('strong', null, caption), h('span', { className:'vacp-muted' }, detail))
      const createSwitch = (checked, disabled, label, detail, query = '') => h('label', { className:'vacp-chat-creation' },
        h('span', null,
          h('strong', null, '允许 VACP 创建新对话'),
          h('span', { className:'vacp-muted' }, detail)),
        h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch', 'aria-label':label,
          checked, disabled:pending || disabled,
          onChange:event=>void changeGrant('POST',query+'creation='+(event.target.checked?'1':'0')) }))
      const choiceRow=(label,value,choices,change,disabled=false)=>h('div',{className:'vacp-chat-choice'},
        h('strong',null,label),
        h('div',{className:'vacp-grant-options',role:'group','aria-label':label},
          choices.map(([key,name])=>h('button',{key,type:'button',
            'aria-pressed':key===value,disabled:pending||disabled,onClick:()=>{if(key!==value)change(key)}},
            name))),
        h('span',{className:'vacp-muted'},choices.find(([key])=>key===value)?.[2]))
      if (configOnly) return h('section',{className:'vacp-card vacp-resource-list','aria-label':'远程配置'},
        h('label',{className:'vacp-startup-row'},
          h('span',null,h('strong',null,'允许从网页配置'),
            h('small',{className:'vacp-muted'},'适用于本账号所有 VACP 工作空间。管理员和维护者可在 Web 或 App 配置已接管工作区的 Chat 开关、成员共享、权限切换和新建对话，本账号可调整 Team 执行。')),
          h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch',checked:current?.webConfigAllowed!==false,
            disabled:pending||!current,onChange:event=>void changeGrant('POST','webConfigAllowed='+(event.target.checked?'1':'0'))})),
        error && h('p',{role:'alert',className:'vacp-notice'},error))
      const instanceView = instanceId && h('div', { className: 'vacp-instance' },
        h('span', { className: 'vacp-muted' }, '实例识别号'),
        h('code', null, instanceId),
        h(Button, { variant: 'ghost', size: 'sm', async onClick() {
          try {
            await navigator.clipboard.writeText(instanceId)
            setCopyStatus('已复制')
          } catch { setCopyStatus('请选择识别号手动复制。') }
        } }, '复制识别号'),
        copyStatus && h('span', { role: 'status', className: 'vacp-muted' }, copyStatus))
      return h('section', { className: 'vacp-resource-list', 'aria-label': 'Chat / Team 授权' },
        h('h2', null, 'Chat / Team 授权'),
        instanceView,
        confirmation?.id===id && h('dialog',{ref:dialog,'aria-labelledby':'vacp-share-confirm',onCancel:()=>setConfirmation(null),
          className:'vacp-share-confirm'},
          h('h2',{id:'vacp-share-confirm'},confirmation.title),
          h('p',null,'工作空间「'+workspace?.name+'」：'+confirmation.detail),
          h('div',{className:'vacp-resource-toolbar'},
            h(Button,{autoFocus:true,onClick:()=>setConfirmation(null)},'取消'),
            h(Button,{variant:'primary',onClick:()=>{
              setConfirmation(null)
              void changeGrant(confirmation.method,confirmation.query)
            }},confirmation.method==='DELETE'?'确认撤销':'确认开启'))),
        h('h2', { className:'vacp-chat-heading' }, '授权到 VACP'),
        h('div', { className:'vacp-chat-scopes', role:'group', 'aria-label':'VACP 授权范围' },
          scopeButton('工作空间授权', workspace?.name ?? '暂无可用工作空间', !isDefault,
            pending || !workspace, () => setPersonal(false)),
          scopeButton('默认授权', '无工作空间 · 仅本人可访问', isDefault, pending, () => setPersonal(true))),
        !isDefault && allowed.length > 1 && h('div', { className:'vacp-resource-toolbar' },
          h('label', { className:'vacp-field' }, h('span', null, '工作空间'),
            h('select', { value:id, disabled:pending, onChange:event=>setSelected(event.target.value) },
              allowed.map(item => h('option', { key:item.id, value:item.id }, item.name))))),
        !current && !error && h('p', { role:'status', className:'vacp-muted' }, '正在读取 DSH 工作区…'),
        !isDefault && current && h(Fragment, null,
          h('div', { className:'vacp-resource-toolbar' },
            h('h2', { className:'vacp-chat-heading' }, '接入 Team'),
            h(Button, { variant:'ghost', disabled:pending, onClick:()=>refresh(n=>n+1) }, '刷新设置')),
          h('div', { className:'vacp-chat-workspace-settings' },
            h('label',{className:'vacp-chat-creation'},
              h('span',null,h('strong',null,'允许此设备执行 Team 任务'),
                h('span',{className:'vacp-muted'},'适用于当前 VACP 工作空间，新任务使用独立的 Team 会话。')),
              h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch','aria-label':'允许此设备执行 Team 任务',
                checked:current.teamSettings?.enabled===true,disabled:pending || !current.teamSettings,
                onChange:event=>event.target.checked
                  ? confirmGrant('teamEnabled=1','允许此设备执行 Team 任务？','房间管理员可邀请此设备，可发言成员可请求它执行工具并访问工作区文件。执行受本机 Team 权限设置约束。')
                  : void changeGrant('POST','teamEnabled=0')})),
            choiceRow('Team 命令审批',current.teamSettings?.preset??'workspace-write',[
              ['workspace-write','仅工作区','在工作区权限内执行，需要人工确认的命令会被拒绝。'],
              ['auto','自动审批','由 DSH 模型审批，可访问完整沙箱。'],
              ['danger-full-access','完全放行','以完全权限执行，跳过命令审批。'],
            ],value=>void changeGrant('POST','teamPreset='+value),!current.teamSettings)),
          h('h2', { className:'vacp-chat-heading' }, 'DSH 工作区'),
          current.groups.length === 0 && h('p', { className:'vacp-muted' }, '暂无 DSH 工作区。'),
          current.groups.map(group => {
            const title = group.title==='default-workspace' ? '默认工作区' : group.title
            const query = 'group='+encodeURIComponent(group.id)
            const access=group.memberAccess??(group.workspaceShared?'operate':'off')
            return h('details', { key:id+'/'+group.id, className:'vacp-chat-workspace' },
              h('summary', null, h('strong', null, title),
                h('span', { className:access!=='off' && group.enabled ? 'vacp-status' : 'vacp-muted' },
                  group.shared && group.enabled===false ? 'Chat 已停用' : access==='read' ? '成员只读' : access==='operate' ? '成员可操作' : group.shared ? '仅本人' : group.sharedElsewhere ? '已共享至其他空间' : '未共享')),
              h('div', { className:'vacp-chat-workspace-settings' },
                h('label',{className:'vacp-chat-creation'},
                  h('span',null,h('strong',null,'VACP 接管'),
                    h('span',{className:'vacp-muted'},group.sharedElsewhere?'请先在原工作空间关闭接管。':'仅本机可授权。关闭后撤销此工作区的 Chat 接入和成员权限。')),
                  h('input',{type:'checkbox',role:'switch',className:'vacp-chat-switch','aria-label':'VACP 接管 · '+title,
                    checked:group.shared,disabled:pending || group.sharedElsewhere,
                    onChange:event=>event.target.checked
                      ? confirmGrant(query,'允许 VACP 接管？','接管「'+title+'」后启用 Chat，仅本人可访问并可新建对话。允许 Web 配置时，管理员和维护者可调整共享、权限切换及新建对话设置。')
                      : confirmGrant(query,'关闭 VACP 接管？','撤销「'+title+'」的远程访问和授权设置，保留本地会话。','DELETE')})),
                h('label', { className:'vacp-chat-creation' },
                  h('span', null, h('strong', null, '启用 Chat'),
                    h('span', { className:'vacp-muted' }, group.shared?'停用后暂停远程访问，保留授权设置。':'请先开启 VACP 接管。')),
                  h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch',
                    'aria-label':'启用 Chat · '+title, checked:group.shared && group.enabled!==false, disabled:pending || !group.shared,
                    onChange:event=>{
                      if (event.target.checked && access!=='off') return confirmGrant(query+'&enabled=1','重新启用 Chat？',
                        '恢复「'+title+'」的成员权限。工作空间成员将可'+(access==='operate'?'阅读并继续':'阅读')+'已有和新增会话。')
                      void changeGrant('POST',query+'&enabled='+(event.target.checked?'1':'0'))
                    }})),
                group.shared && choiceRow('共享给工作空间成员',access,[
                  ['off','关闭','仅设备所有者可访问。'],
                  ['read','只读','成员可查看已有和新增会话及其中的消息和文件。'],
                  ['operate','可操作','成员可继续对话，可按工作区设置新建会话。模型和权限仍按角色及本机设置限制。'],
                ],value=>{
                  const change=query+'&memberAccess='+value
                  if (value==='operate' || (value==='read' && access==='off')) {
                    confirmGrant(change,value==='operate'?'允许工作空间成员操作？':'共享给工作空间成员？','成员将能'+(value==='operate'?'阅读并继续':'阅读')+'「'+title+'」中的已有和未来会话，包括其中的消息和文件。'+(value==='operate' && group.canCreate?'成员还可以创建新对话。':''))
                  } else void changeGrant('POST',change)
                },group.enabled===false),
                group.shared && h('label', { className:'vacp-chat-creation' },
                  h('span', null, h('strong', null, '允许成员切换会话权限'),
                  h('span', { className:'vacp-muted' }, access==='operate'
                      ? '允许成员在网页 Chat 修改此工作区会话的审核权限，包括确认后启用完全权限。'
                      : '设为「可操作」后可开启。')),
                  h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch',
                    'aria-label':'允许成员切换会话权限 · '+title, checked:group.membersCanChangePermissions===true,
                    disabled:pending || group.enabled===false || access!=='operate',
                    onChange:event=>event.target.checked
                      ? confirmGrant(query+'&memberPermissions=1','允许成员切换会话权限？','成员可以修改「'+title+'」的会话审核权限，包括确认后启用完全权限。')
                      : void changeGrant('POST',query+'&memberPermissions=0') })),
                group.shared && createSwitch(group.canCreate, group.enabled===false, '允许 VACP 创建新对话 · '+title,
                  access==='operate'?'你和可操作的工作空间成员都可以在此工作区创建新对话。':'允许你的 VACP 账号在此工作区创建新对话。',query+'&')))
          })),
        isDefault && current && h('details', { className:'vacp-chat-workspace' },
          h('summary', null, h('strong', null, '未分组会话'),
            h('span', { className:current.shareUngrouped ? 'vacp-status' : 'vacp-muted' },
              current.shareUngrouped ? '已共享' : '未共享')),
          h('div', { className:'vacp-chat-workspace-settings' },
            h('label', { className:'vacp-chat-creation' },
              h('span', null, h('strong', null, '共享未分组会话'),
                h('span', { className:'vacp-muted' }, '由同一 VACP 账号在网页 Chat 的「未分组」中访问。')),
              h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch', 'aria-label':'共享未分组会话',
                checked:current.shareUngrouped, disabled:pending,
                onChange:event=>void changeGrant('POST','ungrouped='+(event.target.checked?'1':'0')) })),
            createSwitch(current.canCreate, false, '允许 VACP 创建新对话 · 未分组', '新建的会话仅当前 VACP 账号可访问。'))),
        error && h('p', { role: 'alert', className: 'vacp-notice' }, error))
    }

    function ModelPicker({ url, upstream, saving, save, cancel }) {
      const [models,setModels]=useState([])
      const [selected,setSelected]=useState([])
      const [search,setSearch]=useState('')
      const [revision,reload]=useState(0)
      const [loading,setLoading]=useState(true)
      const [error,setError]=useState('')
      useEffect(()=>{
        const controller=new AbortController()
        setLoading(true);setError('');setModels([])
        request('POST',{action:'discover',upstreamId:upstream.id},controller.signal,url)
          .then(data=>{if(!controller.signal.aborted)setModels(data.models)})
          .catch(cause=>{if(!controller.signal.aborted)setError(cause.message)})
          .finally(()=>{if(!controller.signal.aborted)setLoading(false)})
        return ()=>controller.abort()
      },[url,upstream.id,revision])
      const query=search.trim()
      const filtered=models.filter(id=>id.toLowerCase().includes(query.toLowerCase()))
      const selectedIds=new Set(selected.map(row=>row.upstreamModel))
      function toggle(id) {
        setSelected(rows=>rows.some(row=>row.upstreamModel===id) ? rows.filter(row=>row.upstreamModel!==id)
          : [...rows,{upstreamModel:id,alias:/^[\w./:-]{1,80}$/.test(id)?id:''}])
      }
      return h('form',{className:'vacp-resource-list',onSubmit:event=>{
        event.preventDefault()
        if (selected.length) void save({upstreamId:upstream.id,models:selected})
      }},
        h('div',{className:'vacp-section-heading'},
          h('strong',null,loading?'正在拉取模型…':'可用模型 · '+models.length),
          h(Button,{size:'sm',variant:'outline',disabled:saving||loading,onClick:()=>reload(n=>n+1)},'重新拉取')),
        error && h('p',{className:'vacp-notice',role:'alert'},error+' 也可手动输入模型 ID。'),
        h(Input,{className:'vacp-text-input',value:search,disabled:saving,maxLength:200,'aria-label':'搜索或输入模型 ID',
          placeholder:'搜索或输入模型 ID',onChange:e=>setSearch(e.target.value),
          onKeyDown:e=>{if(e.key==='Enter')e.preventDefault()}}),
        filtered.length>0 && h('div',{className:'vacp-model-options',role:'group','aria-label':'可用模型'},
          filtered.map(id=>h('label',{key:id},h('input',{type:'checkbox',checked:selectedIds.has(id),
            disabled:saving||(!selectedIds.has(id)&&selected.length>=50),onChange:()=>toggle(id)}),id))),
        !loading && !filtered.length && !query && !error && h('p',{className:'vacp-muted'},'该平台未返回模型，可手动输入模型 ID。'),
        query && !models.includes(query) && !selectedIds.has(query) && h('div',null,
          h(Button,{variant:'outline',disabled:saving||selected.length>=50,onClick:()=>{toggle(query);setSearch('')}},'手动添加「'+query+'」')),
        selected.length>0 && h('strong',null,'网关模型别名 · 已选 '+selected.length+' / 50'),
        selected.map(({upstreamModel,alias})=>h('div',{className:'vacp-resource-toolbar',key:upstreamModel},
          h('label',{className:'vacp-field'},upstreamModel,
            h(Input,{className:'vacp-text-input',value:alias,required:true,maxLength:80,disabled:saving,
              placeholder:'输入网关模型别名',onChange:e=>{
                const value=e.target.value
                setSelected(rows=>rows.map(row=>row.upstreamModel===upstreamModel?{...row,alias:value}:row))
              }})),
          h(Button,{disabled:saving,onClick:()=>toggle(upstreamModel)},'移除'))),
        h('div',{className:'vacp-resource-toolbar'},
          h(Button,{type:'submit',variant:'primary',disabled:saving||!selected.length},saving?'保存中…':'添加所选模型'),
          h(Button,{disabled:saving,onClick:cancel},'取消')))
    }

    function UpstreamEditor({ upstream, saving, save, cancel }) {
      return h('form',{className:'vacp-card vacp-form',onSubmit:event=>{
        event.preventDefault()
        const form=event.currentTarget
        const data=Object.fromEntries(new FormData(form))
        form.elements.upstreamKey.value=''
        void save({action:'save',id:upstream.id,...data,clearUpstreamAuth:data.clearUpstreamAuth==='on'})
      }},h('fieldset',{disabled:saving},
        h('label',{className:'vacp-field'},'平台 Key 名称',
          h(Input,{className:'vacp-text-input',required:true,name:'label',defaultValue:upstream.label,maxLength:80,placeholder:'例如：生产环境'})),
        h('label',{className:'vacp-field'},'平台 Base URL',
          h(Input,{className:'vacp-text-input',required:true,name:'baseUrl',defaultValue:upstream.baseUrl,maxLength:1000,
            type:'url',autoComplete:'off',placeholder:'https://api.example.com/v1'})),
        h('label',{className:'vacp-field'},'平台 API Key',
          h(Input,{className:'vacp-text-input',type:'password',autoComplete:'new-password',name:'upstreamKey',maxLength:4096,
            placeholder:upstream.id?'同源地址留空保留原 Key':'无需认证或使用 URL Basic 认证时可留空'})),
        upstream.id && h('label',null,h('input',{type:'checkbox',name:'clearUpstreamAuth'}),' 移除现有 Key / Basic 认证'),
        h('p',{className:'vacp-muted'},upstream.modelCount?'修改后将同时影响绑定的 '+upstream.modelCount+' 个模型。'
          :'由 VACP 服务端加密保存凭据。同一工作空间的多个模型可共用此 Key。'),
        h('div',{className:'vacp-card-actions'},
          h(Button,{variant:'primary',type:'submit'},upstream.id?'保存更改':'保存并拉取模型'),
          h(Button,{type:'button',onClick:cancel},'取消'))))
    }

    function WorkspaceModels({ workspaces, navigation, syncing, refresh, updated }) {
      const [selected,setSelected]=useState('')
      const [saving,setSaving]=useState(false)
      const workspace=workspaces.find(item=>item.id===selected)??workspaces[0]
      if (!workspace) return h('p',{className:'vacp-card vacp-muted'},'此账号暂时没有可用的工作空间。')
      return h('section',{className:'vacp-resource-list','aria-label':'工作空间模型'},
        h('div',{className:'vacp-section-heading'},
          h('h2',null,'模型网关'),
          h(Button,{size:'sm',disabled:saving||syncing,onClick:refresh},'同步模型')),
        h('label',{className:'vacp-field'},'工作空间',
          h('select',{value:workspace.id,disabled:saving,onChange:event=>setSelected(event.target.value)},
            workspaces.map(item=>h('option',{key:item.id,value:item.id},item.name)))),
        h(WorkspaceGateway,{key:workspace.id,workspace,navigation,saving,setSaving,syncing,updated}))
    }

    function WorkspaceGateway({ workspace, navigation, saving, setSaving, syncing, updated }) {
      const canManage=['owner','admin'].includes(workspace.role)
      const url='/api/vacp-plugin/models?workspace='+encodeURIComponent(workspace.id)
      const [tab,setTab]=useState('models')
      const [upstreams,setUpstreams]=useState()
      const [revision,refresh]=useState(0)
      const [editor,setEditor]=useState(null)
      const [removing,setRemoving]=useState('')
      const [source,setSource]=useState('')
      const [error,setError]=useState('')
      const [notice,setNotice]=useState('')
      const [loadError,setLoadError]=useState('')
      const upstream=upstreams?.find(item=>item.id===source)
      const platformFor=new Map()
      if (canManage) for (const item of upstreams??[]) {
        for (const alias of item.aliases??[]) platformFor.set(alias,item.label)
      }
      useEffect(()=>{
        if (!canManage) return
        const controller=new AbortController()
        setLoadError('')
        request('GET',undefined,controller.signal,url).then(result=>{
          if (!controller.signal.aborted) setUpstreams(result.upstreams)
        }).catch(cause=>{if (!controller.signal.aborted)setLoadError(cause.message)})
        return ()=>controller.abort()
      },[url,canManage,revision,workspace])
      function open(next,id='') {
        setTab(next);setSource(id);setError('');setNotice('');setRemoving('');setEditor(null)
      }
      async function save(body) {
        setSaving(true);setError('');setNotice('')
        try {
          const result=await request('POST',body,undefined,url)
          if (body.models) {
            if (result.workspaces) updated(result)
            open('models')
            setNotice(result.message??('已添加 '+result.count+' 个模型。'))
          } else if (body.action==='remove') {
            setUpstreams(items=>items.filter(item=>item.id!==body.id))
            open('keys')
          } else {
            setUpstreams(items=>[...(items??[]).filter(item=>item.id!==result.id),{...editor,...result}])
            open(body.id?'keys':'models',body.id?'':result.id)
            setNotice('平台 Key 已保存。')
          }
          refresh(n=>n+1)
        } catch(cause){setError(cause.message)} finally {setSaving(false)}
      }
      const active=canManage?tab:'models'
      return h(Fragment,null,
        canManage && h('nav',{className:'vacp-gateway-tabs','aria-label':'模型网关'},
          [['models','模型'],['keys','平台 Key']].map(([id,label])=>h('button',{key:id,type:'button',
            'aria-pressed':active===id,disabled:saving,onClick:()=>{if(active!==id)open(id)}},label))),
        canManage && loadError && h('div',{role:'alert',className:'vacp-notice'},loadError,' ',
          h(Button,{size:'sm',onClick:()=>refresh(n=>n+1)},'重试')),
        error && h('p',{className:'vacp-notice',role:'alert'},error),
        notice && h('p',{className:'vacp-muted',role:'status'},notice),
        active==='keys' ? (editor
          ? h(UpstreamEditor,{upstream:editor,saving,save,cancel:()=>open('keys')})
          : h(Fragment,null,
            h('div',{className:'vacp-section-heading'},h('strong',null,'平台连接'),
              h(Button,{variant:'primary',disabled:saving,onClick:()=>{open('keys');setEditor({})}},'添加平台 Key')),
            upstreams?.length===0 && h('p',{className:'vacp-muted'},'保存平台地址和 Key 后，即可按需拉取模型。'),
            upstreams?.map(item=>h('div',{key:item.id,className:'vacp-card vacp-resource-list'},
              h('div',null,h('strong',null,item.label),h('p',{className:'vacp-muted'},item.baseUrl+' · 已绑定 '+item.modelCount+' 个模型')),
              removing===item.id ? h('div',{className:'vacp-card-actions'},'删除此平台 Key？',
                h(Button,{disabled:saving,onClick:()=>save({action:'remove',id:item.id})},'确认删除'),
                h(Button,{disabled:saving,onClick:()=>setRemoving('')},'取消'))
              : h('div',{className:'vacp-card-actions'},
                h(Button,{variant:'outline',disabled:saving,onClick:()=>open('models',item.id)},'拉取模型'),
                h(Button,{disabled:saving,onClick:()=>{open('keys');setEditor(item)}},'编辑'),
                h(Button,{disabled:saving||item.modelCount>0,title:item.modelCount?'请先在 Web 更换所有绑定模型的平台 Key':undefined,
                  onClick:()=>setRemoving(item.id)},'删除'))))))
          : canManage && upstream ? h(Fragment,null,
            h('label',{className:'vacp-field'},'平台 Key',
              h('select',{value:source,disabled:saving,onChange:e=>open('models',e.target.value)},
                upstreams.map(item=>h('option',{key:item.id,value:item.id},item.label+' · '+item.baseUrl)))),
            h(ModelPicker,{key:source,url,upstream,saving,save,cancel:()=>open('models')}))
          : h(Fragment,null,
            h(PagedResourceList,{label:'工作空间模型',items:workspace.models,
              renderItem:model=>h('li',{key:model},h('strong',{className:'vacp-workspace-name'},model),
                platformFor.has(model) && h('small',{className:'vacp-muted'},'平台 Key · '+platformFor.get(model)))},
              h('p',{className:'vacp-muted'},canManage?'当前工作空间还没有启用的模型。':'当前工作空间还没有启用的模型，请联系空间管理员添加。')),
            h('div',{className:'vacp-resource-toolbar'},
              canManage && h(Button,{variant:'primary',disabled:syncing||(!upstreams&&!loadError),
                onClick:()=>{if (upstreams?.length) open('models',upstreams[0].id)
                  else {open('keys');setEditor({})}}},upstreams?.length===0?'添加平台 Key':'添加网关模型'),
              workspace.models.length>0 && h(Button,{variant:'outline',onClick:()=>navigation.startSession()},'新建 DSH 会话'))))
    }

    function codeProblem(value, submitting) {
      const compact=value.replace(/[\s-]/g,'')
      if (/^(?:dsh|android):|#authorize\?/i.test(compact) || /^[a-f0-9]{64}$/i.test(compact))
        return '这是授权请求，请粘贴到 Web 的「Agent → 客户端授权」。确认授权后，再把网页生成的一次性授权码粘贴到这里。'
      if (submitting && /^[a-f0-9]{8}$/i.test(compact))
        return '8 位识别码仅用于核对。请在 Web 确认授权后复制一次性授权码。'
      if ((submitting || compact.length>=20) && !/^[a-f0-9]{20}$/i.test(compact))
        return '一次性授权码共 5 组，每组 4 位。请从 Web 确认授权后的页面完整复制。'
      return ''
    }

    function AuthorizationCodeFields({ address, field, setMessage }) {
      const [proof,setProof] = useState()
      const [error,setError] = useState('')
      const [copyStatus,setCopyStatus] = useState('')
      const requestField=useRef(null)
      useEffect(()=>{
        let active=true
        async function prepare() {
          const service=new URL(address)
          if (!['http:','https:'].includes(service.protocol) || service.username || service.password ||
              service.pathname!=='/' || service.search || service.hash) throw new Error('请先填写完整的 VACP 服务地址。')
          const bytes=crypto.getRandomValues(new Uint8Array(32))
          const verifier=btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
          const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))
          const challenge=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')
          const request='dsh:'+challenge
          service.hash='authorize?'+new URLSearchParams({request})
          if(active)setProof({verifier,request,challenge,url:service.href})
        }
        void prepare().catch(e=>{if(active)setError(e.message || '无法生成授权请求。')})
        return ()=>{active=false}
      },[address])
      if (!proof) return h('p',{role:'status'},error || '正在准备授权请求…')
      async function copyRequest() {
        try {
          await navigator.clipboard.writeText(proof.request)
          setCopyStatus('已复制，请粘贴到 Web 的「Agent → 客户端授权」。')
        } catch {
          requestField.current?.select()
          setCopyStatus('已选中完整请求，请手动复制到 Web。')
        }
      }
      return h('div',{className:'vacp-code-login'},
        h('label',{className:'vacp-field'},h('span',null,'1. 将授权请求复制到 Web'),
          h('textarea',{ref:requestField,readOnly:true,rows:2,spellCheck:false,value:proof.request,
            'aria-label':'授权请求',onFocus:e=>e.target.select()})),
        h('div',{className:'vacp-resource-toolbar'},
          h(Button,{type:'button',variant:'outline',onClick:copyRequest},'复制授权请求'),
          h('a',{href:proof.url,target:'_blank',rel:'noopener noreferrer'},'打开已填好请求的授权页 ↗')),
        copyStatus && h('small',{role:'status',className:'vacp-muted'},copyStatus),
        h('div',{className:'vacp-code-confirm'},h('strong',null,'2. 在 Web 确认授权'),
          h('p',{className:'vacp-muted'},'在同一服务的「Agent → 客户端授权」粘贴请求，核对识别码 ',
            h('code',null,proof.challenge.slice(0,8).toUpperCase()),' 后，点击「同意授权并生成授权码」。')),
        h('input',{type:'hidden',name:'verifier',value:proof.verifier}),
        field('3. 粘贴 Web 生成的一次性授权码',{name:'code',autoComplete:'one-time-code',spellCheck:false,
          placeholder:'共 5 组，每组 4 位，可带连字符',onChange:e=>setMessage(codeProblem(e.target.value,false))}))
    }

    function RouteSelect({value,onChange}) {
      return h('label',{className:'vacp-field'},h('span',null,'连接方式'),
        h('select',{name:'routeMode',value:value??'auto',onChange:e=>onChange(e.target.value)},
          h('option',{value:'auto'},'自动选路'),h('option',{value:'proxy'},'仅代理')),
        h('small',null,value==='proxy'?'必须通过 DSH 配置的代理连接。':'优先使用 DSH 的网络设置，握手失败时尝试直连。'))
    }

    function SignedOutUpdate({origin,pin,routeMode,version,build}) {
      const [busy,setBusy]=useState(false)
      const [message,setMessage]=useState('')
      async function check() {
        setBusy(true)
        try {
          const {release}=await request('POST',{address:origin,fingerprint:pin,routeMode},undefined,'/api/vacp-plugin/release-preview')
          setMessage(!release?'该服务尚未发布配对插件。':release.build>build
            ? '有新版本 · 构建 '+release.build+'。可在网页版获取安装链接。'
            : '服务器构建 '+release.build+'，当前无需更新。')
        } catch(error){setMessage(error.message)} finally {setBusy(false)}
      }
      return h('section',{className:'vacp-card vacp-resource-list','aria-label':'版本更新'},
        h('h2',null,'版本更新'),h('p',null,'VACP DSH 插件 '+version+' · 构建 '+build),
        h('div',{className:'vacp-card-actions'},
          h(Button,{disabled:busy || !origin,onClick:()=>void check()},busy?'正在检测…':'检测更新'),
          origin && h('a',{href:origin+'/#plugin-market',target:'_blank',rel:'noopener noreferrer'},'在网页版获取安装链接 ↗')),
        message && h('p',{role:'status'},message))
    }

    function AgentTags({workspaces}) {
      const [workspace,setWorkspace]=useState(workspaces[0]?.id??'')
      const [data,setData]=useState(null)
      const [tagIds,setTagIds]=useState([])
      const [busy,setBusy]=useState(false)
      const [error,setError]=useState('')
      const [revision,refresh]=useState(0)
      const selected=workspaces.find(item=>item.id===workspace)?.id??workspaces[0]?.id
      const url=path+'/agent-tags?workspace='+encodeURIComponent(selected??'')
      useEffect(()=>{
        if(!selected)return
        const abort=new AbortController()
        setData(null);setError('')
        request('GET',undefined,abort.signal,url).then(result=>{
          if(!abort.signal.aborted){setTagIds(result.tagIds);setData({workspace:selected,...result})}
        }).catch(cause=>{if(!abort.signal.aborted)setError(cause.message)})
        return ()=>abort.abort()
      },[selected,url,revision])
      async function save() {
        setBusy(true);setError('')
        try {
          const result=await request('PUT',{tagIds},undefined,url)
          setTagIds(result.tagIds);setData({workspace:selected,...result})
        } catch(cause){setError(cause.message)}
        finally{setBusy(false)}
      }
      const current=data?.workspace===selected ? data : null
      return h('section',{className:'vacp-card vacp-resource-list','aria-label':'设备标签'},
        h('h2',{className:'vacp-chat-heading'},'设备标签'),
        h('p',{className:'vacp-muted'},'为此 DSH 实例选择工作空间标签。标签由管理员在 Web 的 Agent 页面维护。'),
        selected && h('label',{className:'vacp-field'},h('span',null,'VACP 工作空间'),
          h('select',{value:selected,disabled:busy,onChange:event=>setWorkspace(event.target.value)},
            workspaces.map(item=>h('option',{key:item.id,value:item.id},item.name)))),
        current && (current.tags.length ? h('div',{className:'vacp-chat-choices',role:'group','aria-label':'选择标签'},
          current.tags.map(tag=>h('button',{key:tag.id,type:'button',className:'vacp-chat-scope',
            'aria-pressed':tagIds.includes(tag.id),disabled:busy || (tagIds.length>=12 && !tagIds.includes(tag.id)),
            onClick:()=>setTagIds(previous=>previous.includes(tag.id)?previous.filter(id=>id!==tag.id):[...previous,tag.id])},
          h('span',{className:'vacp-tag-dot',style:{backgroundColor:tag.color},'aria-hidden':true}),tag.name)))
          : h('p',{className:'vacp-muted'},'当前工作空间暂无标签。')),
        !current && !error && h('p',{className:'vacp-muted'},selected?'正在读取标签…':'暂无可用工作空间。'),
        selected && h('div',{className:'vacp-resource-toolbar'},
          current?.tags.length>0 && h(Button,{variant:'outline',disabled:busy ||
            (tagIds.length===current.tagIds.length && tagIds.every(id=>current.tagIds.includes(id))),onClick:()=>void save()},'保存标签'),
          h(Button,{variant:'ghost',disabled:busy,onClick:()=>refresh(n=>n+1)},'刷新标签')),
        error && h('p',{role:'alert',className:'vacp-notice'},error))
    }

    function ConsoleSwitch() {
      const enabled = useSyncExternalStore(observeConsole, () => consoleEnabled)
      const [error, setError] = useState('')
      function toggle(event) {
        const next = event.target.checked
        try { localStorage.setItem(consolePreference, next ? '1' : '0') }
        catch { setError('无法保存本机偏好，请检查 DSH 存储权限。'); return }
        setError('')
        consoleEnabled = next
        resetConsole()
      }
      return h(Fragment, null,
        h('label', { className:'vacp-startup-row' },
          h('span', null, h('strong', null, 'VACP-Console'),
            h('small', { className:'vacp-muted' }, browser
              ? '在侧栏显示控制台，使用当前插件账号和加密连接免登录。切换账号或退出时关闭。'
              : '需要支持内置浏览器的 DSH 桌面版。')),
          h('input', { type:'checkbox', role:'switch', 'aria-label':'VACP-Console', className:'vacp-chat-switch',
            checked:enabled, disabled:!browser, onChange:toggle })),
        error && h('div', { role:'alert', className:'vacp-notice' }, error))
    }

    function ConsoleIcon() {
      return h('svg', { width:16, height:16, viewBox:'0 0 16 16', fill:'none', stroke:'currentColor',
        strokeWidth:1.35, 'aria-hidden':true },
        h('rect', { x:1.5, y:2, width:13, height:12, rx:2.25 }), h('path', { d:'M2 5.5h12M6 6v8' }))
    }

    // DSH owns guest security policy. Attach the reserved blank document first, then navigate.
    function ConsoleGuest({ target, onFailure }) {
      const mount = useRef(null)
      const [loading, setLoading] = useState(true)
      useEffect(() => {
        const lifetime = new AbortController()
        const { signal } = lifetime
        let lease, guest, bridge
        let origin=target.origin
        const search=target.sso?consoleSearch+'&sso=1':consoleSearch
        const closeBridge=()=>{if(bridge) void request('POST',{close:bridge.origin},undefined,path+'/console').catch(()=>{})}
        const release = id => void browser.release(id).catch(() => {})
        const fail = message => { if (!signal.aborted) onFailure(message) }
        const timeout = setTimeout(() => fail('打开控制台超时，请检查 Web 服务和网络。'), 20000)
        function rememberPage(url) {
          // Keep the previous page while authorizing. Never retain an authorization request or setup URL.
          if (url.origin !== origin || url.pathname !== '/' || url.search !== search) return
          if (consolePages.has(url.hash.slice(1))) {
            lastConsolePage = { partition:target.partition, hash:url.hash }
          } else if (!url.hash) lastConsolePage = undefined
        }
        async function open() {
          if (target.sso) {
            try {
              bridge=await request('POST',{address:target.origin,email:target.email},signal,path+'/console')
            } catch(error) {return fail(error.message)}
            if (signal.aborted) return closeBridge()
            if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(bridge.origin) || !/^[\w-]{43}$/.test(bridge.launch))
              return fail('免登录控制台连接无效。')
            origin=bridge.origin
          }
          const reservation = await browser.acquire(target.partition)
          if (signal.aborted) return release(reservation.lease)
          lease = reservation.lease
          guest = document.createElement('webview')
          guest.setAttribute('name', lease)
          guest.setAttribute('partition', reservation.partition)
          guest.setAttribute('src', 'about:blank#' + lease)
          guest.setAttribute('aria-label', 'VACP Web 控制台')
          guest.addEventListener('dom-ready', () => {
            const hash = lastConsolePage?.partition === target.partition ? lastConsolePage.hash : ''
            const options=bridge?{extraHeaders:'X-VACP-Launch: '+bridge.launch+'\r\n'}:{}
            void guest.loadURL(origin + '/' + search + hash,options).catch(error => {
              if (error?.code !== 'ERR_ABORTED') fail('无法加载控制台，请检查服务地址和网络。')
            })
          }, { once:true, signal })
          guest.addEventListener('did-navigate', event => {
            if (event.url === 'about:blank#' + lease) return
            if (!URL.canParse(event.url) || new URL(event.url).origin !== origin) {
              fail('页面已离开当前 VACP 服务，请检查服务地址。')
            } else if (event.httpResponseCode >= 400) {
              fail('Web 控制台返回 HTTP ' + event.httpResponseCode + '。')
            } else {
              clearTimeout(timeout)
              rememberPage(new URL(event.url))
              setLoading(false)
            }
          }, { signal })
          guest.addEventListener('did-navigate-in-page', event => {
            if (event.isMainFrame && URL.canParse(event.url)) rememberPage(new URL(event.url))
          }, { signal })
          guest.addEventListener('did-fail-load', event => {
            if (event.isMainFrame && event.errorCode !== -3) fail('控制台加载失败，请检查 Web 服务和网络。')
          }, { signal })
          guest.addEventListener('render-process-gone', () => fail('控制台已停止响应，请重新加载。'), { signal })
          mount.current.append(guest)
        }
        void open().catch(() => fail('无法启动 DSH 内置浏览器，请检查桌面版是否支持。'))
        return () => {
          clearTimeout(timeout)
          lifetime.abort()
          guest?.remove()
          closeBridge()
          if (lease) release(lease)
        }
      }, [target, onFailure])
      return h('div', { className:'vacp-console-guest', ref:mount },
        loading && h('div', { role:'status', className:'vacp-console-state' }, '正在打开 Web 控制台…'))
    }

    function BackToConversation({ layout }) {
      return h(Button, { type:'button', variant:'ghost', size:'sm', onClick:() => layout.selectPanel(null) },
        h('span', { 'aria-hidden':true }, '←'), '返回会话')
    }

    function ConsolePanel({ layout }) {
      const session = useSyncExternalStore(observeConsole, () => consoleSession)
      const [revision, refresh] = useState(0)
      const [target, setTarget] = useState(null)
      const [error, setError] = useState('')
      const [confirmed, confirm] = useState('')
      useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        setError('')
        setTarget(null)
        if (!consoleEnabled) return
        request('GET', undefined, signal).then(({ account }) => {
          if (signal.aborted) return
          if (!account) return setError('请先在 VACP 中选择服务并登录。')
          const url = new URL(account.address)
          if (!['http:', 'https:'].includes(url.protocol) || url.origin !== account.address) {
            return setError('当前服务地址无效，请在 VACP 设置中检查。')
          }
          const insecure = url.protocol === 'http:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)
          const sso=account.consoleReady===true
          setTarget({ session, origin:url.origin, insecure:insecure && !sso, sso, email:account.email,
            legacy:account.consoleReady===false,
            partition:JSON.stringify([consoleId, session, url.origin, account.email]) })
        }).catch(err => { if (!signal.aborted) setError(err.message) })
        return () => controller.abort()
      }, [session, revision])
      const current = target?.session === session ? target : null
      const warning = current?.insecure && confirmed !== current.partition
      return h('section', { className:'vacp-console', 'aria-label':'VACP-Console' },
        h('header', null, h(BackToConversation, { layout }), h(ConsoleIcon), h('strong', null, 'VACP-Console'),
          h('span', { className:'vacp-muted', title:current?.origin }, current?.origin),
          h(Button, { variant:'ghost', onClick:() => refresh(n => n+1) }, '重新加载'),
          h(Button, { variant:'outline', onClick:() => layout.selectPanel(panelId) }, 'VACP 设置')),
        error ? h('div', { className:'vacp-console-state', role:'alert' }, error)
        : !current ? h('div', { className:'vacp-console-state', role:'status' }, '正在读取当前服务…')
        : current.legacy && confirmed!==current.partition ? h('div',{className:'vacp-console-state'},
          h('strong',null,'当前登录尚未授权免登录'),
          h('span',null,'请确认服务端已更新，再到 VACP 设置中退出并重新登录一次。'),
          !current.insecure && h(Button,{variant:'outline',onClick:()=>confirm(current.partition)},'使用网页登录'))
        : warning ? h('div', { className:'vacp-console-state' },
          h('strong', null, '此服务通过 HTTP 打开网页'),
          h('span', null, 'Web 登录不经过插件加密通道，账号和密码可能以明文传输。建议使用 HTTPS。'),
          h(Button, { variant:'outline', onClick:() => confirm(current.partition) }, '继续打开'))
        : h(ConsoleGuest, { target:current, onFailure:setError }))
    }

    function installConsole(ctx) {
      let removeMenu, removePanel
      function remove() {
        removeMenu?.()
        removePanel?.()
        removeMenu = removePanel = undefined
      }
      function sync() {
        if (consoleEnabled && !removeMenu) {
          removePanel = ctx.slots.inject('main', () => ctx.slots.register({
            name:'main', key:consoleId,
          }, () => h(ConsolePanel, { layout:ctx.layout })))
          removeMenu = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name:'sidebar.panellist', id:consoleId, order:20.5, label:'VACP-Console',
          }, ConsoleIcon))
        } else if (!consoleEnabled && removeMenu) {
          if (ctx.layout.panelInfo.getSnapshot().activePanelId === consoleId) ctx.layout.selectPanel(panelId)
          remove()
        }
      }
      sync()
      const unsubscribe = observeConsole(sync)
      return () => { unsubscribe(); remove() }
    }

    function LocalCodex() {
      const [revision,refresh]=useState(0)
      const [info,setInfo]=useState(null)
      useEffect(()=>{
        const abort=new AbortController()
        request('GET',undefined,abort.signal,'/api/vacp-plugin/local-codex')
          .then(data=>{if (!abort.signal.aborted) setInfo(data)})
          .catch(()=>{if (!abort.signal.aborted) setInfo({status:'unknown'})})
        return ()=>abort.abort()
      },[revision])
      const description=!info?'正在检测本机 Codex…'
        :info.status==='missing'?'未找到 Codex CLI。请安装 Codex 并重启 DSH。'
        :info.status==='ready'?'已登录 · 支持只读命令行调用。检测不会发送任务。'
        :info.status==='unknown'?'无法读取 Codex 版本，请检查本机执行权限。'
        :info.auth==='signed-out'?'尚未登录，请在终端运行 codex login。'
        :info.auth==='unknown'?'登录状态未知，请在终端运行 codex login status。'
        :'无法确认只读调用能力，请检查 codex exec --help 或更新 CLI。'
      return h('div',{className:'vacp-startup-row'},
        h('span',null,h('strong',null,'本机 Codex',info?.version?' · '+info.version:''),
          h('small',{className:'vacp-muted',role:'status'},description),
          h('small',{className:'vacp-muted'},'内置技能 codex-plan · 在对话中说「用 codex-plan 规划并施工」。选择模型并检测通过后，再确认是否由 Codex 终审。')),
        h(Button,{variant:'outline',disabled:!info,onClick:()=>{setInfo(null);refresh(n=>n+1)}},info?'重新检测':'检测中…'))
    }

    function DesktopSettings() {
      const url='/api/vacp-plugin/desktop-startup'
      const [state,setState]=useState(null)
      const [busy,setBusy]=useState(true)
      const [error,setError]=useState('')
      const [retry,setRetry]=useState(0)
      useEffect(()=>{
        const abort=new AbortController()
        setBusy(true);setError('')
        request('GET',undefined,abort.signal,url).then(data=>{if(!abort.signal.aborted)setState(data)})
          .catch(err=>{if(!abort.signal.aborted)setError(err.message)})
          .finally(()=>{if(!abort.signal.aborted)setBusy(false)})
        return ()=>abort.abort()
      },[retry])
      async function change(enabled) {
        setBusy(true);setError('')
        const previous=state
        setState({...state,enabled})
        try {setState(await request('POST',{enabled},undefined,url))}
        catch(err){setState(previous);setError(err.message)} finally {setBusy(false)}
      }
      return h('section',{className:'vacp-card vacp-resource-list','aria-label':'本机配置'},
        h(ConsoleSwitch),
        h(LocalCodex),
        h('label',{className:'vacp-startup-row'},
          h('span',null,h('strong',null,'开机自启'),h('small',{className:'vacp-muted'},
            state?.supported?'登录系统时启动此实例 · '+state.label
            :state?'仅支持有可用启动入口的 Windows、macOS DSH 桌面版。':busy?'正在读取系统设置…':'')),
          h('input',{type:'checkbox',role:'switch',checked:state?.enabled??false,disabled:busy||!state?.supported,
            onChange:e=>void change(e.target.checked)})),
        error && h('div',{role:'alert',className:'vacp-notice'},error,' ',h(Button,{disabled:busy,onClick:()=>setRetry(n=>n+1)},'重新读取')))
    }

    function AccountMenu({ section, select, updateAvailable }) {
      const resources = [
        ['models', '模型网关', ui.IconLayersOutlineRegular],
        ['skills', '技能仓库', ui.IconSkillOutlineRegular],
        ['mcps', 'MCP 仓库', ui.IconApiOutlineRegular],
        ['plugins', '插件仓库', ui.IconPluginPinwheelOutlineRegular],
      ]
      const device = [
        ['conversations', 'Chat / Team 授权', ui.IconShieldOutlineRegular],
        ['settings', '本机配置', ui.IconSettingsOutlineRegular],
        ['update', '版本更新', ui.IconRefreshOutlineRegular],
      ]
      function group(title, items) {
        return h('div', { className:'vacp-menu-group', role:'group', 'aria-label':title },
          h('h2', null, title),
          h('div', { className:'vacp-menu-items' }, items.map(([id, label, Icon]) =>
            h('button', { key:id, type:'button', 'aria-pressed':section===id, onClick:()=>select(id) },
              Icon && h(Icon, { size:17, 'aria-hidden':true }),
              id==='conversations' ? h(Fragment, null,
                h('span', { className:'vacp-full-label' }, label),
                h('span', { className:'vacp-short-label', title:label }, '协作授权')) : label,
              id==='update' && updateAvailable && h('span', { className:'vacp-update-dot', role:'img', 'aria-label':'有新版', title:'有新版' })))))
      }
      return h('nav', { className:'vacp-menu', 'aria-label':'VACP 资源' },
        group('空间与资源', resources), group('设备与接入', device))
    }

    function AccountPage({ layout, navigation }) {
      const [state, setState] = useState()
      const [busy, setBusy] = useState(true)
      const [message, setMessage] = useState('')
      const [section, setSection] = useState('models')
      const [updateAvailable, setUpdateAvailable] = useState(false)
      const [address, setAddress] = useState()
      const [loginAlias,setLoginAlias]=useState()
      const [loginRoute,setLoginRoute]=useState()
      const [loginMode,setLoginMode] = useState('password')

      const [editor,setEditor]=useState(null)
      const [importText,setImportText]=useState(null)
      const [removing,setRemoving]=useState(null)
      const [serviceError,setServiceError]=useState('')
      const [pin,setPin]=useState('')
      const [revision,refreshServices]=useState(0)
      const [services,setServices]=useState([])
      const [servicesOpen,setServicesOpen]=useState()
      useEffect(()=>{
        const controller=new AbortController()
        request('GET',undefined,controller.signal,path+'/services')
          .then(data=>setServices(data.services)).catch(error=>{if(!controller.signal.aborted)setServiceError(error.message)})
        return ()=>controller.abort()
      },[state,revision])

      async function switchService(target) {
        setBusy(true)
        try {
          await request('POST',{address:target},undefined,path+'/services')
          resetConsole()
          setAddress(target ?? '')
          setLoginAlias(undefined)
          setLoginRoute(undefined)
          setPin(services.find(service=>service.address===target)?.fingerprint || '')
          setSection('models')
          setServicesOpen(undefined)
          setUpdateAvailable(false)
          setState(undefined)
          load()
        } catch(error) { setBusy(false);setMessage(error.message) }
      }

      async function manageService(body) {
        setBusy(true)
        setServiceError('')
        try {
          await request('POST',body,undefined,path+'/services')
          if (body.action!=='rename' && address===body.original) {
            setLoginAlias(undefined)
            setLoginRoute(undefined)
            setAddress(body.action==='save'?body.address:'')
            setPin(body.action==='save'?body.fingerprint:'')
          }
          setRemoving(null)
          setEditor(null)
          refreshServices(value=>value+1)
          if (editor?.current) load()
        } catch(error) {setServiceError(error.message)} finally {setBusy(false)}
      }

      function importService() {
        try {
          const config=JSON.parse(importText)
          if (![1,2].includes(config?.v) || typeof config.name!=='string' || typeof config.origin!=='string' ||
              (config.fingerprint!==undefined && typeof config.fingerprint!=='string')) throw new Error()
          const address=new URL(config.origin).origin
          const existing=services.find(service=>service.address===address)
          if (existing?.current) {
            setServiceError('此服务已连接。使用「编辑别名」更改名称，或在当前账号中更新证书指纹。')
            return
          }
          setEditor({original:existing?.address,
            name:existing?.alias || config.name,address:config.origin,fingerprint:config.fingerprint || '',routeMode:existing?.routeMode??'auto'})
          setImportText(null)
          setServiceError('')
        } catch {setServiceError('请粘贴有效的 VACP v1 或 v2 配对 JSON。')}
      }

      function load(signal) {
        setBusy(true)
        setMessage('')
        void request('GET', undefined, signal).then(data => {
          setState(data)
          setMessage(data.message ?? '')
        }).catch(error => {
          if (!signal?.aborted) setMessage(error.message)
        }).finally(() => { if (!signal?.aborted) setBusy(false) })
      }

      useEffect(() => {
        const controller = new AbortController()
        load(controller.signal)
        return () => controller.abort()
      }, [])

      async function change(method, body) {
        setBusy(true)
        setMessage('')
        try {
          const data = await request(method, body)
          resetConsole()
          setState(data)
          setMessage(data.message ?? '')
          setUpdateAvailable(false)
          setSection('models')
          setServicesOpen(undefined)
        }
        catch (error) { setMessage(error.message) }
        finally { setBusy(false) }
      }

      const messageView = message && h('p', { className: 'vacp-notice', role: 'status' }, message)
      const field = (label, props) => h('label', { className: 'vacp-field' },
        h('span', null, label), h(Input, { className:'vacp-text-input', required: true, ...props }))
      const account = state?.account
      const offline = state?.connection?.reachable === false
      const expanded = servicesOpen ?? (!account || offline)
      const currentService = services.find(service => service.current)
      const missing = state?.missingRemoteServices ?? []
      const serviceNames = {sessionController:'会话控制',modelController:'模型管理',workspaceRegistry:'工作区管理',fileUploads:'文件上传'}
      const unavailable = account && !state.remoteConversations && h('section',{className:'vacp-card',role:'status'},
        h('h2',{className:'vacp-chat-heading'},'Chat / Team 授权暂不可用'),
        missing.length ? h(Fragment,null,
          h('p',null,'DSH 尚未提供以下服务，无法加载工作区授权。'),
          h('ul',null,...missing.map(name=>h('li',{key:name},serviceNames[name]+' ',h('code',null,name)))))
          : h('p',null,'DSH 的远程会话组件尚未就绪。'),
        h('p',{className:'vacp-muted'},'请等待 DSH 启动完成后重新检测。若仍不可用，请更新 DSH 主程序，彻底退出并重新打开。问题持续时，请查看 DSH 诊断报告中的插件加载错误。'),
        h(Button,{variant:'outline',disabled:busy,onClick:()=>load()},busy?'正在检测…':'重新检测'))

      let content
      if (!state) {
        content = h('div', { className: 'vacp-card vacp-account-state' }, messageView,
          busy ? h('p', { role: 'status' }, '正在读取登录状态…')
            : h(Button, { variant: 'outline', onClick: () => load() }, '重试'))
      } else if (account) {
        content = h('div', { className: 'vacp-account' },
          h(AccountMenu, { section, select:setSection, updateAvailable }),
          h('div', { className:'vacp-view' },
            section === 'settings' ? h(Fragment,null,h('h2',null,'本机配置'),h(DesktopSettings),
              state.remoteConversations && h(ConversationSharing,{workspaces:state.workspaces,configOnly:true}),
              h(AgentTags,{key:account.address,workspaces:state.workspaces}))
              : section === 'models' ? h(WorkspaceModels, { workspaces: state.workspaces, navigation,
                syncing: busy, refresh: () => load(), updated: setState })
              : section === 'conversations' ? unavailable || h(ConversationSharing, { workspaces: state.workspaces, instanceId: state.instanceId })
              : section !== 'update' && h(WorkspaceResources, { workspaces: state.workspaces, kind: section }),
            h('div', { hidden: section !== 'update' },
              h(PluginUpdate, { workspaces: state.workspaces, address: account.address, onAvailable: setUpdateAvailable }))))
      } else {
        const loginAddress = address ?? state.presetAddressForLogin ?? state.presetAddress ?? ''
        const serviceOrigin = /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(loginAddress) && URL.canParse(loginAddress)
          ? new URL(loginAddress).origin : undefined
        const usePreset = !!serviceOrigin && serviceOrigin === state.presetAddress
        const routeMode=loginRoute??services.find(service=>service.address===serviceOrigin)?.routeMode??'auto'
        content = h('form', { className: 'vacp-card vacp-form', onSubmit(event) {
          event.preventDefault()
          const form = event.currentTarget
          const data = new FormData(form)
          if (loginAlias===undefined) data.delete('name')
          if (loginMode==='code') {
            if (!data.has('verifier')) {setMessage('请等待授权请求生成。');return}
            const code=data.get('code')??''
            const problem=codeProblem(code,true)
            if (problem) {setMessage(problem);form.elements.code.select();return}
            data.set('code',code.replace(/[\s-]/g,'').toUpperCase())
          }
          if (form.elements.password) form.elements.password.value = ''
          void change('POST', Object.fromEntries(data))
        } },
        h('p',{className:'vacp-muted'},'服务器连接 · 尚未登录验证'),
        h('fieldset', { disabled: busy },
          field('服务地址', { name: 'address', type: 'url', value: loginAddress, onChange: event => {setAddress(event.target.value);setPin('');setLoginAlias(undefined);setLoginRoute(undefined)},
            placeholder: 'http://vacp.example.com:5777', autoComplete: 'url' }),
          h('small',{className:'vacp-muted'},'支持 HTTP 和 HTTPS。DSH 会核对证书指纹，通过加密通道连接。'),
          field('服务商别名（可选）',{name:'name',value:loginAlias??services.find(s=>s.address===serviceOrigin)?.alias??'',
            required:false,maxLength:48,placeholder:'例如：正式环境',onChange:e=>setLoginAlias(e.target.value)}),
          h(RouteSelect,{value:routeMode,onChange:setLoginRoute}),
          usePreset ? h('details', {key:'preset-pin'}, h('summary',null,'已使用下载来源预置的证书指纹'),
              field('手动指定证书 SHA-256 指纹', {name:'fingerprint', value:pin,onChange:e=>setPin(e.target.value), required:false, maxLength:110, autoComplete:'off',
                spellCheck:false, placeholder:'换证后可填写已核对的新指纹'}))
            : h(Fragment, {key:serviceOrigin ?? 'manual'},
              field('证书 SHA-256 指纹', { name: 'fingerprint', value:pin,onChange:e=>setPin(e.target.value), maxLength:110,
                placeholder: '粘贴目标 VACP 的证书指纹', autoComplete:'off', spellCheck:false }),
              serviceOrigin && h('a', {href:serviceOrigin+'/#plugin-market', target:'_blank', rel:'noopener noreferrer'},
                '在目标 VACP 的「插件 → VACP 发布」查看证书 ↗')),
          h('div',{className:'vacp-resources-nav',role:'group','aria-label':'登录方式'},
            ...[['password','账号密码'],['code','授权码登录']].map(([value,label])=>h(Button,{
              key:value,type:'button',variant:loginMode===value?'outline':'ghost','aria-pressed':loginMode===value,
              onClick:()=>{setLoginMode(value);setMessage('')},
            },label))),
          loginMode==='code' ? h(AuthorizationCodeFields,{key:loginAddress,address:loginAddress,field,setMessage}) : h(Fragment,null,
            field('邮箱', { name: 'email', type: 'email', placeholder: 'name@example.com', autoComplete: 'username' }),
            field('密码', { name: 'password', type: 'password', autoComplete: 'current-password' })),
          messageView,
          browser && h('small',{className:'vacp-muted'},'开启 VACP-Console 后，可在此设备以当前账号免登录访问控制台，包含已有管理权限。'),
          h(Button, { variant: 'primary', type: 'submit' }, busy ? '正在登录…' : '登录 VACP')))
        content=h(Fragment,null,h('nav',{className:'vacp-resources-nav','aria-label':'本机 VACP'},
          ...[['models','登录'],['settings','本机配置']].map(([id,label])=>h(Button,{key:id,
            variant:section===id?'outline':'ghost','aria-pressed':section===id,onClick:()=>setSection(id)},label))),
          section==='settings'?h(DesktopSettings):h(Fragment,null,content,h(SignedOutUpdate,{key:[serviceOrigin,pin,routeMode].join('|'),origin:serviceOrigin,
            pin,routeMode,version:state.pluginVersion,build:state.pluginBuild})))
      }

      return h('section', { className: layout ? 'vacp-page vacp-page-panel' : 'vacp-page' },
        h('div', { className: 'vacp-content' + (account ? ' vacp-signed-in' : '') },
          layout && h('div', null, h(BackToConversation, { layout })),
          h('header', { className: 'vacp-header', 'aria-label':'当前账号' },
            h('span', { className: 'vacp-mark', 'aria-hidden': true }, h(IconLinkOutlineRegular, { size: 24 })),
            h('div', { className:'vacp-identity' },
              h('div', { className:'vacp-title' },
                h('h1', null, 'VACP 账号'),
                account && h('span', { className:'vacp-status' + (offline ? ' vacp-offline' : ''), role:'status',
                  title:account.encrypted && !offline ? '已启用指纹校验加密' : undefined },
                  offline ? '无法连接' : state.connection ? '已连接' : '已登录')),
              state && h('p', { className: 'vacp-muted', title:account?.address }, account
                ? [account.email, currentService?.name || account.address].join(' · ')
                : '登录后管理工作空间资源和本机接入。')),
            state && h('button', { type:'button', className:'vacp-service-toggle', 'aria-expanded':expanded,
              onClick:()=>setServicesOpen(!expanded) }, account ? '服务与连接' : '服务端配置',
              ui.IconChevronDownOutlineRegular && h(ui.IconChevronDownOutlineRegular,{size:15,'aria-hidden':true}))),
          account && messageView,
          account && state.needsModelCatalog && h(DesktopUpdateNotice),
          !expanded && serviceError && h('p',{className:'vacp-notice',role:'alert'},serviceError),
          state && expanded && h('section',{className:'vacp-card vacp-services','aria-label':'服务端配置'},
            h('div',{className:'vacp-section-heading'},
              h('h2',{className:'vacp-chat-heading'},'服务端配置'),
              account && h(Button, { variant:'outline', size:'sm', disabled:busy, onClick:()=>change('DELETE') }, '退出 VACP')),
            ...services.map(service=>h('div',{key:service.address,className:'vacp-service-row'},
              h('div',null,
                h('strong',null,service.name+(service.current?' · 当前服务':'')),
                h('small',{className:'vacp-muted'},[service.address,!service.current && service.email].filter(Boolean).join(' · '))),
              h('div',{className:'vacp-card-actions'},
                !service.current && h(Button,{disabled:busy,onClick:()=>switchService(service.address)},service.authenticated?'切换':'去登录'),
                h(Button,{disabled:busy,onClick:()=>{setServiceError('');setImportText(null);setRemoving(null);setEditor({...service,name:service.alias??service.name,original:service.address})}},'编辑'),
                !service.current && h(Button,{disabled:busy,onClick:()=>{setEditor(null);setImportText(null);setServiceError('');setRemoving(service.address)}},'删除')),
              removing===service.address && h('div',{className:'vacp-card-actions'},h('span',null,'从本机删除此配置及保存的登录信息？'),
                h(Button,{disabled:busy,onClick:()=>manageService({action:'remove',original:service.address})},'确认删除'),
                h(Button,{disabled:busy,onClick:()=>setRemoving(null)},'取消')))),
            h('div',{className:'vacp-card-actions vacp-service-actions'},
              h(Button,{disabled:busy,onClick:()=>{setEditor(null);setRemoving(null);setServiceError('');setImportText('')}},'导入配对配置'),
              h(Button,{disabled:busy,onClick:()=>{setImportText(null);setRemoving(null);setServiceError('');setEditor({name:'',address:'',fingerprint:''})}},'添加服务'),
              state.account && h(Button,{disabled:busy,onClick:()=>switchService(null)},'连接其他服务端')),
            importText!==null && h('div',{className:'vacp-field'},
              h('textarea',{'aria-label':'配对配置 JSON',rows:4,maxLength:2048,value:importText,onChange:e=>setImportText(e.target.value)}),
              h('div',{className:'vacp-card-actions'},
                h(Button,{onClick:importService},'核对配置'),h(Button,{onClick:()=>setImportText(null)},'取消'))),
            editor && h('form',{className:'vacp-form',onSubmit:e=>{e.preventDefault();void manageService(editor.current
              ? {action:'rename',original:editor.original,name:editor.name,routeMode:editor.routeMode} : {...editor,action:'save'})}},
              field('服务商别名（可选）',{value:editor.name,maxLength:48,required:false,placeholder:'例如：正式环境',onChange:e=>setEditor({...editor,name:e.target.value})}),
              h('small',null,'模型按「服务商别名 · 工作空间」分组。此别名也会显示在该服务的 Web 和 App 设备列表中。'),
              h(RouteSelect,{value:editor.routeMode,onChange:routeMode=>setEditor({...editor,routeMode})}),
              !editor.current && h(Fragment,null,...[['address','服务地址',512],['fingerprint','DSH 加密入口 SHA-256 指纹',110]].map(([key,label,maxLength])=>
                field(label,{key,value:editor[key],maxLength,required:key==='address',onChange:e=>setEditor({...editor,[key]:e.target.value})})),
                h('small',null,'支持 HTTP 和 HTTPS。请核对 DSH 入口指纹，更换地址或指纹后需要重新登录。')),
              h('div',{className:'vacp-card-actions'},
                h(Button,{type:'submit',disabled:busy},'保存配置'),
                h(Button,{type:'button',disabled:busy,onClick:()=>setEditor(null)},'取消'))),
            serviceError && h('p',{className:'vacp-notice',role:'alert'},serviceError),
            account && state.connection && h('div',{className:'vacp-connection-body'},
              h('div',{className:'vacp-section-heading'},
                h('h2',{className:'vacp-chat-heading'},'服务器连接'),
                h(Button,{variant:'outline',size:'sm',disabled:busy,onClick:()=>load()},'刷新连接信息')),
              !currentService && h('p',null,'服务地址：'+account.address),
              h('p',null,'通信方式：'+(account.encrypted?'TLS · 固定证书指纹':account.address.startsWith('https:')?'HTTPS':'HTTP')),
              h('p',null,'Chat 通道：'+(state.connection.channels?.total ? state.connection.channels.online+' / '+state.connection.channels.total+' 在线' : '未建立')),
              h('p',null,'实例识别号：'+state.instanceId),
              h('p',null,'最近检查：'+new Date(state.connection.checkedAt).toLocaleTimeString())),
            account && h('details',{className:'vacp-connection',open:offline},
              h('summary',null,'更新证书指纹'),
              h('form', {className:'vacp-form',onSubmit(event){
                event.preventDefault()
                void change('PUT',Object.fromEntries(new FormData(event.currentTarget)))
              }}, h('fieldset',{disabled:busy},
                field('证书 SHA-256 指纹',{name:'fingerprint',placeholder:'填写管理员提供的新指纹',autoComplete:'off'}),
                h(Button,{type:'submit',variant:'outline'},'更新证书指纹'))))),
          content))
    }

    return {
      name: 'vacp-account-ui',
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(installAccountStyle)
        if (desktopUpdate) ctx.effect(desktopUpdate.start, 'VACP Desktop update status')
        ctx.inject(['sessions'], scope => {
          scope.on('command/executed', (sessionId, name, result) => {
            if (name !== 'vacp' || !result.text) return
            const session = scope.sessions.scope(sessionId)
            session?.get('conversation')?.input.for(session).notify(result.kind === 'error' ? 'error' : 'info', result.text)
          })
        })
        ctx.inject(['commandUi', 'layout'], scope => {
          scope.effect(() => scope.commandUi.register({
            name: 'vacp-panel',
            description: () => '打开 VACP 账号与工作空间资源面板',
            available: () => true,
            ui: { kind: 'action', run: () => scope.layout.selectPanel(panelId) },
          }), 'VACP account command')
        })
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: panelId,
          order: 40,
          label: () => 'VACP 账号',
        }, () => h(AccountPage, { navigation: ctx.uiWorkspace })))
        ctx.inject(['layout'], scope => {
          scope.slots.inject('main', () => scope.slots.register({
            name: 'main', key: panelId,
          }, () => h(AccountPage, { layout: scope.layout, navigation: scope.uiWorkspace })))
          scope.slots.inject('sidebar.panellist', () => scope.slots.register({
            name: 'sidebar.panellist', id: panelId, order: 20, label: 'VACP',
          }, () => h(IconLinkOutlineRegular, { size: 16, 'aria-hidden': true })))
          scope.effect(() => installConsole(scope), 'VACP Console sidebar')
        })
      },
    }
    function installAccountStyle() {
      const style = document.createElement('style')
      style.dataset.pluginCss = '@vacp/dsh-vacp/vacp-account.css'
      style.textContent = `
        .vacp-console { display:flex; flex-direction:column; height:100%; min-height:0; min-width:0;
          color:var(--dsw-alias-label-primary); font-size:14px; }
        .vacp-console > header { display:flex; flex-wrap:wrap; align-items:center; gap:10px; padding:10px 16px;
          border-bottom:1px solid var(--dsw-alias-border-l2); flex:none; }
        .vacp-console > header > span { flex:1; min-width:0; font-size:12px; white-space:nowrap;
          text-overflow:ellipsis; overflow:hidden; }
        .vacp-console-guest { position:relative; flex:1; min-height:0; }
        .vacp-console-guest webview { display:flex; width:100%; height:100%; }
        .vacp-console-state { margin:auto; display:flex; flex-direction:column; gap:14px; text-align:center;
          align-items:center; max-width:440px; padding:24px; line-height:1.6; }
        .vacp-console-guest > .vacp-console-state { position:absolute; inset:0; justify-content:center; pointer-events:none; }
        .vacp-page {
          --vacp-field-height: 38px;
          --vacp-card-gap: clamp(12px, 3vw, 20px);
          --vacp-accent: var(--dsw-alias-state-business-primary);
          color: var(--dsw-alias-label-primary);
          font-size: 14px;
          line-height: 1.5;
          min-width: 0;
        }
        .vacp-page-panel {
          height: 100%;
          box-sizing: border-box;
          overflow: auto;
          padding: clamp(18px, 4%, 44px);
        }
        .vacp-content {
          container: vacp / inline-size; display: grid; grid-template-columns: minmax(0, 1fr);
          gap: var(--vacp-card-gap); max-width: 680px; margin-inline: auto;
        }
        .vacp-signed-in { max-width: 960px; }
        .vacp-header {
          display: flex; align-items: center; gap: 12px; padding-bottom: var(--vacp-card-gap);
          border-bottom: 1px solid var(--dsw-alias-border-l2);
        }
        .vacp-mark {
          display: grid; place-items: center; flex: 0 0 42px; height: 42px;
          border-radius: 12px; color: var(--vacp-accent);
          background: color-mix(in srgb, currentColor 11%, transparent);
        }
        .vacp-identity { min-width: 0; flex: 1; display: grid; gap: 4px; font-size: 13px; }
        .vacp-title { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; }
        .vacp-header h1 { margin: 0; font-size: 21px; line-height: 1.25; font-weight: 650; }
        .vacp-title .vacp-status {
          display: inline-flex; align-items: center; gap: 6px;
          color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 62%, var(--dsw-alias-label-primary));
        }
        .vacp-title .vacp-status::before, .vacp-update-dot {
          content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor;
        }
        .vacp-title .vacp-status:not(.vacp-offline)::before { background: var(--dsw-alias-state-success-primary); }
        .vacp-title .vacp-offline { color: var(--dsw-alias-state-error-primary); }
        .vacp-content p { margin: 0; }
        .vacp-muted { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
        .vacp-card {
          box-sizing: border-box; min-width: 0; padding: clamp(14px, 3vw, 20px);
          border: 1px solid var(--dsw-alias-border-l2); border-radius: 16px;
          background: var(--dsw-alias-bg-layer-1);
        }
        .vacp-account-state { display: grid; justify-items: start; gap: 12px; }
        .vacp-account-state .vacp-notice { justify-self: stretch; }
        .vacp-desktop-update {
          display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px;
          border-radius:12px; padding:14px 16px; font-size:13px; line-height:1.55;
          background:color-mix(in srgb, var(--vacp-accent) 6%, transparent);
        }
        .vacp-desktop-update p { margin:3px 0 0; }
        .vacp-desktop-update label { display:inline-flex; gap:8px; align-items:center; cursor:pointer; margin-top:8px; }
        .vacp-form { display: grid; gap: 12px; width: 100%; max-width: 492px; }
        .vacp-services { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
        .vacp-service-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; overflow-wrap: anywhere; }
        .vacp-service-row > div:first-child { display: grid; gap: 3px; flex: 1 1 220px; min-width: 0; }
        .vacp-service-row > .vacp-card-actions + .vacp-card-actions { flex-basis: 100%; }
        .vacp-service-row + .vacp-service-row, .vacp-service-actions, .vacp-connection-body, .vacp-connection {
          padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2);
        }
        .vacp-card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
        .vacp-connection summary { cursor: pointer; font-weight: 550; }
        .vacp-connection .vacp-form { margin-top: 12px; }
        .vacp-connection-body { display: grid; gap: 6px; overflow-wrap: anywhere; }
        .vacp-connection-body p { color: var(--dsw-alias-label-secondary); font-size: 13px; user-select: text; }
        .vacp-form fieldset { display: grid; gap: 16px; min-width: 0; padding: 0; margin: 0; border: 0; }
        .vacp-code-login { display: grid; min-width: 0; gap: 10px; }
        .vacp-code-login .vacp-resource-toolbar { align-items: center; }
        .vacp-code-login .vacp-field > textarea { font: 13px/1.5 ui-monospace, monospace; overflow-wrap: anywhere; }
        .vacp-code-confirm { margin-block: 5px; }
        .vacp-code-confirm p { margin: 5px 0 0; }
        .vacp-code-confirm code { font-weight: 600; color: var(--dsw-alias-label-primary); user-select: all; }
        @container vacp (max-width: 394px) { .vacp-code-login .vacp-field > textarea { height: 78px; } }
        .vacp-field { display: grid; gap: 7px; min-width: 0; font-weight: 550; }
        .vacp-page .vacp-text-input, .vacp-page select, .vacp-field > textarea {
          box-sizing: border-box; width: 100%; min-width: 0;
          min-height: var(--vacp-field-height); font-weight: 400;
        }
        .vacp-page select, .vacp-field > textarea {
          padding: 7px 10px; border: 0.5px solid var(--dsw-alias-border-l4);
          border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1);
          color: var(--dsw-alias-label-primary); font: inherit; font-weight: 400;
        }
        .vacp-page select { cursor: pointer; }
        .vacp-page select:disabled { cursor: default; opacity: .6; }
        .vacp-field > textarea { resize: vertical; }
        .vacp-page select:focus-visible, .vacp-field > textarea:focus-visible {
          outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px;
        }
        @supports (appearance: base-select) and selector(::picker(select)) {
          .vacp-page select, .vacp-page select::picker(select) { appearance: base-select; }
          .vacp-page select::picker-icon { color: var(--dsw-alias-label-secondary); }
          .vacp-page select::picker(select) {
            margin-block: 4px; max-height: min(280px, 45vh); padding: 4px;
            border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
            background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
          }
          .vacp-page select option {
            min-width: 0; overflow-wrap: anywhere; padding: 7px 9px;
            border-radius: var(--dsw-radius-md);
          }
          .vacp-page select option:is(:hover, :focus-visible, :checked) {
            background: var(--dsw-alias-interactive-bg-hover);
          }
        }
        .vacp-form button { justify-self: start; min-width: 110px; }
        .vacp-notice {
          margin: 0; padding: 10px 12px; border-radius: 8px; color: var(--dsw-alias-state-error-primary);
          background: color-mix(in srgb, currentColor 8%, transparent);
        }
        .vacp-account {
          display: grid; grid-template-columns: 184px minmax(0, 1fr); align-items: start; gap: clamp(20px, 3cqi, 32px);
        }
        .vacp-menu {
          display: grid; gap: 22px; padding-inline-end: 16px;
          border-inline-end: 1px solid var(--dsw-alias-border-l2);
        }
        .vacp-menu h2 {
          margin: 0 0 6px; padding-inline: 10px; font-size: 12px; line-height: 22px;
          font-weight: 550; color: var(--dsw-alias-label-secondary);
        }
        .vacp-menu-items { display: grid; gap: 4px; }
        .vacp-menu button, .vacp-service-toggle {
          display: flex; align-items: center; gap: 9px; min-width: 0; padding: 8px 10px;
          background: transparent; color: inherit; font: inherit; border: 0; border-radius: 8px; cursor: pointer;
        }
        .vacp-menu button { position: relative; text-align: start; }
        .vacp-menu svg { flex: none; }
        .vacp-menu button:hover, .vacp-service-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }
        .vacp-menu button[aria-pressed=true], .vacp-service-toggle[aria-expanded=true] {
          background: color-mix(in srgb, var(--vacp-accent) 10%, transparent);
          color: color-mix(in srgb, var(--vacp-accent) 80%, var(--dsw-alias-label-primary)); font-weight: 600;
        }
        .vacp-menu button:focus-visible, .vacp-service-toggle:focus-visible {
          outline: 2px solid var(--vacp-accent); outline-offset: 1px;
        }
        .vacp-update-dot { position: absolute; inset-inline-end: 9px; top: 9px; color: var(--vacp-accent); }
        .vacp-short-label { display: none; }
        .vacp-service-toggle { flex: none; border: 1px solid var(--dsw-alias-border-l2); font-size: 13px; gap: 6px; }
        .vacp-service-toggle[aria-expanded=true] svg { transform: rotate(180deg); }
        .vacp-view, .vacp-resource-list {
          display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; overflow-wrap: anywhere;
        }
        .vacp-view h2 { margin: 0; font-size: 17px; font-weight: 600; }
        .vacp-view .vacp-chat-heading { font-size: 15px; }
        .vacp-view .vacp-muted { font-size: 13px; }
        .vacp-gateway-tabs { display:flex; gap:20px; border-bottom:1px solid var(--dsw-alias-border-l2); }
        .vacp-gateway-tabs button {
          padding:6px 2px 9px; background:none; color:var(--dsw-alias-label-secondary);
          border:0; border-bottom:2px solid transparent; font:inherit; cursor:pointer;
        }
        .vacp-gateway-tabs button[aria-pressed=true] { color:var(--vacp-accent); border-color:currentColor; font-weight:600; }
        .vacp-model-options {
          max-height:230px; overflow:auto; border:1px solid var(--dsw-alias-border-l2); border-radius:10px;
        }
        .vacp-model-options label { display:flex; align-items:center; gap:8px; padding:8px 10px; cursor:pointer; }
        .vacp-model-options label:hover { background:var(--dsw-alias-interactive-bg-hover); }
        .vacp-model-options input { flex:none; accent-color:var(--vacp-accent); }
        @container vacp (max-width: 659px) {
          .vacp-account { grid-template-columns: minmax(0, 1fr); gap: 16px; }
          .vacp-menu {
            padding: 0 0 14px; border-inline-end: none; border-bottom: 1px solid var(--dsw-alias-border-l2); gap: 12px;
          }
          .vacp-menu h2 { padding: 0; margin-bottom: 4px; }
          .vacp-menu-items { grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
          .vacp-menu button { justify-content: center; gap: 6px; padding: 8px 2px; font-size: 13px; }
          .vacp-full-label { display: none; }
          .vacp-short-label { display: inline; }
        }
        @container vacp (max-width: 449px) {
          .vacp-menu button { flex-direction: column; gap: 4px; font-size: 12px; }
          .vacp-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; }
          .vacp-mark { display: none; }
          .vacp-header h1 { font-size: 18px; }
          .vacp-identity { display: contents; font-size: 12px; }
          .vacp-identity p { grid-column: 1 / -1; }
          .vacp-service-toggle { grid-area: 1 / 2; padding: 7px; font-size: 12px; }
        }
        @container vacp (max-width: 279px) {
          .vacp-menu-items { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .vacp-header { grid-template-columns: minmax(0, 1fr); }
          .vacp-service-toggle { grid-area: auto; justify-self: start; }
        }
        .vacp-resources-nav { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
        .vacp-instance { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .vacp-instance code { overflow-wrap: anywhere; user-select: text; }
        .vacp-chat-scopes { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr)); gap: 10px; }
        .vacp-chat-scope {
          display: grid; gap: 4px; text-align: start; padding: 11px 13px; min-width: 0;
          border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
          background: var(--dsw-alias-bg-layer-1); color: inherit; font: inherit; cursor: pointer;
        }
        .vacp-chat-scope[aria-pressed="true"] {
          border-color: var(--dsw-alias-state-business-primary);
          background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, var(--dsw-alias-bg-layer-1));
        }
        .vacp-chat-scope:disabled { cursor: default; opacity: .62; }
        .vacp-chat-scope span, .vacp-chat-creation .vacp-muted { font-size: 12px; }
        .vacp-chat-creation {
          display: flex; align-items: center; justify-content: space-between; gap: 12px;
          padding: 12px 13px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
        }
        .vacp-chat-creation > span:first-child { display: grid; gap: 4px; }
        .vacp-chat-workspace { border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; }
        .vacp-chat-workspace summary { padding: 14px; cursor: pointer; }
        .vacp-chat-workspace summary span { float: inline-end; margin-inline-start: 12px; }
        .vacp-chat-workspace-settings { display: grid; gap: 8px; padding: 0 12px 12px; }
        .vacp-chat-choice { display:grid; gap:7px; padding:12px 13px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; }
        .vacp-chat-choice .vacp-muted { font-size:12px; }
        .vacp-grant-options { display:flex; width:min(100%,330px); isolation:isolate; gap:2px; }
        .vacp-grant-options button {
          --tip:clamp(6px,2vw,11px);
          flex:1; min-width:0; min-height:34px; padding:6px var(--tip); border:0; border-radius:0;
          background:color-mix(in srgb,currentColor 7%,var(--dsw-alias-bg-layer-1)); color:inherit;
          font:inherit; font-size:13px; line-height:1.35; cursor:pointer; position:relative;
          clip-path:polygon(0 0,calc(100% - var(--tip)) 0,100% 50%,calc(100% - var(--tip)) 100%,0 100%,var(--tip) 50%);
        }
        .vacp-grant-options button:first-child { clip-path:polygon(0 0,calc(100% - var(--tip)) 0,100% 50%,calc(100% - var(--tip)) 100%,0 100%); }
        .vacp-grant-options button + button { margin-left:calc(-1 * var(--tip)); }
        .vacp-grant-options button:hover:not(:disabled) { background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,var(--dsw-alias-bg-layer-1)); }
        .vacp-grant-options button[aria-pressed=true], .vacp-grant-options button[aria-pressed=true]:hover:not(:disabled) {
          background:var(--dsw-alias-state-business-primary,#1769df); color:white; font-weight:600;
        }
        .vacp-grant-options button:focus-visible { text-decoration:underline 2px; text-underline-offset:3px; }
        .vacp-grant-options button:disabled { opacity:.6; cursor:default; }
        .vacp-chat-choices { display:flex; flex-wrap:wrap; gap:6px; }
        .vacp-chat-choices .vacp-chat-scope { display:inline-flex; align-items:center; justify-content:space-between; gap:10px; padding:6px 10px; white-space:nowrap; }
        .vacp-chat-choices .vacp-chat-scope span { font-size:16px; line-height:1; }
        .vacp-tag-dot { width:9px; height:9px; border-radius:50%; flex:none; }
        .vacp-chat-switch {
          appearance: none; display: grid; align-items: center; flex: none; width: 36px; height: 21px; margin: 0;
          padding: 2px; border: 1px solid var(--dsw-alias-border-l4); border-radius: 20px;
          background: var(--dsw-alias-bg-layer-1); box-sizing: border-box; cursor: pointer;
        }
        .vacp-chat-switch::before {
          content: ''; display: block; width: 14px; height: 14px; border-radius: 50%;
          background: var(--dsw-alias-label-secondary);
        }
        .vacp-chat-switch:checked { background: var(--dsw-alias-state-business-primary); }
        .vacp-chat-switch:checked::before { justify-self: end; background: #fff; }
        .vacp-chat-switch:disabled { cursor: default; opacity: .6; }
        .vacp-chat-scope:focus-visible, .vacp-chat-switch:focus-visible {
          outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px;
        }
        .vacp-share-confirm { max-width: min(28rem, 86vw); padding: 20px; border: 1px solid var(--dsw-alias-divider-primary, #999);
          border-radius: 12px; background: var(--dsw-alias-background-primary, Canvas); color: var(--dsw-alias-label-primary, CanvasText); }
        .vacp-share-confirm::backdrop { background: rgb(0 0 0 / 35%); }
        .vacp-share-confirm h2 { margin-block-start: 0; font-size: 1.1rem; }
        .vacp-share-confirm p { line-height: 1.55; }
        .vacp-share-confirm .vacp-resource-toolbar { justify-content: flex-end; }
        .vacp-chat-heading { margin: 0; font-size: 15px; font-weight: 650; }
        .vacp-resource-toolbar { display: flex; align-items: end; gap: 10px; flex-wrap: wrap; }
        .vacp-resource-toolbar label { flex: 1 0 160px; }
        .vacp-section-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
        .vacp-status { color: var(--dsw-alias-state-success-primary); font-size: 12px; font-weight: 600; }
        .vacp-startup-row { display:flex; align-items:center; justify-content:space-between; gap:16px; cursor:pointer; }
        .vacp-startup-row small { display:block; margin-top:4px; }
        .vacp-startup-row input:not(.vacp-chat-switch) { width:18px; height:18px; flex:none; }
        .vacp-workspaces {
          list-style: none; margin: 0; padding: 0;
          border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; overflow: hidden;
        }
        .vacp-workspaces li { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px; min-width: 0; }
        .vacp-workspaces li + li { border-top: 1px solid var(--dsw-alias-border-l2); }
        .vacp-pagination { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; font-size: 12px; }
        .vacp-pagination > div { display: flex; gap: 6px; }
        .vacp-workspace-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
        .vacp-workspace-name p { margin: 4px 0 0; font-size: 12px; }
        .vacp-role { flex: none; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      `
      document.head.appendChild(style)
      return () => style.remove()
    }
  },
})
