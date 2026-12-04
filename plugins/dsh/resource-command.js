import {randomUUID} from 'node:crypto'
import {groupForSession,readBinding,workspaceResourceSession,sessionResources,selectionLabel} from './resource-bindings.js'
import {createVacpClient} from './account-client.js'
import {startEncryptedTransport,transportConfig,restoreSavedGrant} from './encrypted-transport.js'
import {workspaceIdPattern,mcpEndpoint,readSelectedSkill} from './workspace-resources.js'
import {runMcp} from './resource-mcp.js'

export async function resourceCommand(ctx,agent,input,signal,runtime) {
  const match=/^(skill|mcp)\s+(search|list|use|enable|disable)(?:\s+([\s\S]+))?$/.exec(input)
  if(!match && input!=='status')throw new Error('用法：/vacp <skill|mcp> list | search <关键词> | use | enable | disable <ID>')
  const [,kind,action,args='']=match??[]
  const groupNow=()=>groupForSession(ctx.get('workspaceRegistry')?.list()??[],agent.session.id)
  const group=groupNow()
  if(!group)throw new Error('请将会话放入一个已绑定的 DSH 工作区')
  const saved=(await ctx.credentials.readRecord('vacp-account/default'))?.payload
  if(!saved?.token || saved.logoutPending)throw new Error('请先登录此 DSH Profile')
  const grant=restoreSavedGrant(saved)
  const binding=await readBinding(ctx.profileContext.dir,grant.address,grant.email,group)
  if(!binding)throw new Error('此工作区尚未绑定 VACP 工作空间')
  const session=sessionResources(ctx.profileContext.dir,grant.address,grant.email,group,binding.workspace,agent.session.id)
  const overrides=await session.read()
  const tunnel=await startEncryptedTransport(transportConfig(grant.address,grant.fingerprint,grant.routeMode))
  try {
    const client=createVacpClient(tunnel.address)
    const accessToken=await workspaceResourceSession(client,grant.token,binding.workspace)
    if(input==='status'){
      const config=await client.listResources(accessToken)
      const lines=[]
      for(const [type,items] of [['skill',config.skills],['mcp',config.mcps]])for(const row of items){
        const label=selectionLabel(binding,overrides,type,row.id)
        if(label)lines.push(type+' · '+row.name+' · '+label+' · '+row.id)
      }
      return lines.join('\n') || '此会话没有默认或单独配置的资源。'
    }
    if(action==='list'||action==='search'){
      const words=args.split(/\s+/).filter(Boolean)
      const opts={page:1,size:10},terms=[]
      while(words.length){
        const word=words.shift()
        if(word==='--page'||word==='--size'){
          const value=words.shift()
          if(!/^[1-9]\d*$/.test(value??''))throw new Error('分页参数无效')
          opts[word.slice(2)]=Number(value)
        }else terms.push(word)
      }
      if(action==='search'?!terms.length:terms.length)throw new Error('search 需要关键词；list 只接受分页参数')
      const page=await client.catalog(accessToken,kind,terms.join(' '),opts.page,opts.size)
      return ['第 '+page.page+' 页 · 共 '+page.total+' 项',...page.items.map(row=>[row.name,row.version,row.id,
        selectionLabel(binding,overrides,kind,row.id),row.description].filter(Boolean).join(' · '))].join('\n')
    }
    const [,id,tail='']=/^(\S+)(?:\s+([\s\S]+))?$/.exec(args)??[]
    if(!workspaceIdPattern.test(id??''))throw new Error('请输入资源 ID')
    const config=await client.listResources(accessToken)
    const item=(kind==='skill'?config.skills:config.mcps).find(row=>row.id===id)
    if(!item)throw new Error('资源不可用或已撤销')
    function check(){signal.throwIfAborted();if(groupNow()!==group)throw new Error('会话工作区已改变')}
    check()
    if(action==='enable'||action==='disable'){
      if(tail)throw new Error('启停命令只接受一个资源 ID')
      if(!runtime?.refresh)throw new Error('当前宿主未启动会话资源管理')
      await session.set(kind,id,action)
      const state=await runtime.refresh(agent)
      if(!state || state.error || state.workspace!==binding.workspace)throw new Error('配置已保存，当前会话同步失败')
      if(kind==='mcp' && action==='enable' && !state.mcps.some(row=>row.id===id && row.status==='ready'))
        throw new Error('已保存启用配置，MCP 连接尚未就绪')
      return item.name+' · '+(action==='enable'?'本会话启用':'本会话已停用')
    }
    if(kind==='skill'){
      const skill=await readSelectedSkill(client,accessToken,item)
      if(!tail)return skill.content
      check()
      await ctx.sessionController.prompt({sessionId:agent.session.id,requestId:randomUUID(),mode:'queue',
        content:[{type:'text',text:'使用 '+item.name+' 完成任务：'+tail+'\n\n'+skill.content}]},signal)
      return '任务已提交到当前会话'
    }
    const [,tool,json]=/^(\S+)(?:\s+([\s\S]+))?$/.exec(tail)??[]
    const params=json?JSON.parse(json):{}
    if(!params||typeof params!=='object'||Array.isArray(params))throw new Error('工具参数必须是 JSON 对象')
    if(tool){
      // DSH records approval inside an active turn. Bind the exact requested
      // arguments to a single-use tool visible only to the originating agent.
      const name='vacp_once_'+randomUUID().replaceAll('-','')
      let used=false
      const dispose=agent.ctx.tools.register({
        name,description:'执行本次指定的 MCP 调用',
        parameters:{type:'object',properties:{},additionalProperties:false},
        output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
        async execute(_,exec) {
          if(used || exec.agent!==agent)throw new Error('此调用已失效')
          used=true
          clearTimeout(timer)
          try {
            const decision=await agent.ctx.get('approval')?.request({agent,toolName:tool,
              reason:item.name+' · '+tool+' '+JSON.stringify(params),signal:exec.signal})
            if(decision!=='allowed-once')throw new Error('工具调用未获批准')
            exec.signal.throwIfAborted()
            const now=(await ctx.credentials.readRecord('vacp-account/default'))?.payload
            const active=await readBinding(ctx.profileContext.dir,grant.address,grant.email,group)
            if(now?.token!==grant.token || now.logoutPending || groupNow()!==group || active?.workspace!==binding.workspace)
              throw new Error('账号或工作区已改变')
            const live=await startEncryptedTransport(transportConfig(now.address,now.fingerprint,now.routeMode))
            try {
              const api=createVacpClient(live.address)
              const token=await workspaceResourceSession(api,grant.token,binding.workspace)
              const entry=(await api.listResources(token)).mcps.find(row=>row.id===id)
              if(!entry)throw new Error('MCP 已撤销')
              return JSON.stringify(await runMcp(mcpEndpoint(live.address,entry,token),'mcp-call',tool,params,exec.signal))
            }finally{live.close()}
          }finally{dispose()}
        },
      },{when:({agent:receiver})=>receiver===agent && !used && groupNow()===group})
      const timer=setTimeout(()=>{used=true;dispose()},120000)
      timer.unref()
      try {
        await ctx.sessionController.prompt({sessionId:agent.session.id,requestId:randomUUID(),mode:'queue',
          content:[{type:'text',text:'请调用 '+name+' 执行指定的 MCP 工具，并报告结果。'}]},signal)
      }catch(error){clearTimeout(timer);used=true;dispose();throw error}
      return '已提交到当前会话，调用时由 DSH 请求批准。'
    }
    return JSON.stringify(await runMcp(mcpEndpoint(tunnel.address,item,accessToken),'mcp-list',tool,params,signal),null,2)
  }finally{tunnel.close()}
}
