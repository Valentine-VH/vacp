import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, Header, HttpCode, HttpException, NotFoundException, Param, Post, Req } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { actor, field, uuid } from './identity.js'
import { inTransaction, pool } from './database.js'
import { digest } from './crypto.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'
import { analysisModel, runAnalysisModel } from './model-gateway.js'
import { openInsightSource } from './agent-conversations.js'
import { analysisPrompt, analyzeLocal, parseAnalysis, redact, type Mode, type Source, type Existing } from './conversation-analysis.js'

type Request=WorkspaceRequest
type Selection={id:string;seqs?:number[]}
type Ref={session:string;scope:string;device:string;group:string;title:string;plugin:string;from:number;to:number;seqs?:number[]}
type Note=Existing & {kind:Exclude<Mode,'discover'>;reason:string;sources:Ref[];matchId?:string;updatedAt:Date}
const columns='id,kind,name,description,content,reason,sources,match_id AS "matchId",updated_at AS "updatedAt"'
const own='user_id=$1 AND workspace_id IS NOT DISTINCT FROM $2::uuid'
const busy=new Set<string>()
const validSeq=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0 && value<Number.MAX_SAFE_INTEGER
const allowedScope=(scope:unknown,workspace?:string)=>scope==='default' || !!workspace && workspace===scope
const record=(v:unknown):Record<string,unknown>=>typeof v==='object' && v!==null ? v as Record<string,unknown> : {}
function checkId(id:string) {
  if(!uuid.test(id)) throw new NotFoundException()
}

async function access(req:Request,workspace?:string) {
  return workspace ? requireWorkspaceAccess(req,workspace) : actor(req)
}

function selections(value:unknown,mode:Mode):Selection[] {
  if(!Array.isArray(value) || value.length>8 || value.length<(mode==='discover'?2:1))
    throw new BadRequestException('请选取同一项目的会话，最多 8 条。发现重复经验至少需要 2 条。')
  const seen=new Set<string>()
  return value.map(row=>{
    const id=field(row,'id',1,160),seqs=record(row).seqs
    if(seen.has(id)) throw new BadRequestException('请勿重复选择会话')
    seen.add(id)
    if(seqs===undefined) return {id}
    if(!Array.isArray(seqs) || !seqs.length || seqs.length>192 || !seqs.every(validSeq))
      throw new BadRequestException('请选择 1 至 192 条消息')
    return {id,seqs:[...new Set(seqs)]}
  })
}

// Host histories are paged backwards. Gaps in DSH sequence numbers are normal.
// No attachments, reasoning, tool arguments, cache tags or credentials are forwarded.
async function collect(source:Awaited<ReturnType<typeof openInsightSource>>,selection:Selection,budget:number) {
  const {id,seqs}=selection
  const wanted=seqs && new Set(seqs)
  const texts=new Map<number,Source['messages'][number]>()
  let before=seqs ? Math.max(...seqs)+1 : undefined
  let truncated=false
  for(let i=0;i<4;i++) {
    const page=await source.page(id,before)
    for(const {seq,role,text} of page.messages.slice().sort((a,b)=>b.seq-a.seq)) {
      if(texts.has(seq) || (before!==undefined && seq>=before) || (wanted && !wanted.has(seq)) || !text.trim()) continue
      const message={seq,role,text:redact(text)}
      const bytes=Buffer.byteLength(JSON.stringify(message))+1
      if(bytes>budget) {
        if(wanted) throw new BadRequestException('选中的消息过长，请缩小范围')
        truncated=true
        if(budget>450) {
          message.text=Buffer.from(message.text).subarray(0,Math.floor((budget-140)/2)).toString('utf8').replace(/�$/,'')+'…（已截断）'
          texts.set(seq,message)
        }
        break
      }
      texts.set(seq,message)
      budget-=bytes
    }
    if(truncated || !page.hasMore || (wanted && texts.size===wanted.size)) break
    if(i===3 || page.before===undefined || (before!==undefined && page.before>=before)) { truncated=true; break }
    before=page.before
  }
  if(wanted && texts.size!==wanted.size)
    throw new ConflictException('所选消息已变化或跨度过大，请刷新并缩小选择范围')
  const messages=[...texts.values()].sort((a,b)=>a.seq-b.seq)
  if(!messages.length) throw new BadRequestException('选中的会话没有可提炼的文本，请调整选择')
  return {messages,truncated}
}

function fields(input:unknown,max=52) {
  const name=field(input,'name',1,max),description=field(input,'description',1,250),content=field(input,'content',1,32000)
  if(/[\x00-\x1f\x7f]/.test(name+description) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content) || Buffer.byteLength(content)>64000)
    throw new BadRequestException('内容含控制字符或正文超过 64 KB')
  return {name,description,content}
}

