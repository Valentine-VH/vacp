import { useEffect, useState } from 'react'
import { Alert, Button, Input, Modal, Space, Switch, Tag } from 'antd'
import type { Api } from './mobile/transport'
import { registrationPath, savePolicy, type Change, type Policy } from './registration-domains'

export function RegistrationDomains({ api, onSaving }:{ api:Api; onSaving:(saving:boolean)=>void }) {
  const [policy, setPolicy] = useState<Policy>()
  const [draft, setDraft] = useState<string[]>()
  const [input, setInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  useEffect(() => {
    let active = true
    api<Policy>(registrationPath).then(value => { if (active) setPolicy(value) })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '白名单读取失败') })
    return () => { active = false }
  }, [api])

  async function save(change:Change) {
    if (saving || !policy) return
    onSaving(true)
    setSaving(true)
    setError('')
    try {
      const result = await savePolicy(api, policy, change)
      setPolicy(result.policy)
      setConflict(result.conflict)
      setDraft(result.draft)
      setInput('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '白名单保存失败')
    } finally {
      onSaving(false)
      setSaving(false)
    }
  }

  function edit(domains?:string[]) {
    if (!domains || !draft) setConflict(false)
    setDraft(domains)
    setInput('')
    setError('')
  }

  const added = input.split(/[\s,，;；、]+/).filter(Boolean).map(value => value.replace(/^@/, '').toLowerCase())
  const combined = [...new Set([...(draft ?? []), ...added])]
  const warning = error ? <Alert type="error" title={error} showIcon /> :
    conflict && <Alert type="warning" showIcon role="alert"
      title={draft ? '其他窗口已更新白名单。已合并你的增删，请核对后再保存。' : '其他窗口已修改设置。已刷新白名单，本次开关操作未生效。'}
      description={policy?.enabled ? '当前白名单已开启。' : '当前白名单已关闭。'} />
  return <section className="system-setting" aria-labelledby="setting-domains">
    <div>
      <h2 id="setting-domains">注册邮箱域白名单</h2>
      <p>默认不限邮箱域。开启后仅允许使用名单内的邮箱域注册，已有账号仍可登录。</p>
    </div>
    <div className="system-setting-controls">
      <div className="system-setting-actions">
        <Switch aria-label="启用注册邮箱域白名单" checkedChildren="开启" unCheckedChildren="关闭"
          checked={policy?.enabled ?? false} disabled={!policy || saving} loading={(!policy && !error) || (saving && !draft)}
          onChange={enabled => void save({enabled})} />
        {policy && <>
          <span aria-live="polite">{policy.enabled ? '已启用' : '已配置'} {policy.domains.length} 个邮箱域</span>
          <Button disabled={saving} onClick={() => edit(policy.domains)}>编辑白名单</Button>
        </>}
      </div>
      {policy?.enabled && <div className="system-domain-list">
        {policy.domains.map(domain => <Tag key={domain}>{domain}</Tag>)}
      </div>}
      {!draft && warning}
    </div>
    {policy && draft && <Modal title="编辑注册邮箱域白名单" open okText={conflict ? '确认并保存' : '保存白名单'} cancelText="取消"
      confirmLoading={saving} cancelButtonProps={{disabled:saving}} okButtonProps={{disabled:!combined.length}}
      onCancel={() => { if (!saving) edit() }} onOk={() => void save({domains:combined})}>
      <Space orientation="vertical" size={14} style={{width:'100%',marginBlock:8}}>
        {warning}
        <span>按回车添加域名，多个域名用空格或逗号分隔。须完整匹配 @ 后的域名，子域名需单独添加。</span>
        <Space.Compact block>
          <Input aria-label="新增邮箱域" placeholder="例如 example.com、company.cn" value={input}
            disabled={saving} onChange={event => {setInput(event.target.value);setError('')}}
            onPressEnter={event => {if (!event.nativeEvent.isComposing && added.length) edit(combined)}} />
          <Button disabled={saving || !added.length} onClick={() => edit(combined)}>添加</Button>
        </Space.Compact>
        <Space wrap>
          <span>已添加 {draft.length} 个</span>
          <Button type="link" size="small" disabled={saving} onClick={() => edit(policy.commonDomains)}>恢复常用邮箱域</Button>
          <Button type="text" size="small" disabled={saving || !draft.length} onClick={() => edit([])}>清空</Button>
        </Space>
        {draft.length > 0 && <div className="system-domain-list system-domain-list--editing">
          {draft.map(domain => <Tag key={domain} closable={!saving}
            onClose={event => {
              event.preventDefault()
              setDraft(draft.filter(item => item !== domain))
              setError('')
            }}>{domain}</Tag>)}
        </div>}
        {!combined.length && <span>请至少保留一个邮箱域。若要允许所有邮箱注册，请关闭白名单。</span>}
      </Space>
    </Modal>}
  </section>
}
