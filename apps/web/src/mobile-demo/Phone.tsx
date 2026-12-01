import {
  ArrowLeftOutlined, ArrowRightOutlined, ArrowUpOutlined, CloseOutlined,
  CommentOutlined, DownOutlined, FolderOutlined, LaptopOutlined,
  MessageOutlined, PaperClipOutlined, PlusOutlined, RightOutlined, RobotOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import { useEffect, useRef, type ReactNode } from 'react'
import { devices, excerpt, people, type Actor, type Conversation, type Device, type Page,
  type Room } from './data'
import type { Workbench } from './useWorkbench'
import { PetCompanion, useAppearance } from '@vacp/mobile-ui'

const pages = [
  { id: 'chat', label: 'Chat', icon: MessageOutlined },
  { id: 'team', label: 'Team', icon: TeamOutlined },
  { id: 'agent', label: 'Agent', icon: RobotOutlined },
] as const

function Avatar({ actor }: { actor: Actor }) {
  return <span className="avatar" data-actor={actor} aria-hidden="true">{people[actor].initials}</span>
}

function Status({ online }: { online: boolean }) {
  return <span className="device-status" data-online={online}><i />{online ? '在线' : '离线'}</span>
}

function SelectControl({ label, icon, value, options, onChange }: {
  label: string; icon: ReactNode; value: string
  options: { value: string; label: string }[]; onChange: (value: string) => void
}) {
  return <label className="scope-select">{icon}<span>{options.find(item => item.value === value)?.label}</span><DownOutlined />
    <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
      {options.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
    </select>
  </label>
}

function DevicePicker({ bench }: { bench: Workbench }) {
  const online = devices.filter(item => item.online)
  return <SelectControl label="Agent 客户端" icon={<LaptopOutlined />} value={bench.device.actor}
    options={online.map(item => ({ value: item.actor, label: people[item.actor].name }))}
    onChange={value => { const selected = online.find(item => item.actor === value); if (selected) bench.selectDevice(selected) }} />
}

function GroupPicker({ bench }: { bench: Workbench }) {
  return <SelectControl label="DSH 工作区" icon={<FolderOutlined />} value={bench.group}
    options={bench.device.groups.map(group => ({ value: group, label: group }))} onChange={bench.setGroup} />
}

function SessionRow({ item, bench, featured }: {
  item: Conversation; bench: Workbench; featured?: boolean
}) {
  return <button type="button" className={featured ? 'lead-session' : 'session-row'}
    onClick={() => bench.navigate({ page: item.kind, id: item.id })}>
    {featured ? <>
      <span className="lead-meta"><span><CommentOutlined /> 最近更新</span><time>{item.time}</time></span>
      <strong>{item.title}</strong><span className="snippet">{excerpt(item)}</span>
      <span className="lead-action">继续对话 <ArrowRightOutlined /></span>
    </> : <>
      <span className="row-body"><strong>{item.title}</strong><span className="snippet">{excerpt(item)}</span>
        {item.kind === 'team' && <small>{item.members.length} 位成员</small>}</span>
      <time className="row-clock">{item.time}</time>
    </>}
  </button>
}

function ChatHome({ bench }: { bench: Workbench }) {
  const { sessions } = bench
  return <>
    <div className="screen-title"><h2>最近会话</h2>
      <button type="button" className="icon-button new-session" aria-label="新建会话" title="新建会话" onClick={bench.createSession}><PlusOutlined /></button>
    </div>
    <div className="scope-line"><DevicePicker bench={bench} /><GroupPicker bench={bench} /></div>
    {sessions[0] && <SessionRow item={sessions[0]} bench={bench} featured />}
    {sessions.length > 1 && <div className="section-line"><h3>其他会话</h3><small>{sessions.length - 1}</small></div>}
    <div className="thread-list">
      {sessions.slice(1).map(item => <SessionRow key={item.id} item={item} bench={bench} />)}
      {!sessions.length && <p className="empty">这个工作区还没有会话。<button onClick={bench.createSession}>新建会话</button></p>}
    </div>
  </>
}

function TeamHome({ bench }: { bench: Workbench }) {
  const rooms = bench.threads.filter((item): item is Room => item.kind === 'team')
  return <>
    <div className="screen-title"><h2>团队会话</h2><TeamOutlined /></div>
    <div className="section-line"><h3>我的房间</h3><small>{rooms.length}</small></div>
    {rooms.map(room => <button className="room-row" key={room.id} onClick={() => bench.navigate({ page: 'team', id: room.id })}>
      <span className="room-top"><span className="avatar-stack">{room.members.map(actor => <Avatar key={actor} actor={actor} />)}</span>
        <time>{room.time}</time></span>
      <strong>{room.title}</strong><span className="snippet">{excerpt(room)}</span>
      <small>{room.members.map(member => people[member].name).join('、')}</small>
    </button>)}
  </>
}

function Agents({ bench }: { bench: Workbench }) {
  return <>
    <div className="screen-title"><h2>我的设备</h2><LaptopOutlined /></div>
    <div className="section-line"><h3>已登录设备</h3><small>{devices.filter(item => item.online).length} 台在线</small></div>
    {devices.map(device => <button className="agent-row" key={device.actor} onClick={() => bench.navigate({ page: 'agent', id: device.actor })}>
      <Avatar actor={device.actor} /><span className="row-body"><strong>{people[device.actor].name}</strong>
        <small>{device.platform} · {device.instance}</small></span><Status online={device.online} /><RightOutlined />
    </button>)}
  </>
}

function Back({ bench, page, label }: { bench: Workbench; page: Page; label: string }) {
  return <button type="button" className="back" onClick={() => bench.navigate({ page })}><ArrowLeftOutlined />{label}</button>
}

function DeviceDetail({ bench, device }: { bench: Workbench; device: Device }) {
  return <>
    <Back bench={bench} page="agent" label="设备列表" />
    <div className="device-identity"><Avatar actor={device.actor} /><Status online={device.online} /></div>
    <h2>{people[device.actor].name}</h2>
    <dl className="facts">
      <dt>客户端</dt><dd>DSH Desktop</dd><dt>设备系统</dt><dd>{device.platform}</dd>
      <dt>实例识别号</dt><dd><code>{device.instance}</code></dd><dt>DSH 工作区</dt><dd>{device.groups.join('、')}</dd>
    </dl>
    <button type="button" className="primary-action" disabled={!device.online} onClick={() => bench.selectDevice(device)}>
      {device.online ? '查看设备会话' : '设备离线'}<ArrowRightOutlined /></button>
  </>
}

function ThreadView({ thread, bench }: { thread: Conversation; bench: Workbench }) {
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const follow = useRef(true)
  const last = thread.messages[thread.messages.length - 1]
  useEffect(() => {
    const el = list.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [last?.id, last?.text])
  return <div className="thread-view">
    <div className="thread-head">
      <Back bench={bench} page={thread.kind} label={thread.kind === 'team' ? '房间列表' : '会话列表'} />
      <h2>{thread.title}</h2>
      {thread.kind === 'chat' ? <small>{people[thread.device].name} · {thread.group}</small> :
        <details><summary>{thread.members.length} 位成员</summary>
          <p>{thread.members.map(actor => people[actor].name).join('、')}</p></details>}
    </div>
    <div className="messages" aria-label="会话消息" ref={list} onScroll={event => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32
    }}>
      {!last && <p className="empty">从第一条消息开始。</p>}
      {thread.messages.map(message => <article className="message" data-mine={message.actor === 'me'} key={message.id}>
        <Avatar actor={message.actor} /><div><div className="message-meta">{people[message.actor].name}<time>{message.time}</time></div>
          <div className="bubble">{message.text || (message.id === last?.id && bench.replying ? '…' : '')}
            {message.files?.map((file, index) => <span className="file-name" key={index}><PaperClipOutlined />{file}</span>)}
          </div></div></article>)}
    </div>
    <form className="composer" onSubmit={event => { event.preventDefault(); follow.current = true; bench.send() }}>
      {bench.draft.files.length > 0 && <div className="attachments">{bench.draft.files.map((file, index) =>
        <button type="button" key={index} aria-label={'移除 ' + file.name}
          onClick={() => bench.editDraft(current => ({ ...current, error: undefined, files: current.files.filter((_, i) => i !== index) }))}>
          {file.name}<CloseOutlined /></button>)}</div>}
      {bench.draft.error && <p role="alert">{bench.draft.error}</p>}
      <div className="composer-line">
        <button type="button" className="icon-button" aria-label="选择演示附件" title="选择附件，仅预览文件名" onClick={() => input.current?.click()}><PaperClipOutlined /></button>
        <input type="file" hidden ref={input} multiple onChange={event => {
          bench.attach(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''
        }} />
        <textarea rows={1} aria-label="消息" placeholder="写一条消息…" value={bench.draft.text}
          onChange={event => { const text = event.target.value; bench.editDraft(current => ({ ...current, text })) }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault(); follow.current = true; bench.send()
            }
          }} />
        <button className="send" type="submit" aria-label="发送消息" disabled={bench.replying || (!bench.draft.text.trim() && !bench.draft.files.length)}><ArrowUpOutlined /></button>
      </div>
      <small role="status">{bench.replying ? '正在演示流式回复…' : '本地模拟回复 · 附件仅预览文件名'}</small>
    </form>
  </div>
}

export function Phone({ style, bench }: { style: 'paper' | 'night'; bench: Workbench }) {
  const { route, thread } = bench
  const selectedDevice = route.page === 'agent' && devices.find(item => item.actor === route.id)
  const { enabled } = useAppearance()
  return <div className="phone" data-style={style} data-has-companion={enabled || undefined}>
    <header className="app-bar"><b className="wordmark"><span className="vacp-whale" aria-hidden="true"/>VACP</b><span className="workspace"><FolderOutlined />移动预览工作空间</span></header>
    {enabled && <div className="preview-pet"><PetCompanion key={thread?.id ?? route.page} activity={bench.replying ? 'working' : 'idle'} inspect /></div>}
    {thread ? <ThreadView key={thread.id} thread={thread} bench={bench} /> :
      <div className="page-scroll" key={[route.page, route.id].join('/')}>
        {route.page === 'chat' && <ChatHome bench={bench} />}
        {route.page === 'team' && <TeamHome bench={bench} />}
        {route.page === 'agent' && (selectedDevice ? <DeviceDetail bench={bench} device={selectedDevice} /> : <Agents bench={bench} />)}
      </div>}
    <nav className="phone-nav" aria-label="应用导航">{pages.map(({ id, label, icon: Icon }) =>
      <button type="button" key={id} aria-current={route.page === id ? 'page' : undefined}
        onClick={() => bench.navigate({ page: id })}><span><Icon />{label}</span></button>)}</nav>
  </div>
}
