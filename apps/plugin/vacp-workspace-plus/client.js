/**
 * Workspace+ browser half.
 *
 * One sidebar entry, "VA-Workspace+", opening a panel with several tabs.
 *   ACP        — only ACP-driven sessions; hide, clean blanks, trash, restore
 *              includes the all-sessions view and an expandable primer
 *   辅助增强   — opt-in sidebar menu ordering
 *
 * Every mutation goes to the plugin's own host routes; the plugin owns all of
 * its state under <DSH home>/plugin-data/va-workspace-plus/.
 */
window.__ModuleLoader__.load({
  id: '@vacp/dsh-va-workspace-plus',
  factory(require) {
    const { createElement: h, useEffect, useMemo, useState, useSyncExternalStore } = require('react')
    const { IconLinkOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')

    const PANEL_ID = 'vector-workspace-plus'
    const BASE = '/api/vector-workspace-plus'
    const POLL_MS = 2500
    const PAGE_SIZE = 20
    const SIDEBAR_RESTART = '请完整退出并重启承载这个面板的 DSH（Desktop 或 ACP Web 宿主），再试一次。刷新页面只会更新界面。'

    const seconds = ms => (typeof ms === 'number' && ms > 0 ? `${(ms / 1000).toFixed(1)}s` : '—')
    const tokens = usage => (usage ? `${usage.uncachedInputTokens ?? 0} / ${usage.outputTokens ?? 0}` : '—')
    const base = cwd => (typeof cwd === 'string' ? cwd.split(/[\\/]/).filter(Boolean).pop() : '—')
    const when = at => (typeof at === 'number' ? new Date(at).toLocaleString() : '—')

    function installStyle() {
      const style = document.createElement('style')
      style.dataset.pluginCss = 'dsh-vector-workspace-plus/board.css'
      style.textContent = `
        html[data-wp-enhanced] [data-sidebar-list-area] [data-row-key^="session:"] svg[data-state="ongoing"] {
          color: #254ad6;
          color: light-dark(#254ad6, #77edbf);
        }
        .wp-page { color: var(--dsw-alias-label-primary); font-size: 13px; height: 100%; box-sizing: border-box;
          overflow: auto; padding: 24px clamp(16px, 4vw, 56px) 48px; }
        .wp-inner { max-width: 1120px; margin: 0 auto; display: grid; gap: 14px; }
        .wp-head { display: flex; align-items: center; gap: 12px; }
        .wp-head h1 { margin: 0; font-size: 21px; font-weight: 650; line-height: 1.2; }
        .wp-head p { margin: 2px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
        .wp-mark { display: grid; place-items: center; width: 40px; height: 40px; border-radius: 12px;
          color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, currentColor 11%, transparent); }
        .wp-tabbar { display: flex; gap: 20px; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
        .wp-tab { border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 13px;
          padding: 8px 2px; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
        .wp-tab[data-active="true"] { color: var(--dsw-alias-label-primary); font-weight: 600;
          border-bottom-color: var(--dsw-alias-state-business-primary); }
        .wp-btn { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); background: transparent;
          color: inherit; padding: 4px 10px; border-radius: 8px; font-size: 12px; cursor: pointer; }
        .wp-btn:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
        .wp-btn:disabled { opacity: .45; cursor: default; }
        .wp-btn[data-danger="true"] { color: #d9534f; border-color: currentColor; }
        .wp-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 12px 14px;
          border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px; }
        .wp-dot { width: 8px; height: 8px; border-radius: 50%; background: #9aa0a6; display: inline-block; }
        .wp-dot[data-on="true"] { background: #22a06b; box-shadow: 0 0 0 3px color-mix(in srgb, #22a06b 22%, transparent); }
        .wp-muted { color: var(--dsw-alias-label-secondary); }
        .wp-table { width: 100%; border-collapse: collapse; font-size: 12px; }
        .wp-table th { text-align: left; font-weight: 600; color: var(--dsw-alias-label-secondary); padding: 8px 10px;
          border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); white-space: nowrap; }
        .wp-table td { padding: 9px 10px; border-bottom: 1px solid color-mix(in srgb, currentColor 7%, transparent);
          vertical-align: middle; }
        .wp-table tr[data-click="true"]:hover td { background: color-mix(in srgb, currentColor 5%, transparent); cursor: pointer; }
        .wp-table tr[data-hidden="true"] td { opacity: .55; }
        .wp-name { max-width: 400px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .wp-badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; line-height: 18px;
          border: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
        .wp-badge[data-kind="run"] { color: #22a06b; border-color: currentColor; }
        .wp-badge[data-kind="acp"] { color: var(--dsw-alias-state-business-primary); border-color: currentColor; }
        .wp-empty { padding: 34px; text-align: center; color: var(--dsw-alias-label-secondary);
          border: 1px dashed color-mix(in srgb, currentColor 15%, transparent); border-radius: 12px; }
        .wp-trash { display: grid; gap: 6px; padding: 12px 14px; border-radius: 12px;
          border: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
        .wp-trash-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; }
        .wp-pager { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 4px; }
        .wp-pager-actions { display: flex; gap: 6px; }
        .wp-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
        .wp-about { display: grid; gap: 12px; max-width: 900px; line-height: 1.65; }
        .wp-about h2 { margin: 6px 0 0; font-size: 14px; font-weight: 650; }
        .wp-about p, .wp-about li { margin: 0; color: var(--dsw-alias-label-secondary); }
        .wp-about ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
        .wp-about code { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 12px;
          background: color-mix(in srgb, currentColor 8%, transparent); padding: 1px 5px; border-radius: 4px; }
        .wp-switch { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px;
          border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px; }
        .wp-switch-text { display: grid; gap: 2px; }
        .wp-switch-text p { margin: 0; font-size: 12px; }
        .wp-switch-control { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
        .wp-error { color: #d9534f; font-size: 12px; }
        nav > [data-wp-label] { order: var(--wp-menu-position); }
        .wp-order-list { display: grid; gap: 4px; max-width: 640px; }
        .wp-order-row { display: flex; align-items: center; gap: 8px; padding: 7px 10px;
          border: 1px solid color-mix(in srgb,currentColor 14%,transparent); border-radius: 8px; }
        .wp-grip { cursor: grab; user-select: none; padding: 4px 8px; font-size: 18px; }
        .wp-order-name { flex: 1; }
        [data-wp-drop="before"] { box-shadow: inset 0 2px var(--dsw-alias-state-business-primary); }
        [data-wp-drop="after"] { box-shadow: inset 0 -2px var(--dsw-alias-state-business-primary); }
        .wp-scope { display: flex; gap: 6px; }
        .wp-scope button[aria-pressed="true"] { color: var(--dsw-alias-state-business-primary); border-color: currentColor; }
        .wp-help summary { cursor: pointer; padding: 8px 0; }
        .wp-shortcuts { width: 100%; min-width: 0; padding: 4px 8px; box-sizing: border-box; font: inherit; }
        .wp-shortcuts summary, .wp-shortcuts button { cursor: pointer; border-radius: 8px; padding: 5px 8px; }
        .wp-shortcuts summary { font-weight: 550; }
        .wp-shortcuts div { max-height: min(24vh, 210px); overflow: auto; }
        .wp-shortcuts button { display: block; border: 0; background: transparent; color: inherit; font: inherit;
          width: 100%; text-align: start; padding-inline-start: 22px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .wp-shortcuts button:hover, .wp-shortcuts summary:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
      `
      return style
    }

    // DSH's grouped and flat workspace lists both identify rows by "session:<id>".
    // A scoped stylesheet also covers rows mounted after a workspace is expanded.
    function installSidebarVisibility() {
      const style = document.createElement('style')
      document.head.appendChild(style)
      const listeners = new Set()
      let hidden = new Set()
      let sidebar = []
      let generation = 0
      let disposed = false
      function apply(data) {
        if (disposed || !Array.isArray(data.hidden)) return
        const next = new Set(data.hidden.filter(id => typeof id === 'string'))
        const pins = data.sidebar ?? []
        if (next.size === hidden.size && [...next].every(id => hidden.has(id)) &&
            sidebar.length === pins.length && pins.every((row, i) =>
              row.sessionId === sidebar[i].sessionId && row.title === sidebar[i].title)) return
        const selectors = [...next].map(id =>
          `[data-sidebar-list-area] [data-row-key="${CSS.escape('session:' + id)}"]`)
        style.textContent = selectors.length ? selectors.join(',\n') + ' { display: none !important; }' : ''
        hidden = next
        sidebar = pins
        for (const notify of listeners) notify()
      }
      async function read(path) {
        const request = ++generation
        const response = await fetch(`${BASE}/${path}`, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        if (request === generation) apply(data)
        return data
      }
      const refresh = () => { void read('hide').catch(() => {}) }
      const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('va-workspace-plus-visibility') : null
      channel?.addEventListener('message', refresh)
      window.addEventListener('focus', refresh)
      refresh()
      return {
        read,
        snapshot: () => hidden,
        sidebar: () => sidebar,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        saved(data) {
          if (disposed) return
          ++generation
          apply(data)
          channel?.postMessage('refresh')
        },
        dispose() {
          disposed = true
          channel?.close()
          window.removeEventListener('focus', refresh)
          style.remove()
          listeners.clear()
        },
      }
    }

    function SidebarSessions({ ctx, visibility, wide }) {
      const sidebar = useSyncExternalStore(visibility.subscribe, visibility.sidebar)
      const hidden = useSyncExternalStore(visibility.subscribe, visibility.snapshot)
      const [expanded, setExpanded] = useState(true)
      const rows = sidebar.filter(row => !hidden.has(row.sessionId))
      if (!wide || !rows.length) return null
      return h('details', { className: 'wp-shortcuts', open: expanded,
        onToggle: event => setExpanded(event.currentTarget.open) },
        h('summary', null, `ACP 会话 · ${rows.length}`),
        h('div', null, rows.map(row => h('button', { type: 'button', key: row.sessionId,
          title: `${row.title} · ${row.sessionId}`, onClick: () => ctx.uiWorkspace.openSession(row.sessionId),
        }, row.title))))
    }

    function useSnapshot(visibility) {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [nonce, setNonce] = useState(0)
      useEffect(() => {
        let alive = true
        let loading = false
        const load = async () => {
          if (loading) return
          loading = true
          try {
            const data = await visibility.read('state')
            if (alive) { setState(data); setError(null) }
          } catch (cause) {
            if (alive) setError(String(cause?.message ?? cause))
          } finally {
            loading = false
          }
        }
        void load()
        const timer = setInterval(load, POLL_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [nonce, visibility])
      return { state, error, reload: () => setNonce(value => value + 1) }
    }

    async function post(path, body) {
      const response = await fetch(`${BASE}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workspace-plus-action':'1' },
        body: JSON.stringify(body ?? {}),
      })
      const data = await response.json().catch(() => ({}))
      if (path === 'sidebar' && response.status === 404) throw new Error(SIDEBAR_RESTART)
      if (!response.ok) throw new Error(data?.message ?? `HTTP ${response.status}`)
      return data
    }

    function useClassifier(state) {
      return useMemo(() => {
        const ids = new Set(state?.acp?.sessionIds ?? [])
        const exact = state?.acp?.available === true
        return row => row.acp ?? (exact ? ids.has(row.sessionId) : row.agentPreset == null)
      }, [state?.acp])
    }

    function usePaged(rows, size = PAGE_SIZE) {
      const [page, setPage] = useState(0)
      useEffect(() => { setPage(0) }, [rows.length, size])
      const pages = Math.max(1, Math.ceil(rows.length / size))
      const current = Math.min(page, pages - 1)
      return {
        page: current,
        pages,
        total: rows.length,
        items: rows.slice(current * size, (current + 1) * size),
        setPage,
      }
    }

    function Pager({ paged }) {
      if (paged.total <= PAGE_SIZE) return null
      return h('div', { className: 'wp-pager' },
        h('span', { className: 'wp-muted' }, `第 ${paged.page + 1} / ${paged.pages} 页 · 共 ${paged.total} 条`),
        h('div', { className: 'wp-pager-actions' },
          h('button', { className: 'wp-btn', disabled: paged.page === 0, onClick: () => paged.setPage(paged.page - 1) }, '上一页'),
          h('button', { className: 'wp-btn', disabled: paged.page >= paged.pages - 1, onClick: () => paged.setPage(paged.page + 1) }, '下一页')))
    }

    function StatusStrip({ state, connected, sessionActive, children }) {
      const acp = state?.acp
      const label = !state ? '正在读取 ACP 状态' : connected ? 'ACP 已连接' : sessionActive ? '检测到 ACP 会话活动'
        : acp?.processes > 0 ? '本机 ACP 进程运行中'
          : acp?.available || acp?.monitored ? 'ACP 未连接' : '未检测到 ACP 活动'
      return h('div', { className: 'wp-strip' },
        h('span', { className: 'wp-dot', 'data-on': connected || sessionActive || acp?.processes > 0 ? 'true' : 'false' }),
        h('strong', null, label),
        acp?.processes > 0 ? h('span', { className: 'wp-muted' }, `本机进程 ${acp.processes}`) : null,
        (acp?.connections ?? []).map((entry, index) => h('span', { key: index, className: 'wp-muted' },
          `${entry.clientName ?? '未知客户端'}${entry.clientVersion ? ` v${entry.clientVersion}` : ''}`)),
        children,
        state?.at ? h('span', { className: 'wp-muted', style: { marginLeft: 'auto' } },
          `更新 ${new Date(state.at).toLocaleTimeString()}`) : null)
    }

    function SessionsTable({ rows, ctx, showSource, isAcp, selectable, selected, onToggle }) {
      const open = row => {
        try { ctx.uiWorkspace?.openSession?.(row.sessionId) } catch {}
      }
      const headers = showSource
        ? ['状态', '会话', '来源', '模型', 'Token 入/出', '用时', '目录']
        : ['状态', '会话', '模型', 'Token 入/出', '用时', '目录']
      if (selectable) headers.unshift('')
      return h('table', { className: 'wp-table' },
        h('thead', null, h('tr', null, headers.map((label, index) => h('th', { key: `${index}-${label}` }, label)))),
        h('tbody', null, rows.map(row => {
          const cells = [
            selectable ? h('td', { key: 'sel' }, h('input', {
              type: 'checkbox',
              checked: selected?.has(row.sessionId) ?? false,
              onClick: event => event.stopPropagation(),
              onChange: () => onToggle?.(row.sessionId),
            })) : null,
            h('td', { key: 'state' },
              h('span', { className: 'wp-badge', 'data-kind': row.running ? 'run' : 'idle' },
                row.running ? '运行中' : row.statusUnknown ? (row.live ? '已连接' : '状态未知') : (row.live ? '空闲' : '离线')),
              row.hidden ? h('span', { key: 'hidden', className: 'wp-badge', style: { marginLeft: '6px' } }, '已隐藏') : null),
            h('td', { key: 'title', className: 'wp-name', title: row.title ?? row.sessionId }, row.title ?? row.sessionId),
            showSource ? h('td', { key: 'src' }, h('span', {
              className: 'wp-badge', 'data-kind': isAcp(row) ? 'acp' : 'web',
            }, isAcp(row) ? 'ACP' : 'Web')) : null,
            h('td', { key: 'model' }, row.model ?? '—'),
            h('td', { key: 'tokens' }, tokens(row.tokens)),
            h('td', { key: 'time' }, row.stats ? `${seconds(row.stats.llmMs)} / ${seconds(row.stats.toolMs)}` : '—'),
            h('td', { key: 'cwd', className: 'wp-muted' }, base(row.cwd)),
          ].filter(Boolean)
          return h('tr', {
            key: row.sessionId, 'data-click': 'true', 'data-hidden': row.hidden ? 'true' : 'false',
            onClick: () => open(row),
          }, cells)
        })))
    }

    function TrashPanel({ state, onRestore, busy }) {
      const batches = state?.trash ?? []
      if (batches.length === 0) return null
      return h('div', { className: 'wp-trash' },
        h('div', { className: 'wp-muted' }, `回收站 · ${batches.length} 批（可恢复）`),
        batches.slice(0, 6).map(batch => h('div', { key: batch.batch, className: 'wp-trash-row' },
          h('span', null, `${when(batch.at)} · ${batch.count} 条`),
          h('button', { className: 'wp-btn', disabled: busy, onClick: () => onRestore(batch.batch) }, '恢复'))))
    }

    /** Tab 1: only ACP-driven sessions, with hide / clean / trash. */
    function AcpTab({ ctx, visibility }) {
      const { state, error, reload } = useSnapshot(visibility)
      const hidden = useSyncExternalStore(visibility.subscribe, visibility.snapshot)
      const sidebar = useSyncExternalStore(visibility.subscribe, visibility.sidebar)
      const pinned = new Set(sidebar.map(row => row.sessionId))
      const [selected, setSelected] = useState(() => new Set())
      const [showHidden, setShowHidden] = useState(false)
      const [scope,setScope]=useState('acp')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(null)
      const isAcp = useClassifier(state)

      const sessions = (state?.sessions ?? []).map(row => ({ ...row, hidden: hidden.has(row.sessionId) }))
      const acpRows = sessions.filter(row => row.hidden || pinned.has(row.sessionId) || isAcp(row))
      const rows = scope==='all' ? sessions : showHidden ? acpRows : acpRows.filter(row => !row.hidden)
      const paged = usePaged(rows)
      const hiddenCount = acpRows.filter(row => row.hidden).length
      const blanks = acpRows.filter(row => row.blank && !row.running && !row.live && !row.statusUnknown)
      const running = acpRows.filter(row => row.running).length
      const connected = (state?.acp?.connections?.length ?? 0) > 0
      const sessionActive = acpRows.some(row => row.external)
      const sidebarReady = Array.isArray(state?.sidebar)

      const toggle = id => setSelected(previous => {
        const next = new Set(previous)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })

      const act = async (path, body, label) => {
        setBusy(true)
        setNote(null)
        try {
          const data = await post(path, body)
          if (Array.isArray(data.hidden)) visibility.saved(data)
          const moved = data.changed ?? data.moved?.length ?? data.restored?.length ?? 0
          const skipped = data.skipped?.length ?? 0
          setNote(`${label} ${moved} 条` + (skipped > 0 ? `，跳过 ${skipped} 条` : ''))
          setSelected(new Set())
          reload()
        } catch (cause) {
          setNote(`失败：${String(cause?.message ?? cause)}`)
        } finally {
          setBusy(false)
        }
      }

      const selectedRows = rows.filter(row => selected.has(row.sessionId))
      const chosen = selectedRows.map(row => row.sessionId)
      const add = selectedRows.filter(row => row.hidden || !pinned.has(row.sessionId)).map(row => row.sessionId)
      const remove = chosen.filter(id => pinned.has(id))
      const targets = chosen.length ? selectedRows : rows
      const hideTargets = targets.filter(row => !row.hidden).map(row => row.sessionId)
      const unhideTargets = targets.filter(row => row.hidden).map(row => row.sessionId)

      return h('div', { className: 'wp-inner' },
        h('details', { className: 'wp-help' }, h('summary', null, 'ACP 介绍'), h(AboutTab, { launcher: state?.acp?.launcher })),
        h(StatusStrip, {
          state, connected, sessionActive,
          children: h('span', { className: 'wp-muted' },
            `运行中 ${running} · 共 ${acpRows.length}` + (hiddenCount > 0 ? ` · 已隐藏 ${hiddenCount}` : '')
            + (state?.acp?.available || connected ? '' : '（历史会话按来源特征推断）')),
        }),
        h('div',{className:'wp-scope',role:'group','aria-label':'会话范围'},
          ...[['acp','ACP 会话'],['all','全部会话']].map(([id,label])=>h('button',{
            key:id,className:'wp-btn','aria-pressed':scope===id,onClick:()=>{
              setScope(id);paged.setPage(0);setSelected(new Set());setNote(null)
            },
          },label))),
        scope==='acp' && h('div', { className: 'wp-strip' },
          h('button', { className: 'wp-btn', disabled: !sidebarReady || busy || !add.length,
            title: '将选中的原会话加入左侧「ACP 会话」',
            onClick: () => act('sidebar', { sessionIds: add, pinned: true }, '已加入左侧'),
          }, '加入左侧'),
          h('button', { className: 'wp-btn', disabled: !sidebarReady || busy || !remove.length,
            onClick: () => act('sidebar', { sessionIds: remove, pinned: false }, '已从左侧移除'),
          }, '从左侧移除'),
          h('button', {
            className: 'wp-btn', disabled: busy || chosen.length === 0,
            onClick: () => act('trash', { sessionIds: chosen }, '已移入回收站'),
          }, `删除所选${chosen.length > 0 ? ` (${chosen.length})` : ''}`),
          h('button', {
            className: 'wp-btn', disabled: busy || blanks.length === 0,
            title: '把从未发过提示词的空白会话移入回收站',
            onClick: () => act('clean-blank', { sessionIds: blanks.map(row => row.sessionId) }, '已清理空白'),
          }, `清理空白${blanks.length > 0 ? ` (${blanks.length})` : ''}`),
          h('button', {
            className: 'wp-btn', disabled: busy || hideTargets.length === 0,
            title: '从 ACP 看板和 DSH 左侧会话列表隐藏',
            onClick: () => act('hide', { sessionIds: hideTargets, hidden: true }, '已隐藏'),
          }, '隐藏'),
          h('button', {
            className: 'wp-btn', disabled: busy || unhideTargets.length === 0,
            title: '在 ACP 看板和 DSH 左侧会话列表恢复显示',
            onClick: () => act('hide', { sessionIds: unhideTargets, hidden: false }, '已取消隐藏'),
          }, '取消隐藏'),
          h('label', { className: 'wp-muted' },
            h('input', { type: 'checkbox', checked: showHidden, onChange: event => setShowHidden(event.target.checked) }),
            ' 显示已隐藏'),
          chosen.length > 0 ? h('button', { className: 'wp-btn', onClick: () => setSelected(new Set()) }, '清空选择') : null),
        scope === 'acp' && state && !sidebarReady ? h('p', { className: 'wp-note', role: 'status' }, SIDEBAR_RESTART) : null,
        note ? h('p', { className: 'wp-note' }, note) : null,
        error ? h('p', { className: 'wp-error' }, `读取失败：${error}`) : null,
        scope==='acp' && h(TrashPanel, { state, busy, onRestore: batch => act('restore', { batch }, '已恢复') }),
        !state ? h('div', { className: 'wp-empty' }, '正在读取…')
          : rows.length === 0 ? h('div', { className: 'wp-empty' }, scope==='acp'?'当前没有 ACP 会话':'当前没有会话')
            : h('div', { className: 'wp-inner' },
              h(SessionsTable, {
                rows: paged.items, ctx, showSource: scope==='all', isAcp,
                selectable: scope==='acp', selected, onToggle: toggle,
              }),
              h(Pager, { paged })))
    }

    function EnhanceTab({ menu }) {
      const { enabled, enhanced, labels, busy, ready, error } = useSyncExternalStore(menu.subscribe, menu.snapshot)
      return h('div', { className:'wp-inner' },
        h('label', {className:'wp-switch'},
          h('span',{className:'wp-switch-text'},h('strong',null,'辨识度增强'),
            h('span',{className:'wp-note'},'左侧运行中的会话使用与 Web、App 状态点一致的加载环颜色。')),
          h('span',{className:'wp-switch-control'},h('input',{type:'checkbox',checked:enhanced,disabled:busy || !ready,
            onChange:event=>menu.save({enhancedVisibility:event.target.checked})}),enhanced?'已开启':'已关闭')),
        h('label', {className:'wp-switch'},
          h('strong',null,'插件菜单排序'),
          h('span',{className:'wp-switch-control'},h('input',{type:'checkbox',checked:enabled,disabled:busy || !ready,
            onChange:event=>menu.save({pluginMenuSort:event.target.checked})}),enabled?'已开启':'已关闭')),
        enabled && h('section', {className:'wp-order-list','aria-label':'左侧菜单顺序'},
          h('p',{className:'wp-note'},'拖动手柄或用上下箭头调整顺序，左侧菜单同步更新。'),
          labels.map((label,index)=>h('div',{className:'wp-order-row',key:label,'data-wp-label':label},
            h('span',{className:'wp-grip',draggable:!busy,'aria-hidden':true,title:'拖动排序'},'⠿'),
            h('span',{className:'wp-order-name'},label),
            ...[[-1,'上移','↑'],[1,'下移','↓']].map(([offset,action,icon])=>h('button',{
              key:action,className:'wp-btn','aria-label':action+label,title:action,
              disabled:busy || !labels[index+offset],onClick:()=>menu.move(label,labels[index+offset],offset>0),
            },icon)))),
          !labels.length && h('p',{className:'wp-muted'},'当前侧栏没有可排序的插件。')),
        error && h('div',{role:'alert',className:'wp-error'},error,' ',h('button',{className:'wp-btn',onClick:menu.refresh},'重新读取')))
    }

    // DSH panel buttons can be nested beside an unpin button. Reorder the nav's direct children.
    function panelRows() {
      const nav=document.querySelector('nav button[aria-label="VA-Workspace+"]')?.closest('nav')
        ?? document.querySelector('[data-sidebar-scrollport] nav, [data-sidebar-collapsed] nav')
      if (!nav) return []
      return [...nav.children].flatMap(row=>{
        const button=row.matches('button')?row:row.querySelector('button[aria-label]')
        const label=button?.getAttribute('aria-label')
        return label && !button.hasAttribute('aria-haspopup') ? [{row,button,label}] : []
      })
    }

    function installMenuSort() {
      let settings={pluginMenuSort:false,menuOrder:null}
      let view={enabled:false,enhanced:false,labels:[],ready:false,busy:false,error:''}
      const listeners=new Set(), decorated=new Map()
      let drag, marker, disposed=false, revision=0
      const publish=patch=>{
        view={...view,...patch}
        for (const listener of listeners) listener()
      }
      function clearMarker() {
        marker?.removeAttribute('data-wp-drop')
        marker=null
      }
      function sync() {
        const rows=panelRows()
        const names=rows.map(item=>item.label)
        const order=settings.menuOrder??[]
        const labels=[...new Set([...order.filter(label=>names.includes(label)),...names])]
        const enabled=settings.pluginMenuSort
        const keep=new Set(enabled?rows.map(item=>item.button):[])
        for (const [button,restore] of decorated) if (!keep.has(button)) {
          restore()
          decorated.delete(button)
        }
        if (enabled) for (const {row,button,label} of rows) {
          if (!decorated.has(button)) {
            const draggable=button.getAttribute('draggable')
            decorated.set(button,()=>{
              if (draggable===null) button.removeAttribute('draggable')
              else button.setAttribute('draggable',draggable)
              delete row.dataset.wpLabel
              row.style.removeProperty('--wp-menu-position')
            })
          }
          row.dataset.wpLabel=label
          button.draggable=true
          row.style.setProperty('--wp-menu-position',String(labels.indexOf(label)-labels.length))
        }
        const enhanced=settings.enhancedVisibility===true
        document.documentElement.toggleAttribute('data-wp-enhanced',enhanced)
        if (view.enabled!==enabled || view.enhanced!==enhanced || JSON.stringify(labels)!==JSON.stringify(view.labels)) publish({labels,enabled,enhanced})
      }
      async function refresh() {
        if (view.busy) return
        const sequence=++revision
        try {
          const res=await fetch(BASE+'/settings',{cache:'no-store'})
          if (!res.ok) throw new Error('HTTP '+res.status)
          const data=await res.json()
          if (disposed || sequence!==revision) return
          settings=data.settings
          sync()
          publish({ready:true,error:''})
        } catch(error) { if (!disposed && sequence===revision) publish({error:'读取增强配置失败：'+error.message}) }
      }
      async function save(patch) {
        if (!view.ready || view.busy) return
        const previous=settings
        revision++
        publish({busy:true,error:''})
        settings={...settings,...patch}
        sync()
        try {
          const data=await post('settings',patch)
          if (!disposed) settings=data.settings
        } catch(error) {
          settings=previous
          if (!disposed) publish({error:'保存增强配置失败：'+error.message})
        } finally { if (!disposed) {sync();publish({busy:false})} }
      }
      function move(source,target,after) {
        if (!view.enabled || !view.labels.includes(source) || !view.labels.includes(target) || source===target) return
        const next=view.labels.filter(label=>label!==source)
        next.splice(next.indexOf(target)+(after?1:0),0,source)
        if (next.every((label,index)=>label===view.labels[index])) return
        // Keep the relative slots of temporarily unpinned or unloaded menus.
        const visible=new Set(view.labels)
        let index=0
        const merged=(settings.menuOrder??[]).map(label=>visible.has(label)?next[index++]:label)
        void save({menuOrder:[...merged,...next.slice(index)]})
      }
      function start(event) {
        const row=event.target.closest?.('[data-wp-label]')
        if (!row || !view.enabled || view.busy || !event.target.closest('[draggable="true"]')) return
        drag=row.dataset.wpLabel
        event.dataTransfer.effectAllowed='move'
        event.dataTransfer.setData('application/x-vawp-menu',drag)
      }
      function target(event) {
        const row=event.target.closest?.('[data-wp-label]')
        if (!drag || !row || row.dataset.wpLabel===drag) return
        const rect=row.getBoundingClientRect()
        return {row,after:event.clientY>rect.top+rect.height/2}
      }
      function over(event) {
        const dest=target(event)
        clearMarker()
        if (!dest) return
        event.preventDefault()
        event.dataTransfer.dropEffect='move'
        marker=dest.row
        marker.dataset.wpDrop=dest.after?'after':'before'
      }
      function end() { drag=null;clearMarker() }
      function drop(event) {
        const dest=target(event)
        if (dest) {event.preventDefault();move(drag,dest.row.dataset.wpLabel,dest.after)}
        end()
      }
      const bindings=[['dragstart',start],['dragover',over],['drop',drop],['dragend',end]]
      for(const [type,fn] of bindings) document.addEventListener(type,fn)
      const observer=new MutationObserver(records=>{
        if (records.some(({target,addedNodes,removedNodes})=>
          target.closest?.('nav') || [...addedNodes,...removedNodes].some(node=>node.matches?.('nav') || node.querySelector?.('nav')))) sync()
      })
      observer.observe(document.body,{childList:true,subtree:true})
      window.addEventListener('focus',refresh)
      void refresh()
      return {
        subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},snapshot:()=>view,refresh,save,move,
        dispose(){
          disposed=true
          observer.disconnect()
          document.documentElement.removeAttribute('data-wp-enhanced')
          window.removeEventListener('focus',refresh)
          for (const [type,fn] of bindings) document.removeEventListener(type,fn)
          end()
          for (const restore of decorated.values()) restore()
          listeners.clear()
        },
      }
    }

    function AboutTab({ launcher }) {
      const Section = ({ title, children }) => h('section', null, h('h2', null, title), children)
      return h('div', { className: 'wp-inner' },
        h('div', { className: 'wp-about' },
          h(Section, { title: 'ACP 是什么' },
            h('p', null, 'ACP（Agent Client Protocol）是客户端驱动 agent 的 JSON-RPC 协议，走 stdio。' +
              '客户端（例如 Codex）创建、恢复、提示、取消一个会话，agent 把思考、工具调用、用量以事件流回传。它不管界面——界面由 agent 自己提供。')),
          h(Section, { title: '这里的接法' },
            h('ul', null,
              h('li', null, '独立进程要显示客户端连接，需将 ACP 客户端的启动命令改为下面的格式，并保留原命令和参数。启动器与桌面端使用同一个 DSH_HOME。'),
              launcher && h('li', null, h('code', { style: { overflowWrap: 'anywhere' } },
                `node ${JSON.stringify(launcher).replace(/\\\\/g, '\\')} -- <原 DSH 可执行文件> <原参数>`)),
              h('li', null, '同宿主模式可使用 ', h('code', null, 'acpweb'), ' profile。'))),
          h(Section, { title: '数据放在哪' },
            h('p', null, '所有状态都在插件自己的目录里：', h('code', null, '<DSH home>/plugin-data/va-workspace-plus/')),
            h('ul', null,
              h('li', null, h('code', null, 'state.json'), '：隐藏集合与回收站批次；'),
              h('li', null, h('code', null, 'trash/<批次>/'), '：被移出的会话日志与投影缓存，附 manifest。'),
              h('li', null, '隐藏会话会同步到 DSH 左侧列表。勾选「显示已隐藏」后可选择会话并取消隐藏，恢复到原分组。'))),
          h(Section, { title: '删除意味着什么' },
            h('ul', null,
              h('li', null, '删除是"移入回收站"，不是抹掉；恢复会把日志和缓存原样搬回。'),
              h('li', null, '正在使用或无法确认状态的会话不会被移动。'),
              h('li', null, '彻底清空回收站 = 手动删除 ', h('code', null, 'trash/'), ' 目录。'))),
          h(Section, { title: '关于来源判定' },
            h('p', null, '启动器直接报告连接及会话状态。其他历史会话通过 agentPreset 推断，运行状态可从会话写锁和已保存的回合事件读取。'))))
    }

    function WorkspacePlus({ ctx,menu,visibility }) {
      const [tab, setTab] = useState('acp')
      const tabs = [['acp', 'ACP'], ['enhance', '辅助增强']]
      return h('div', { className: 'wp-page' },
        h('div', { className: 'wp-inner' },
          h('div', { className: 'wp-head' },
            h('div', { className: 'wp-mark' }, h(IconLinkOutlineRegular, { size: 18 })),
            h('div', null, h('h1', null, 'VA-Workspace+'), h('p', null, '一个 host 两个客户端 · ACP 会话与工作区视图'))),
          h('div', { className: 'wp-tabbar' }, tabs.map(([key, label]) => h('button', {
            key, className: 'wp-tab', 'data-active': tab === key ? 'true' : 'false',
            onClick: () => setTab(key),
          }, label)))),
        tab === 'acp' ? h(AcpTab, { ctx, visibility }) : h(EnhanceTab,{menu}))
    }

    return {
      name: 'vector-workspace-plus-ui',
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        // Sidebar ordering runs for the whole page, not only while a tab is open.
        const menu = installMenuSort()
        ctx.effect(() => () => menu.dispose())
        const visibility = installSidebarVisibility()
        ctx.effect(() => () => visibility.dispose())
        ctx.effect(() => {
          const style = installStyle()
          document.head.appendChild(style)
          return () => style.remove()
        })
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 21, label: 'VA-Workspace+',
        }, () => h(IconLinkOutlineRegular, { size: 16, 'aria-hidden': true })))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID,
        }, () => h(WorkspacePlus, { ctx, menu, visibility })))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'va-workspace-plus-acp',
        }, ({ wide }) => h(SidebarSessions, { ctx, visibility, wide })))
      },
    }
  },
})
