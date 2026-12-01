#!/usr/bin/env node
import { createVacpClient } from './account-client.js'
import { spawn } from 'node:child_process'
import { startEncryptedTransport, transportConfig } from './encrypted-transport.js'
import { mcpEndpoint, readSelectedSkill, selectedResources, workspaceIdPattern } from './workspace-resources.js'
import manifest from './package.json' with {type:'json'}

const usage='用法：vacp-dsh <工作空间 UUID> resources | skill <Skill ID> | skill-run <Skill ID> <任务> | mcp-list <MCP ID> | mcp-call <MCP ID> <工具名> [JSON 参数]'
const protocolVersions=['2025-11-25','2025-06-18','2025-03-26']

async function inputText(stream, max) {
  const chunks=[]
  let size=0
  for await (const chunk of stream) {
    size+=chunk.length
    if (size>max) throw new Error('输入过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function rpcResponse(response,id) {
  const type=response.headers.get('content-type')?.split(';')[0]
  const max=2*1024*1024
  if (type==='application/json') {
    if (!response.body) throw new Error('MCP 响应为空')
    const text=await inputText(response.body,max)
    const message=JSON.parse(text)
    if (message.id===id) return message
  } else if (type==='text/event-stream' && response.body) {
    const stream=response.body.getReader()
    const decoder=new TextDecoder()
    let partial='',size=0
    try {
      while (true) {
        const {done,value}=await stream.read()
        if (done) break
        size+=value.length
        if (size>max) throw new Error('MCP 响应过大')
        partial+=decoder.decode(value,{stream:true})
        for (let end=partial.match(/\r?\n\r?\n/);end;end=partial.match(/\r?\n\r?\n/)) {
          const data=partial.slice(0,end.index).split(/\r?\n/).filter(line=>line.startsWith('data:'))
            .map(line=>line.slice(5).trimStart()).join('\n')
          partial=partial.slice(end.index+end[0].length)
          if (!data) continue
          const message=JSON.parse(data)
          if (message.id===id) return message
          if (message.method && message.id!==undefined) throw new Error('此工具需要交互式 DSH 会话')
        }
      }
    } finally { await stream.cancel().catch(()=>{}) }
  } else await response.body?.cancel()
  throw new Error('MCP 未返回匹配的响应')
}

async function runMcp(endpoint,command,tool,parameters) {
  let protocol, sessionId, nextId=1
  const headers = new Headers({...endpoint.headers,Accept:'application/json, text/event-stream'})
  async function rpc(method,params) {
    const id=method.startsWith('notifications/') ? undefined : nextId++
    const response=await fetch(endpoint.url,{
      method:'POST',redirect:'error',headers:{...Object.fromEntries(headers),'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id,method,params}),signal:AbortSignal.timeout(45_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('MCP 请求失败 · HTTP '+response.status)
    }
    if (id===undefined) {await response.body?.cancel();return}
    if (method==='initialize') sessionId=response.headers.get('mcp-session-id')
    const message=await rpcResponse(response,id)
    if (message.error || !message.result) throw new Error('MCP 调用失败 · '+String(message.error?.code??'无结果'))
    return message.result
  }
  try {
    const ready=await rpc('initialize',{protocolVersion:protocolVersions[0],capabilities:{},clientInfo:{name:'vacp-dsh',version:manifest.version}})
    protocol=ready.protocolVersion
    if (!protocolVersions.includes(protocol)) throw new Error('MCP 协议版本不兼容')
    if (sessionId) {
      if (!/^[!-~]{1,750}$/.test(sessionId)) throw new Error('MCP 会话标识无效')
      headers.set('Mcp-Session-Id',sessionId)
    }
    headers.set('MCP-Protocol-Version',protocol)
    await rpc('notifications/initialized')
    if (command==='mcp-call') return await rpc('tools/call',{name:tool,arguments:parameters})
    const tools=[]
    let cursor
    for (let page=0;page<16;page++) {
      const result=await rpc('tools/list',cursor ? {cursor} : {})
      if (!Array.isArray(result.tools)) throw new Error('MCP 工具列表无效')
      tools.push(...result.tools)
      if (!result.nextCursor) return {tools}
      cursor=result.nextCursor
    }
    throw new Error('MCP 工具列表超过分页限制')
  } finally {
    if (headers.has('Mcp-Session-Id')) {
      await fetch(endpoint.url,{method:'DELETE',headers,redirect:'error',signal:AbortSignal.timeout(2500)})
        .then(response=>response.body?.cancel()).catch(()=>{})
    }
  }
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

async function main([workspace,command,id,tool,args,...rest]) {
  if (workspace==='--help' || !workspace) {console.log(usage);return}
  if (!workspaceIdPattern.test(workspace) || rest.length || !['resources','skill','skill-run','mcp-list','mcp-call'].includes(command) ||
    (command!=='resources' && !workspaceIdPattern.test(id??'')) ||
    (command==='mcp-call' && (!tool || tool.length>200)) ||
    (command==='skill-run' && (!tool?.trim() || tool.length>8000 || args!==undefined)) ||
    (!['mcp-call','skill-run'].includes(command) && tool) || (command==='resources' && id)) throw new Error(usage)
  workspace=workspace.toLowerCase()
  id=id?.toLowerCase()
  const parameters=args ? JSON.parse(args) : {}
  if (!parameters || typeof parameters!=='object' || Array.isArray(parameters)) throw new Error('MCP 参数必须是 JSON 对象')
  const {VACP_URL,VACP_FINGERPRINT,VACP_DSH_EMAIL,VACP_DSH_WORKSPACE_TOKEN}=process.env
  if (!VACP_URL || (!VACP_DSH_WORKSPACE_TOKEN && (!VACP_DSH_EMAIL || process.stdin.isTTY))) {
    throw new Error('请设置 VACP_URL 与工作空间令牌，或设置 VACP_DSH_EMAIL 并通过标准输入传入密码')
  }
  const tunnel=await startEncryptedTransport(transportConfig(VACP_URL,VACP_FINGERPRINT))
  const client=createVacpClient(tunnel.address)
  let ephemeral
  try {
    let token=VACP_DSH_WORKSPACE_TOKEN
    if (!token) {
      const password=(await inputText(process.stdin,512)).replace(/\r?\n$/,'')
      if (!password) throw new Error('未提供密码')
      ephemeral=(await client.login({email:VACP_DSH_EMAIL,password,device:'VACP DSH CLI',version:manifest.version})).accountToken
      token=(await client.connectWorkspace(ephemeral,workspace,'resources')).accessToken
    }
    const config=await client.listResources(token)
    const {skills,mcps}=selectedResources(config,workspace)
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
