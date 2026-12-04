#!/usr/bin/env node
import { createVacpClient } from './account-client.js'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import {runMcp,inputText} from './resource-mcp.js'
import {effectiveResources,readBinding,selectionLabel,sessionResources} from './resource-bindings.js'
import {join} from 'node:path'
import {homedir} from 'node:os'
import { spawn } from 'node:child_process'
import { startEncryptedTransport, transportConfig } from './encrypted-transport.js'
import { mcpEndpoint, readSelectedSkill, selectedResources, workspaceIdPattern } from './workspace-resources.js'
import manifest from './package.json' with {type:'json'}

const usage='vacp-dsh workspaces\nvacp-dsh <工作空间 UUID> models | resources | skill <Skill ID> | skill-run <Skill ID> <任务> | mcp-list <MCP ID> | mcp-call <MCP ID> <工具名> [JSON 参数]\nvacp-dsh <工作空间 UUID> <skill|mcp> list [--page N --size N] | search <关键词> [--page N --size N] | use <ID> [任务或工具及 JSON 参数]\n已绑定的 DSH 工作区可用 --dsh-workspace <ID> 代替 VACP 工作空间 UUID。设置 VACP_DSH_PROFILE_DIR 可选择配置目录。\n设置 VACP_URL、VACP_FINGERPRINT 和 VACP_DSH_EMAIL；终端将隐藏输入密码，也支持通过标准输入传入。工作空间资源也可使用 VACP_DSH_WORKSPACE_TOKEN。'
async function readPassword() {
  if (!process.stdin.isTTY) return (await inputText(process.stdin,512)).replace(/\r?\n$/,'')
  const silent=new Writable({write(_chunk,_encoding,done){done()}})
  const prompt=createInterface({input:process.stdin,output:silent,terminal:true,historySize:0})
  const cancel=new AbortController()
  prompt.once('SIGINT',()=>cancel.abort())
  process.stderr.write('VACP 密码：')
  try {return await prompt.question('',{signal:cancel.signal})}
  finally {prompt.close();silent.end();process.stderr.write('\n')}
}

function runSkill(skill,task) {
  const env={...process.env}
  delete env.VACP_DSH_WORKSPACE_TOKEN
  delete env.VACP_DSH_EMAIL
  const windows=process.platform==='win32'
  const child=spawn(windows ? 'dsh --profile headless' : 'dsh',windows ? [] : ['--profile','headless'],{
    shell:windows,env,stdio:['pipe','inherit','inherit'],
  })
  return new Promise((resolve,reject)=>{
    child.once('error',()=>reject(new Error('无法启动 DSH，请确认 dsh 命令已加入 PATH')))
    child.stdin.on('error',error=>{if (error.code!=='EPIPE') reject(error)})
    child.once('close',code=>{process.exitCode=code??1;resolve()})
    child.stdin.end('使用下列已审核 Skill 完成任务。\n\n任务：'+task+'\n\nSkill 内容：\n'+skill.content+'\n')
  })
}