function references(value:unknown,workspace?:string):Ref[] {
  if(!Array.isArray(value) || !value.length || value.length>8) throw new BadRequestException('无效的会话来源')
  return value.map(item=>{
    const {plugin,from,to,seqs}=record(item),scope=field(item,'scope',1,36)
    if(!allowedScope(scope,workspace) || (plugin!=='dsh' && plugin!=='va-harness') || !validSeq(from) || !validSeq(to) || from>to)
      throw new BadRequestException('无效的会话来源')
    if(seqs!==undefined && (!Array.isArray(seqs) || seqs.length>192 || seqs[0]!==from || seqs.at(-1)!==to ||
      !seqs.every((n,i)=>validSeq(n) && (!i || n>seqs[i-1])))) throw new BadRequestException('无效的消息序号')
    return {title:redact(field(item,'title',1,250)),session:field(item,'session',1,160),
      device:field(item,'device',1,320),group:field(item,'group',1,160),scope,plugin,from,to,...(seqs?{seqs}:{})}
  })
}
const revision=(row:Existing)=>digest(JSON.stringify([row.id,row.name,row.description,row.content]))

@Controller(['api/v1/workspaces/:workspace/conversation-insights','api/v1/conversation-insights'])
export class ConversationInsightsController {
  @Get()
  @Header('Cache-Control','no-store')
  async settings(@Req() req:Request,@Param('workspace') workspace?:string) {
    const user=await access(req,workspace)
    if(!workspace) return {model:null,canShare:false,workspaceName:'个人'}
    const {rows:[details]}=await pool.query(`SELECT name AS "workspaceName",vacp_can_maintain_workspace(id,$2) AS "canShare"
      FROM vacp_workspaces WHERE id=$1`,[workspace,user.id])
    return {...details,model:await analysisModel(workspace,user.id)}
  }

  @Post('analyze')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async analyze(@Req() req:Request,@Param('workspace') workspace:string|undefined,@Body() body:unknown) {
    const user=await access(req,workspace)
    const {mode,routeId}=record(body)
    const scope=field(body,'scope',1,36),device=field(body,'device',1,320),group=field(body,'group',1,160)
    if(!allowedScope(scope,workspace)) throw new ForbiddenException('不能跨空间提炼会话')
    if(mode!=='skill' && mode!=='experience' && mode!=='summary' && mode!=='discover')
      throw new BadRequestException('未知提炼方式')
    if(routeId!==undefined && (!workspace || typeof routeId!=='string' || !uuid.test(routeId)))
      throw new BadRequestException('无效的提炼模型')
    const selected=selections(record(body).sessions,mode)
    if(busy.has(user.id)) throw new HttpException('正在提炼其他会话，请稍后再试',429)
    busy.add(user.id)
    try {
      const grant=await openInsightSource(req,user.id,scope,device,group,selected.map(v=>v.id))
      const refs:Ref[]=[],sources:Source[]=[]
      let truncated=false
      for(const [index,selection] of selected.entries()) {
        const result=await collect(grant,selection,Math.floor(60000/selected.length))
        truncated ||= result.truncated
        const title=redact(grant.titles[index]).trim().slice(0,250) || '未命名会话'
        const messages=result.messages
        refs.push({title,session:selection.id,scope,device,group,plugin:grant.plugin,
          from:messages[0].seq,to:messages.at(-1)!.seq,...(selection.seqs?{seqs:messages.map(m=>m.seq)}:{})})
        sources.push({title,messages})
      }
      await grant.check()
      await access(req,workspace)
      const existing=workspace && (mode==='discover'||mode==='skill') ? (await pool.query<Existing>(
        `SELECT id,name,description,content FROM vacp_skills WHERE workspace_id=$1 AND origin IS NULL ORDER BY name LIMIT 500`,[workspace])).rows : []
      let candidates
      if(typeof routeId==='string' && workspace) {
        const raw=await runAnalysisModel(workspace,user.id,routeId,analysisPrompt(mode,sources,existing))
        await grant.check()
        await access(req,workspace)
        try { candidates=parseAnalysis(raw,mode,sources,existing) }
        catch {throw new BadGatewayException('模型返回的提炼结果格式无效，请重试或使用规则整理')}
      } else candidates=analyzeLocal(mode,sources,existing)
      return {truncated,candidates:candidates.map(({sourceIndexes,...note})=>({...note,sources:sourceIndexes.map(i=>refs[i])}))}
    } finally { busy.delete(user.id) }
  }

  @Get('notes')
  @Header('Cache-Control','no-store')
  async notes(@Req() req:Request,@Param('workspace') workspace?:string) {
    const user=await access(req,workspace)
    return (await pool.query(`SELECT id,kind,name,description,updated_at AS "updatedAt",sources->0->>'title' AS "sourceTitle"
      FROM vacp_conversation_notes WHERE ${own} ORDER BY updated_at DESC,id`,[user.id,workspace])).rows
  }

  @Get('notes/:id')
  @Header('Cache-Control','no-store')
  async note(@Req() req:Request,@Param('workspace') workspace:string|undefined,@Param('id') id:string) {
    const user=await access(req,workspace)
    checkId(id)
    const {rows:[note]}=await pool.query<Note>(`SELECT ${columns} FROM vacp_conversation_notes WHERE ${own} AND id=$3`,
      [user.id,workspace,id])
    if(!note) throw new NotFoundException()
    return note
  }

