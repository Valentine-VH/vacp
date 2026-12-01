window.__ModuleLoader__.load({
  id: '@vacp/dsh-vacp',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useState } = require('react')
    const { Button, Input, IconLinkOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')
    const path = '/api/vacp-plugin/account'
    const panelId = 'vacp-account'

    async function request(method, body, signal, url = path) {
      const options = {
        method, signal,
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
      if (!response) throw new Error('无法连接 DSH 插件，请重试。')
      const data = await response.json().catch(() => null)
      if (!response.ok || !data) throw new Error(data?.message ?? '无法访问 VACP 插件。')
      return data
    }

    const authLabels = { none: '无需认证', bearer: 'Bearer 认证', header: '自定义 Header 认证' }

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

    function LocalWorkspaceResources({workspaces}) {
      const [groups,setGroups]=useState([])
      const [group,setGroup]=useState('')
      const [error,setError]=useState('')
      useEffect(()=>{
        const abort=new AbortController()
        request('GET',undefined,abort.signal,'/api/vacp-plugin/local-resources').then(data=>{
          if(!abort.signal.aborted){setGroups(data.groups);setGroup(data.groups[0]?.id??'')}
        }).catch(e=>{if(!abort.signal.aborted)setError(e.message)})
        return ()=>abort.abort()
      },[])
      return h('section',{className:'vacp-resource-list'},h('h2',null,'工作区默认资源'),
        h('label',{className:'vacp-field'},'DSH 工作区',h('select',{value:group,onChange:e=>setGroup(e.target.value)},
          ...groups.map(g=>h('option',{value:g.id,key:g.id},g.title)))),
        error && h('p',{role:'alert'},error),
        group && h(BindingForm,{key:group,group,workspaces}))
    }

    function BindingForm({group,workspaces}) {
      const url='/api/vacp-plugin/local-resources'
      const [binding,set]=useState(null)
      const [catalog,setCatalog]=useState(null)
      const [busy,setBusy]=useState(false)
      const [message,notice]=useState('')
      useEffect(()=>{
        const abort=new AbortController()
        request('GET',undefined,abort.signal,url+'?group='+encodeURIComponent(group)).then(data=>{
          if(!abort.signal.aborted)set(data.binding??{workspace:'',skillIds:[],mcpIds:[]})
        }).catch(e=>{if(!abort.signal.aborted)notice(e.message)})
        return ()=>abort.abort()
      },[group])
      useEffect(()=>{
        setCatalog(null)
        if(!binding?.workspace)return
        const abort=new AbortController()
        request('GET',undefined,abort.signal,'/api/vacp-plugin/resources?workspace='+encodeURIComponent(binding.workspace)).then(data=>{
          if(!abort.signal.aborted)setCatalog(data)
        }).catch(e=>{if(!abort.signal.aborted)notice(e.message)})
        return ()=>abort.abort()
      },[binding?.workspace])
      async function save(){
        setBusy(true)
        try{await request('PUT',{...binding,group,workspace:binding.workspace||null},undefined,url);notice('已保存')}
        catch(e){notice(e.message)}finally{setBusy(false)}
      }
      function choices(label,key,rows){
        return h('fieldset',{disabled:busy},h('legend',null,label),...rows.map(r=>h('label',{key:r.id},
          h('input',{type:'checkbox',checked:binding[key].includes(r.id),onChange:e=>{
            const checked=e.target.checked
            set(old=>({...old,[key]:checked?[...old[key],r.id]:old[key].filter(id=>id!==r.id)}));notice('')
          }}),r.name,r.version?' · '+r.version:'')))
      }
      return h(Fragment,null,binding && h('label',{className:'vacp-field'},'VACP 工作空间',
        h('select',{value:binding.workspace,disabled:busy,onChange:e=>{setCatalog(null);set({workspace:e.target.value,skillIds:[],mcpIds:[]});notice('')}},
          h('option',{value:''},'未绑定'),...workspaces.map(w=>h('option',{key:w.id,value:w.id},w.name)))),
        catalog && choices('默认 Skill','skillIds',catalog.skills.filter(r=>r.installed)),
        catalog && choices('默认 MCP','mcpIds',catalog.mcps),
        h(Button,{disabled:busy||!binding||(binding.workspace&&!catalog),onClick:save},'保存绑定'),
        message && h('p',{role:'status'},message))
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

      async function downloadRelease(plugin) {
        const key = workspaceId + '/' + plugin.id + '/' + plugin.host
        setDownload({ key, pending: true })
        try {
          const query = new URLSearchParams({ workspace: workspaceId, github: plugin.id,
            host: plugin.host, sha256: plugin.release.sha256 })
          const result = await savePlugin('/api/vacp-plugin/repository?' + query, plugin.release)
          setDownload({ key, text: result?.status === 'cancelled' ? '已取消下载。' : '请按 GitHub 发布页中的说明安装。' })
        } catch (error) {
          setDownload({ key, error: error.message })
        }
      }

      if (!workspace) return h('p', { className: 'vacp-card vacp-muted' }, '此账号暂时没有可用的工作空间。')
      const skills = kind === 'skills'
      const repository = kind === 'plugins'
      const visible = active?.repository === repository ? active : null
      const data = visible?.data
      const items = data && (repository ? data : skills ? [...(data.skills ?? []), ...(data.skillDrafts ?? [])] : data.mcps)
      const label = repository ? '插件仓库' : skills ? '技能仓库' : 'MCP 仓库'
      const empty = repository ? '该工作空间暂无第三方插件。' : skills ? '该空间的技能仓库为空。' : '该空间暂无已启用的 MCP 服务。'

      function renderPlugin(plugin) {
        const github = 'https://github.com/' + plugin.fullName.split('/').map(encodeURIComponent).join('/')
        const status = download?.key === workspaceId + '/' + plugin.id + '/' + plugin.host ? download : null
        return h('li', { key: plugin.host + '/' + plugin.id },
          h('div', { className: 'vacp-workspace-name' },
            h('strong', null, plugin.fullName),
            plugin.description && h('p', { className: 'vacp-muted' }, plugin.description),
            plugin.release && h('p', { className: 'vacp-muted' }, plugin.release.tag + ' · ' + plugin.release.filename),
            h('a', { href: github + '/releases', target: '_blank', rel: 'noopener noreferrer' }, '打开 GitHub 手动安装'),
            plugin.release && h(Button, { variant: 'outline', size: 'sm', disabled: download?.pending,
              onClick: () => void downloadRelease(plugin) }, status?.pending ? '下载中…' : '从 VACP 下载'),
            status?.text && h('p', { role: 'status' }, status.text),
            status?.error && h('p', { role: 'alert', className: 'vacp-notice' }, status.error)),
          h('span', { className: 'vacp-role' }, plugin.host === 'dsh' ? 'DSH' : 'OpenCode'))
      }

      function renderResource(item) {
        return h('li', { key: item.id },
          h('div', { className: 'vacp-workspace-name' },
            h('strong', null, item.name),
            skills && h('span', { className: 'vacp-role' }, ' · ' +
              (item.source==='clawhub'?'ClawHub':item.source==='skillhub'?'SkillHub':'自有') +
              (item.version?' · '+item.version:'')),
            skills && item.description && h('p', { className: 'vacp-muted' }, item.description)),
          h('span', { className: 'vacp-role' }, skills ? skillRepositoryStatus(item) : authLabels[item.auth] ?? '已启用'))
      }

      return h('section', { className: 'vacp-resource-list', 'aria-label': label },
        h('div', { className: 'vacp-resource-toolbar' },
          h('label', { className: 'vacp-field' },
            h('span', null, '工作空间'),
            h('select', { value: workspaceId, onChange: event => setSelection(event.target.value) },
              workspaces.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name)))),
          h(Button, { variant: 'outline', disabled: !visible, onClick: () => setRevision(value => value + 1) }, '刷新资源')),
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

      useEffect(() => { onAvailable(Boolean(status?.available && !status.restartRequired)) }, [onAvailable, status])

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
            const installed = await request('POST', { version: status.latest.version, sha256: status.latest.sha256 }, undefined, url)
            setAction({ id, text: installed.restartRequired ? '已安装 ' + installed.installed + '，重启 DSH 后生效。'
              : '已更新至 ' + installed.installed + '。' })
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
          h('p', null, '当前版本 ', h('code', null, status.current)),
          h('p', null, '仓库最新版本 ', status.latest ? h('code', null, status.latest.version) : '暂无版本'),
          status.restartRequired ? h('p', { role: 'status' }, '已安装 ' + status.installed + '，重启 DSH 后生效。')
            : status.available ? h('div', { className: 'vacp-resource-toolbar' },
              h(Button, { variant: 'primary', disabled: message?.busy, onClick: () => void update() },
                message?.busy ? '正在处理…' : status.canInstall ? '更新至 ' + status.latest.version : '下载安装包'))
              : status.latest && h('p', { role: 'status', className: 'vacp-muted' }, '当前没有可用更新。')),
        id && !current && h('p', { role: 'status', className: 'vacp-muted' }, '正在检测版本…'),
        current?.error && h('p', { role: 'alert', className: 'vacp-notice' }, current.error),
        message?.text && !(status?.restartRequired && !message.error) &&
          h('p', { role: message.error ? 'alert' : 'status', className: message.error ? 'vacp-notice' : 'vacp-muted' }, message.text))
    }

    function ConversationSharing({ workspaces, instanceId }) {
      const [selected, setSelected] = useState('')
      const [personal, setPersonal] = useState(false)
      const [result, setResult] = useState()
      const [error, setError] = useState('')
      const [pending, setPending] = useState(false)
      const [copyStatus, setCopyStatus] = useState('')
      const allowed = workspaces.filter(item => item.role !== 'viewer')
      const workspace = allowed.find(item => item.id === selected) ?? allowed[0]
      const id = personal || !workspace ? 'default' : workspace.id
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
      }, [id])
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
          h('strong', null, '允许网页 Chat 新建会话'),
          h('span', { className:'vacp-muted' }, detail)),
        h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch', 'aria-label':label,
          checked, disabled:pending || disabled,
          onChange:event=>void changeGrant('POST',query+'creation='+(event.target.checked?'1':'0')) }))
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
      return h('section', { className: 'vacp-resource-list', 'aria-label': 'Chat 授权' },
        instanceView,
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
          h('h2', { className:'vacp-chat-heading' }, 'DSH 工作区'),
          current.groups.length === 0 && h('p', { className:'vacp-muted' }, '暂无 DSH 工作区。'),
          current.groups.map(group => {
            const title = group.title==='default-workspace' ? '默认工作区' : group.title
            const query = 'group='+encodeURIComponent(group.id)
            return h('details', { key:id+'/'+group.id, className:'vacp-chat-workspace' },
              h('summary', null, h('strong', null, title),
                h('span', { className:group.workspaceShared ? 'vacp-status' : 'vacp-muted' },
                  group.workspaceShared ? '已共享给成员' : group.shared ? '仅本人' : group.sharedElsewhere ? '已共享至其他空间' : '未共享')),
              h('div', { className:'vacp-chat-workspace-settings' },
                h('label', { className:'vacp-chat-creation' },
                  h('span', null, h('strong', null, '共享会话'),
                    h('span', { className:'vacp-muted' }, group.sharedElsewhere
                      ? '请到原 VACP 工作空间撤销共享后再修改。'
                      : group.shared ? '关闭后，此设备的网页 Chat 将失去对此 DSH 工作区的访问。'
                        : '开启后，所选 VACP 工作空间的可操作成员可以访问；成员访问可单独关闭。')),
                  h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch',
                    'aria-label':'共享 DSH 工作区 · '+title, checked:group.shared, disabled:pending || group.sharedElsewhere,
                    onChange:event=>void changeGrant(event.target.checked?'POST':'DELETE',query) })),
                group.shared && h('label', { className:'vacp-chat-creation' },
                  h('span', null, h('strong', null, '共享给工作空间成员'),
                    h('span', { className:'vacp-muted' }, '开启后，成员可访问已有和新增会话。关闭后，仅设备所有者可访问。')),
                  h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch',
                    'aria-label':'共享给工作空间成员 · '+title, checked:group.workspaceShared, disabled:pending,
                    onChange:event=>void changeGrant('POST',query+'&members='+(event.target.checked?'1':'0')) })),
                group.shared && h('label', { className:'vacp-chat-creation' },
                  h('span', null, h('strong', null, '允许成员切换会话权限'),
                    h('span', { className:'vacp-muted' }, group.workspaceShared
                      ? '允许成员在网页 Chat 修改此工作区会话的审核权限，包括确认后启用完全权限。'
                      : '共享给工作空间成员后可开启。')),
                  h('input', { type:'checkbox', role:'switch', className:'vacp-chat-switch',
                    'aria-label':'允许成员切换会话权限 · '+title, checked:group.membersCanChangePermissions===true,
                    disabled:pending || !group.workspaceShared,
                    onChange:event=>void changeGrant('POST',query+'&memberPermissions='+(event.target.checked?'1':'0')) })),
                createSwitch(group.canCreate, !group.shared, '允许网页 Chat 新建会话 · '+title,
                  group.shared ? '网页 Chat 可在此 DSH 工作区新建会话。' : '共享此工作区后可开启。',query+'&')))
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
            createSwitch(current.canCreate, false, '允许网页 Chat 新建未分组会话', '新建的会话仅当前 VACP 账号可访问。'))),
        error && h('p', { role: 'alert', className: 'vacp-notice' }, error))
    }

    function WorkspaceModels({ workspaces, navigation, syncing, refresh, updated }) {
      const [selected, setSelected] = useState('')
      const [editing, setEditing] = useState(false)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const workspace = workspaces.find(item => item.id === selected) ?? workspaces[0]
      if (!workspace) return h('p', { className: 'vacp-card vacp-muted' }, '此账号暂时没有可用的工作空间。')
      const canManage = ['owner', 'admin'].includes(workspace.role)
      async function save(event) {
        event.preventDefault()
        const form = event.currentTarget
        const body = Object.fromEntries(new FormData(form))
        form.elements.upstreamKey.value = ''
        setSaving(true)
        setError('')
        setNotice('')
        try {
          const result = await request('POST', body, undefined,
            '/api/vacp-plugin/models?workspace=' + encodeURIComponent(workspace.id))
          if (result.workspaces) updated(result)
          setEditing(false)
          setNotice(result.message ?? ('已添加 ' + result.alias + '。请在 DSH 模型选择器中选择它。'))
        } catch (error) { setError(error.message) }
        finally { setSaving(false) }
      }
      const modelField = (label, props) => h('label', { className: 'vacp-field' },
        h('span', null, label), h(Input, { required: true, ...props }))
      return h('section', { className: 'vacp-resource-list', 'aria-label': '工作空间模型' },
        h('div', { className: 'vacp-section-heading' },
          h('h2', null, '工作空间模型'),
          h(Button, { variant: 'ghost', size: 'sm', disabled: saving || syncing, onClick: refresh }, '同步模型')),
        h('label', { className: 'vacp-field' },
          h('span', null, '工作空间'),
          h('select', { value: workspace.id, disabled: saving, onChange: event => {
            setSelected(event.target.value); setEditing(false); setNotice(''); setError('')
          } }, workspaces.map(item => h('option', { key: item.id, value: item.id }, item.name)))),
        h('p', { className: 'vacp-muted' }, '从 DSH 模型选择器的「VACP · ' + workspace.name + '」分组使用这些模型，请求经 VACP 网关转发。'),
        h(PagedResourceList, { key: workspace.id, label: '工作空间模型', items: workspace.models,
          renderItem: model => h('li', { key: model }, h('strong', { className: 'vacp-workspace-name' }, model)) },
          h('p', { className: 'vacp-muted' }, canManage ? '当前工作空间还没有启用的模型。' : '当前工作空间还没有启用的模型，请联系空间管理员添加。')),
        h('div', { className: 'vacp-resource-toolbar' },
          canManage && !editing && h(Button, { variant: 'primary', disabled: syncing, onClick: () => { setEditing(true); setNotice('') } }, '添加网关模型'),
          workspace.models.length > 0 && h(Button, { variant: 'outline', disabled: saving, onClick: () => navigation.startSession() }, '新建 DSH 会话')),
        notice && h('p', { role: 'status', className: 'vacp-muted' }, notice),
        error && h('p', { role: 'alert', className: 'vacp-notice' }, error),
        canManage && editing && h('form', { key: workspace.id, className: 'vacp-card vacp-form', onSubmit: save },
          h('fieldset', { disabled: saving },
            modelField('网关模型别名', { name: 'alias', placeholder: 'team-chat', maxLength: 80 }),
            modelField('上游 Base URL', { name: 'baseUrl', type: 'url', placeholder: 'https://api.deepseek.com/v1', maxLength: 1000 }),
            modelField('上游模型名', { name: 'upstreamModel', placeholder: '填写上游提供的模型 ID', maxLength: 200 }),
            modelField('上游 API Key（可选）', { name: 'upstreamKey', type: 'password', required: false, autoComplete: 'new-password', maxLength: 4096 }),
            h('p', { className: 'vacp-muted' }, '支持公网 HTTP / HTTPS 和查询参数。使用 URL Basic 认证时，API Key 留空。'),
            h('div', { className: 'vacp-resource-toolbar' },
              h(Button, { variant: 'primary', type: 'submit' }, saving ? '正在保存…' : '保存到 VACP'),
              h(Button, { variant: 'ghost', type: 'button', onClick: () => { setEditing(false); setError('') } }, '取消')))))
    }

    function AuthorizationCodeFields({ address, field }) {
      const [proof,setProof] = useState()
      const [error,setError] = useState('')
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
      return h(Fragment,null,
        h('a',{href:proof.url,target:'_blank',rel:'noopener noreferrer'},'打开授权页 ↗'),
        h('p',{className:'vacp-muted'},'在网页核对识别码 '+proof.challenge.slice(0,8).toUpperCase()+'，确认后将授权码粘贴到下方。'),
        h('details',null,h('summary',null,'在其他设备授权'),h('p',null,'在同一服务的「Agent → 客户端授权」中粘贴此请求。'),
          h('input',{type:'text',value:proof.request,readOnly:true,'aria-label':'授权请求',onFocus:e=>e.target.select()})),
        h('input',{type:'hidden',name:'verifier',value:proof.verifier}),
        field('一次性授权码',{name:'code',autoComplete:'one-time-code',maxLength:30,placeholder:'粘贴授权页生成的授权码'}))
    }

    function AccountPage({ panel = false, navigation }) {
      const [state, setState] = useState()
      const [busy, setBusy] = useState(true)
      const [message, setMessage] = useState('')
      const [section, setSection] = useState('models')
      const [updateAvailable, setUpdateAvailable] = useState(false)
      const [address, setAddress] = useState()
      const [loginMode,setLoginMode] = useState('password')

      const [editor,setEditor]=useState(null)
      const [importText,setImportText]=useState(null)
      const [removing,setRemoving]=useState(null)
      const [serviceError,setServiceError]=useState('')
      const [pin,setPin]=useState('')
      const [revision,refreshServices]=useState(0)
      const [services,setServices]=useState([])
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
          setAddress(target ?? '')
          setPin(services.find(service=>service.address===target)?.fingerprint || '')
          setSection('models')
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
          if (address===body.original) {
            setAddress(body.action==='save'?body.address:'')
            setPin(body.action==='save'?body.fingerprint:'')
          }
          setRemoving(null)
          setEditor(null)
          refreshServices(value=>value+1)
        } catch(error) {setServiceError(error.message)} finally {setBusy(false)}
      }

      function importService() {
        try {
          const config=JSON.parse(importText)
          if (![1,2].includes(config?.v) || typeof config.name!=='string' || typeof config.origin!=='string' ||
              (config.fingerprint!==undefined && typeof config.fingerprint!=='string')) throw new Error()
          const address=new URL(config.origin).origin
          setEditor({original:services.find(service=>service.address===address)?.address,
            name:config.name,address:config.origin,fingerprint:config.fingerprint || ''})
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
          setState(data)
          setMessage(data.message ?? '')
          setUpdateAvailable(false)
          setSection('models')
        }
        catch (error) { setMessage(error.message) }
        finally { setBusy(false) }
      }

      const messageView = message && h('p', { className: 'vacp-notice', role: 'status' }, message)
      const field = (label, props) => h('label', { className: 'vacp-field' },
        h('span', null, label), h(Input, { required: true, ...props }))

      let content
      if (!state) {
        content = h('div', { className: 'vacp-card' }, messageView,
          busy ? h('p', { role: 'status' }, '正在读取登录状态…')
            : h(Button, { variant: 'outline', onClick: () => load() }, '重试'))
      } else if (state.account) {
        content = h('div', { className: 'vacp-account' },
          h('section', { className: 'vacp-card vacp-session', 'aria-label': '当前账号' },
            h('div', null,
              h('span', { className: 'vacp-status' }, state.connection?.reachable===false?'已保存账号':'已登录'),
              h('p', { className: 'vacp-email' }, state.account.email),
              h('p', { className: 'vacp-muted' }, state.account.address),
              state.account.encrypted && h('p', {className:'vacp-status'},'已启用指纹校验加密')),
            h(Button, { variant: 'outline', disabled: busy, onClick: () => change('DELETE') }, '退出 VACP')),
          state.connection && h('details',{className:'vacp-card'},
            h('summary',null,'服务器连接 · '+(state.connection.reachable?'已连接':'无法连接')),
            h('p',null,'服务地址：'+state.account.address),
            h('p',null,'通信方式：'+(state.account.encrypted?'TLS · 固定证书指纹':state.account.address.startsWith('https:')?'HTTPS':'HTTP')),
            h('p',null,'Chat 通道：'+(state.connection.channels?.total ? state.connection.channels.online+' / '+state.connection.channels.total+' 在线' : '未建立')),
            h('p',null,'实例识别号：'+state.instanceId),
            h('p',null,'最近检查：'+new Date(state.connection.checkedAt).toLocaleTimeString()),
            h(Button,{variant:'outline',disabled:busy,onClick:()=>load()},'刷新连接信息')),
          messageView,
          h('form', {className:'vacp-card vacp-form',onSubmit(event){
            event.preventDefault()
            void change('PUT',Object.fromEntries(new FormData(event.currentTarget)))
          }}, h('fieldset',{disabled:busy},
            field('证书 SHA-256 指纹',{name:'fingerprint',placeholder:'填写管理员提供的新指纹',autoComplete:'off'}),
            h(Button,{type:'submit',variant:'outline'},'更新证书指纹'))),
          h('nav', { className: 'vacp-resources-nav', 'aria-label': 'VACP 资源' },
            [['models', '模型'], ['skills', '技能仓库'], ['mcps', 'MCP 仓库'], ['local', '本地接入'], ['plugins', '插件仓库'],
              ['update', updateAvailable ? '版本更新 · 有新版' : '版本更新'],
              ...(state.remoteConversations ? [['conversations', 'Chat 授权']] : [])].map(([id, label]) =>
              h(Button, { key: id, variant: section === id ? 'outline' : 'ghost',
                'aria-pressed': section === id, onClick: () => setSection(id) }, label))),
          section === 'models' ? h(WorkspaceModels, { workspaces: state.workspaces, navigation,
            syncing: busy, refresh: () => load(), updated: setState })
            : section === 'local' ? h(LocalWorkspaceResources,{workspaces:state.workspaces})
            : section === 'conversations' ? h(ConversationSharing, { workspaces: state.workspaces, instanceId: state.instanceId })
              : section !== 'update' && h(WorkspaceResources, { workspaces: state.workspaces, kind: section }),
          h('div', { hidden: section !== 'update' },
            h(PluginUpdate, { workspaces: state.workspaces, address: state.account.address, onAvailable: setUpdateAvailable })))
      } else {
        const loginAddress = address ?? state.presetAddressForLogin ?? state.presetAddress ?? ''
        const serviceOrigin = /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(loginAddress) && URL.canParse(loginAddress)
          ? new URL(loginAddress).origin : undefined
        const usePreset = !!serviceOrigin && serviceOrigin === state.presetAddress
        content = h('form', { className: 'vacp-card vacp-form', onSubmit(event) {
          event.preventDefault()
          const form = event.currentTarget
          const data = new FormData(form)
          if (loginMode==='code' && !form.elements.verifier) {setMessage('请先打开授权页。');return}
          if (form.elements.password) form.elements.password.value = ''
          void change('POST', Object.fromEntries(data))
        } },
        h('p',{className:'vacp-muted'},'服务器连接 · 尚未登录验证'),
        h('fieldset', { disabled: busy },
          field('服务地址', { name: 'address', type: 'url', value: loginAddress, onChange: event => {setAddress(event.target.value);setPin('')},
            placeholder: 'https://vacp.example.com', autoComplete: 'url' }),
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
          loginMode==='code' ? h(AuthorizationCodeFields,{key:loginAddress,address:loginAddress,field}) : h(Fragment,null,
            field('邮箱', { name: 'email', type: 'email', placeholder: 'name@example.com', autoComplete: 'username' }),
            field('密码', { name: 'password', type: 'password', autoComplete: 'current-password' })),
          messageView,
          h(Button, { variant: 'primary', type: 'submit' }, busy ? '正在登录…' : '登录 VACP')))
      }

      return h('section', { className: panel ? 'vacp-page vacp-page-panel' : 'vacp-page' },
        h('div', { className: 'vacp-content' },
          h('header', { className: 'vacp-header' },
            h('span', { className: 'vacp-mark', 'aria-hidden': true }, h(IconLinkOutlineRegular, { size: 24 })),
            h('div', null,
              h('h1', null, 'VACP 账号'),
              h('p', { className: 'vacp-muted' }, '查看工作空间的模型、Skill 和 MCP。'))),
          state && h('section',{className:'vacp-card vacp-field'},
            h('strong',null,'服务端配置'),
            ...services.map(service=>h('div',{key:service.address,className:'vacp-field'},
              h('strong',null,service.name+(service.current?' · 当前服务':'')),
              h('small',null,[service.address,service.email].filter(Boolean).join(' · ')),
              !service.current && h('div',{className:'vacp-resources-nav'},
                h(Button,{disabled:busy,onClick:()=>switchService(service.address)},service.authenticated?'切换':'去登录'),
                h(Button,{disabled:busy,onClick:()=>{setServiceError('');setImportText(null);setRemoving(null);setEditor({...service,original:service.address})}},'编辑'),
                h(Button,{disabled:busy,onClick:()=>{setEditor(null);setImportText(null);setServiceError('');setRemoving(service.address)}},'删除')),
              removing===service.address && h('div',null,'从本机删除此配置及保存的登录信息？',
                h(Button,{disabled:busy,onClick:()=>manageService({action:'remove',original:service.address})},'确认删除'),
                h(Button,{disabled:busy,onClick:()=>setRemoving(null)},'取消')))),
            h('div',{className:'vacp-resources-nav'},
              h(Button,{disabled:busy,onClick:()=>{setEditor(null);setRemoving(null);setServiceError('');setImportText('')}},'导入配对配置'),
              h(Button,{disabled:busy,onClick:()=>{setImportText(null);setRemoving(null);setServiceError('');setEditor({name:'',address:'',fingerprint:''})}},'添加服务'),
              state.account && h(Button,{disabled:busy,onClick:()=>switchService(null)},'连接其他服务端')),
            importText!==null && h('div',{className:'vacp-field'},
              h('textarea',{'aria-label':'配对配置 JSON',maxLength:2048,value:importText,onChange:e=>setImportText(e.target.value)}),
              h(Button,{onClick:importService},'核对配置'),h(Button,{onClick:()=>setImportText(null)},'取消')),
            editor && h('form',{className:'vacp-form',onSubmit:e=>{e.preventDefault();void manageService({...editor,action:'save'})}},
              ...[['name','服务名称',48],['address','服务地址',512],['fingerprint','DSH 加密入口 SHA-256 指纹',110]].map(([key,label,maxLength])=>
                field(label,{key,value:editor[key],maxLength,required:key!=='fingerprint',onChange:e=>setEditor({...editor,[key]:e.target.value})})),
              h('small',null,'请核对 DSH 入口指纹。更换地址或指纹后需要重新登录。'),
              h(Button,{type:'submit',disabled:busy},'保存配置'),
              h(Button,{type:'button',disabled:busy,onClick:()=>setEditor(null)},'取消')),
            serviceError && h('p',{role:'alert'},serviceError)),
          content))
    }

    return {
      name: 'vacp-account-ui',
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(installAccountStyle)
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
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: panelId,
        }, () => h(AccountPage, { panel: true, navigation: ctx.uiWorkspace })))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panelId, order: 20, label: 'VACP',
        }, () => h(IconLinkOutlineRegular, { size: 16, 'aria-hidden': true })))
      },
    }
    function installAccountStyle() {
      const style = document.createElement('style')
      style.dataset.pluginCss = '@vacp/dsh-vacp/vacp-account.css'
      style.textContent = `
        .vacp-page {
          color: var(--dsw-alias-label-primary);
          font-size: 14px;
          min-width: 0;
        }
        .vacp-page-panel {
          height: 100%;
          box-sizing: border-box;
          overflow: auto;
          padding: clamp(24px, 6vw, 80px) clamp(16px, 5vw, 64px);
        }
        .vacp-content { max-width: 680px; margin-inline: auto; }
        .vacp-header { display: flex; align-items: center; gap: 14px; margin-bottom: 24px; }
        .vacp-mark {
          display: grid; place-items: center; flex: 0 0 44px; height: 44px;
          border-radius: 13px; color: var(--dsw-alias-state-business-primary);
          background: color-mix(in srgb, currentColor 11%, transparent);
        }
        .vacp-header h1 { margin: 0 0 4px; font-size: 25px; line-height: 1.25; font-weight: 650; }
        .vacp-header p, .vacp-card p { margin: 0; }
        .vacp-muted { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
        .vacp-card {
          padding: 20px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 16px;
          background: var(--dsw-alias-bg-layer-1);
        }
        .vacp-form { max-width: 492px; }
        .vacp-form fieldset { display: grid; gap: 16px; min-width: 0; padding: 0; margin: 0; border: 0; }
        .vacp-field { display: grid; gap: 7px; min-width: 0; font-weight: 550; }
        .vacp-field > span:last-child { height: 38px; font-weight: 400; }
        .vacp-form button { justify-self: start; min-width: 110px; }
        .vacp-notice {
          margin: 0; padding: 10px 12px; border-radius: 8px; color: var(--dsw-alias-state-error-primary);
          background: color-mix(in srgb, currentColor 8%, transparent);
        }
        .vacp-account { display: grid; gap: 20px; }
        .vacp-resources-nav { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
        .vacp-resource-list { display: grid; gap: 12px; }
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
        .vacp-chat-switch {
          appearance: none; display: grid; align-items: center; width: 36px; height: 21px; margin: 0;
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
        .vacp-chat-heading { margin: 0; font-size: 15px; font-weight: 650; }
        .vacp-resource-toolbar { display: flex; align-items: end; gap: 10px; flex-wrap: wrap; }
        .vacp-resource-toolbar label { flex: 1 0 160px; }
        .vacp-resource-toolbar select {
          min-width: 0; height: 36px; padding: 0 9px; border-radius: var(--dsw-radius-md);
          border: 1px solid var(--dsw-alias-border-l4);
          background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit;
        }
        .vacp-session, .vacp-section-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .vacp-session { flex-wrap: wrap; }
        .vacp-session > div { min-width: 0; }
        .vacp-status { color: var(--dsw-alias-state-success-primary); font-size: 12px; font-weight: 600; }
        .vacp-session .vacp-email { margin-block: 4px; font-size: 16px; font-weight: 620; overflow-wrap: anywhere; }
        .vacp-section-heading { margin-bottom: 8px; }
        .vacp-section-heading h2 { margin: 0; font-size: 16px; font-weight: 600; }
        .vacp-workspaces {
          list-style: none; margin: 0; padding: 0;
          border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; overflow: hidden;
        }
        .vacp-workspaces li { display: flex; align-items: center; gap: 10px; padding: 12px; min-width: 0; }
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