async function main(argv) {
  let binding
  let session
  if(argv[0]==='--dsh-workspace'){
    const [,group,...commands]=argv
    const {VACP_URL,VACP_DSH_EMAIL,DSH_HOME,VACP_DSH_PROFILE_DIR}=process.env
    if(!group || !VACP_URL || !VACP_DSH_EMAIL)throw new Error('请指定 DSH 工作区、服务地址与账号')
    const profile=VACP_DSH_PROFILE_DIR ?? join(DSH_HOME??join(homedir(),'.dsh'),'profiles','desktop')
    binding=await readBinding(profile,VACP_URL,VACP_DSH_EMAIL,group)
    if(!binding?.workspace) throw new Error('此 DSH 工作区尚未绑定 VACP 工作空间')
    if(commands[0]==='--session'){
      const sessionId=commands[1]
      if(!sessionId || sessionId.startsWith('--'))throw new Error('请指定 DSH 会话 ID')
      session=sessionResources(profile,VACP_URL,VACP_DSH_EMAIL,group,binding.workspace,sessionId)
      commands.splice(0,2)
    }
    argv=[binding.workspace,...commands]
  }
  let [workspace,command,id,tool,args,...rest]=argv
  const kind=command
  let query
  if (['skill','mcp'].includes(kind) && ['list','search','use'].includes(id)) {
    const action=id
    const parts=argv.slice(3)
    if (action==='use') {
      id=parts.shift()
      if (kind==='skill') {
        command=parts.length?'skill-run':'skill'
        tool=parts.join(' ')
        args=undefined; rest=[]
      } else {
        command=parts.length?'mcp-call':'mcp-list'
        ;[tool,args,...rest]=parts
      }
    } else {
      const q=action==='search'?parts.shift():''
      if (action==='search' && (!q || q.startsWith('--'))) throw new Error('请输入搜索关键词')
      query={q,page:1,size:10}
      while(parts.length) {
        const flag=parts.shift(),value=parts.shift()
        if (!['--page','--size'].includes(flag) || !/^[1-9]\d*$/.test(value??'')) throw new Error('分页参数无效')
        query[flag.slice(2)]=Number(value)
      }
      if (!workspaceIdPattern.test(workspace) || query.size>50 || query.page>9999999) throw new Error('工作空间或分页无效')
    }
  }
  if (workspace==='--help' || !workspace) {console.log(usage+'\nvacp-dsh --dsh-workspace <ID> --session <会话ID> status | <skill|mcp> enable|disable <资源ID>');return}
  const directory=workspace==='workspaces' && command===undefined
  const models=workspaceIdPattern.test(workspace) && command==='models' && id===undefined
  const toggle=['skill','mcp'].includes(kind) && ['enable','disable'].includes(argv[2])
  const status=command==='status'
  if(toggle||status){
    if(!session || (toggle ? argv.length!==4 || !workspaceIdPattern.test(tool) : argv.length!==2))
      throw new Error('请使用 --dsh-workspace <ID> --session <会话ID> 并指定有效命令')
  }else if (!directory && !models && !query) {
    if (!workspaceIdPattern.test(workspace) || rest.length || !['resources','skill','skill-run','mcp-list','mcp-call'].includes(command) ||
      (command!=='resources' && !workspaceIdPattern.test(id??'')) ||
      (command==='mcp-call' && (!tool || tool.length>200)) ||
      (command==='skill-run' && (!tool?.trim() || tool.length>8000 || args!==undefined)) ||
      (!['mcp-call','skill-run'].includes(command) && tool) || (command==='resources' && id)) throw new Error(usage)
  }
  workspace=workspace.toLowerCase()
  id=id?.toLowerCase()
  const parameters=!query && args ? JSON.parse(args) : {}
  if (!parameters || typeof parameters!=='object' || Array.isArray(parameters)) throw new Error('MCP 参数必须是 JSON 对象')
  const {VACP_URL,VACP_FINGERPRINT,VACP_DSH_EMAIL,VACP_DSH_WORKSPACE_TOKEN}=process.env
  const needsAccount=directory || models || !VACP_DSH_WORKSPACE_TOKEN
  if (!VACP_URL || (needsAccount && !VACP_DSH_EMAIL)) throw new Error(usage)
  const tunnel=await startEncryptedTransport(transportConfig(VACP_URL,VACP_FINGERPRINT,process.env.VACP_ROUTE_MODE))
  const client=createVacpClient(tunnel.address)
  let ephemeral
  try {
    let token=directory || models ? undefined : VACP_DSH_WORKSPACE_TOKEN
    if (!token) {
      const password=await readPassword()
      if (!password) throw new Error('未提供密码')
      ephemeral=(await client.login({email:VACP_DSH_EMAIL,password,device:'VACP DSH CLI',version:manifest.version})).accountToken
      if (directory || models) {
        const spaces=await client.listWorkspaces(ephemeral)
        if (directory) console.log(JSON.stringify(spaces.map(({id,name,role})=>({id,name,role})),null,2))
        else {
          const selected=spaces.find(item=>item.id===workspace)
          if (!selected) throw new Error('当前账号无法访问此工作空间')
          console.log(JSON.stringify(selected.models??[],null,2))
        }
        return
      }
      token=(await client.connectWorkspace(ephemeral,workspace,'resources')).accessToken
    }
    const overrides=session && await session.read()
    const effective=overrides?effectiveResources(binding,overrides):binding
    if (query) {
      const page=await client.catalog(token,kind,query.q,query.page,query.size)
      if (page.workspaceId!==workspace) throw new Error('工作空间不匹配')
      if (binding) {
        const defaults=new Set(kind==='skill'?effective.skillIds:effective.mcpIds)
        page.items=page.items.map(item=>({...item,selected:defaults.has(item.id),
          ...(overrides && {selection:selectionLabel(binding,overrides,kind,item.id)})}))
      }
      console.log(JSON.stringify(page,null,2))
      return
    }
    const config=await client.listResources(token)
    if (config.workspaceId!==workspace || config.plugin!=='dsh') throw new Error('工作空间不匹配')
    if(toggle){
      const resourceId=tool.toLowerCase()
      if(!(kind==='skill'?config.skills:config.mcps).some(item=>item.id===resourceId))throw new Error('资源不可用或已撤销')
      await session.set(kind,resourceId,id)
      console.log(JSON.stringify({kind,id:resourceId,enabled:id==='enable'}))
      return
    }
    if(status){
      const rows=[]
      for(const [type,items] of [['skill',config.skills],['mcp',config.mcps]])for(const item of items){
        const selection=selectionLabel(binding,overrides,type,item.id)
        if(selection)rows.push({kind:type,id:item.id,name:item.name,selection})
      }
      console.log(JSON.stringify(rows,null,2))
      return
    }
    const {skills,mcps}=argv[2]==='use' ? config : selectedResources(effective ? {...config,defaults:effective} : config,workspace)
    if (command==='resources') {
      console.log(JSON.stringify({skills,mcps:mcps.map(({id,name,mode})=>({id,name,mode}))},null,2))
    } else if (command==='skill' || command==='skill-run') {
      const chosen=skills.find(item=>item.id===id)
      if (!chosen) throw new Error('Skill 未在此工作空间默认启用')
      const skill=await readSelectedSkill(client,token,chosen)
      if (command==='skill-run') await runSkill(skill,tool)
      else console.log(skill.content)
    } else {
      const chosen=mcps.find(item=>item.id===id)
      if (!chosen) throw new Error('MCP 未在此工作空间默认启用')
      const result=await runMcp(mcpEndpoint(tunnel.address,chosen,token),command,tool,parameters)
      console.log(JSON.stringify(result,null,2))
      if (result.isError===true) process.exitCode=1
    }
  } finally {
    if (ephemeral) await client.logout(ephemeral).catch(()=>{})
    tunnel.close()
  }
}

main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