  @Post('notes')
  @Header('Cache-Control','no-store')
  async save(@Req() req:Request,@Param('workspace') workspace:string|undefined,@Body() body:unknown) {
    const user=await access(req,workspace)
    const {kind,id,updatedAt,matchId}=record(body)
    if(kind!=='skill' && kind!=='experience' && kind!=='summary') throw new BadRequestException('无效的条目类型')
    const {name,description,content}=fields(body)
    const reason=field(body,'reason',1,500),sources=references(record(body).sources,workspace)
    if(matchId!=null && (typeof matchId!=='string' || !uuid.test(matchId) || !workspace || kind!=='skill' ||
      !(await pool.query('SELECT 1 FROM vacp_skills WHERE workspace_id=$1 AND id=$2 AND origin IS NULL',[workspace,matchId])).rowCount))
      throw new BadRequestException('匹配的技能已不可用')
    const fingerprint=digest(JSON.stringify([kind,content,sources.map(s=>
      JSON.stringify([s.device,s.scope,s.group,s.session,s.from,s.to,s.seqs])).sort()]))
    const args=[user.id,workspace,kind,name,description,content,reason,JSON.stringify(sources),matchId,fingerprint]
    let result
    if(id!==undefined) {
      if(typeof id!=='string' || !uuid.test(id) || typeof updatedAt!=='string' || !Number.isFinite(Date.parse(updatedAt)))
        throw new BadRequestException('缺少有效的版本信息')
      result=pool.query<Note>(`UPDATE vacp_conversation_notes SET kind=$3,name=$4,description=$5,content=$6,
        reason=$7,sources=$8,match_id=$9,fingerprint=$10,updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 millisecond')
        WHERE ${own} AND id=$11 AND updated_at=$12 RETURNING ${columns}`,[...args,id,new Date(updatedAt)])
    } else {
      result=pool.query<Note>(`INSERT INTO vacp_conversation_notes(user_id,workspace_id,kind,name,description,content,reason,sources,match_id,fingerprint,id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${columns}`,[...args,randomUUID()])
    }
    const {rows:[note]}=await result.catch(error=>{
      if(error.code==='23505') throw new ConflictException('内容已保存在个人记录中')
      throw error
    })
    if(!note) throw new ConflictException('记录已变化或被删除，请重新打开')
    return note
  }

  @Delete('notes/:id')
  @HttpCode(204)
  async remove(@Req() req:Request,@Param('workspace') workspace:string|undefined,@Param('id') id:string) {
    const user=await access(req,workspace)
    checkId(id)
    if(!(await pool.query(`DELETE FROM vacp_conversation_notes WHERE ${own} AND id=$3`,[user.id,workspace,id])).rowCount)
      throw new NotFoundException()
  }

  @Get('skills/:id')
  @Header('Cache-Control','no-store')
  async original(@Req() req:Request,@Param('workspace') workspace:string,@Param('id') id:string) {
    await requireWorkspaceAccess(req,workspace,'tools')
    checkId(id)
    const {rows:[skill]}=await pool.query<Existing>(
      'SELECT id,name,description,content FROM vacp_skills WHERE workspace_id=$1 AND id=$2 AND origin IS NULL',[workspace,id])
    if(!skill) throw new NotFoundException('未找到自有技能')
    return {...skill,revision:revision(skill)}
  }

  @Post('share')
  async share(@Req() req:Request,@Param('workspace') workspace:string,@Body() body:unknown) {
    const user=await requireWorkspaceAccess(req,workspace,'tools')
    const {replace}=record(body)
    const {name,description,content}=fields(body,replace?80:52)
    if(/[\\/]/.test(name) && !replace) throw new BadRequestException('请修改技能名称')
    return inTransaction(async db=>{
      if(replace!==undefined) {
        const id=field(replace,'id',36,36)
        checkId(id)
        const {rows:[old]}=await db.query<Existing>(`SELECT id,name,description,content FROM vacp_skills
          WHERE id=$1 AND workspace_id=$2 AND origin IS NULL AND vacp_can_maintain_workspace($2,$3) FOR UPDATE`,[id,workspace,user.id])
        if(!old || old.name!==name || revision(old)!==record(replace).revision)
          throw new ConflictException('技能已变化，请重新预览后再提交')
        await db.query('UPDATE vacp_skills SET description=$1,content=$2 WHERE id=$3',[description,content,id])
        return {id}
      }
      const id=randomUUID()
      const saved=await db.query(`INSERT INTO vacp_skills(id,workspace_id,name,description,content)
        SELECT $1,$2,$3,$4,$5 WHERE vacp_can_maintain_workspace($2,$6)
        ON CONFLICT(workspace_id,name) DO NOTHING`,[id,workspace,name,description,content,user.id])
      if(!saved.rowCount) throw new ConflictException('技能名称已存在或无写入权限，请重新确认')
      return {id}
    })
  }
}
