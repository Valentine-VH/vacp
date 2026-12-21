import type {PoolClient} from 'pg'
import {BadRequestException} from '@nestjs/common'
import {randomUUID} from 'node:crypto'
import {field,uuid} from './identity.js'

type Change={name:string;status:string;diff?:string}
const commit=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{40,64}$/.test(value)?value:undefined

// Never persist arbitrary plugin metadata or unlimited patches.
export function readGitReport(value:unknown) {
  if (!value || typeof value!=='object') return
  const input=value as Record<string,unknown>
  const base=commit(input.base)
  if (!base || !Array.isArray(input.files)) return
  const files:Change[]=[]
  let left=32000,truncated=input.truncated===true||input.files.length>40
  for (const f of input.files.slice(0,40)) {
    if (typeof f?.name!=='string' || !f.name || f.name.length>320 || /[\\:\x00-\x1f]/.test(f.name) ||
        f.name.split('/').some((part:string)=>!part||part==='..'||part==='.') || !['added','modified','deleted'].includes(f.status)) continue
    const diff=typeof f.diff==='string'?f.diff.slice(0,Math.min(left,12000)).replaceAll('\0',''):undefined
    if (diff!==undefined) {
      if (f.diff.length>diff.length) truncated=true
      left-=diff.length
    }
    files.push({name:f.name,status:f.status,diff})
  }
  const branch=typeof input.branch==='string' && /^vacp\/[a-f0-9]{24}$/.test(input.branch)?input.branch:undefined
  return {base,head:commit(input.head),branch,files,truncated,incomplete:input.incomplete===true,
    skipped:typeof input.skipped==='number' && Number.isSafeInteger(input.skipped) && input.skipped>=0?input.skipped:0}
}

export function parallelPlan(value:unknown,primary:string|null) {
  if (value===undefined) return
  if (!Array.isArray(value) || value.length<2 || value.length>4) throw new BadRequestException('并行开发需要 2 至 4 名执行者')
  const plan=value.map(item=>{
    const agentId=field(item,'agentId',36,36).toLowerCase()
    if (!uuid.test(agentId)) throw new BadRequestException('并行成员无效')
    return {agentId,instruction:field(item,'instruction',1,500)}
  })
  const ids=new Set(plan.map(item=>item.agentId))
  if (ids.size!==plan.length || !primary || !ids.has(primary)) throw new BadRequestException('并行分工必须包含主执行者且成员不能重复')
  return plan
}

// The summary waits for every child and is run with the DSH read-only preset.
// Only task-bound workers on the sender's own host may share a parallel batch.
export async function queueParallel(db:PoolClient,plan:NonNullable<ReturnType<typeof parallelPlan>>,parent:{
  id:string;node:string;room:string;workspace:string;owner:string;primary:string;projectId:string|null;boardId:string|null;message:string
  input:string;modelAlias?:string;sender:string;quotedMessages:unknown[]
}) {
  const {rows}=await db.query(`SELECT a.member_id,a.display_name,a.instructions,a.config_version,a.duty,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',role.id,'name',role.name)),'[]'::jsonb)
      FROM vacp_team_roles role WHERE role.room_id=a.room_id AND role.id=ANY(a.role_ids)) AS roles
    FROM vacp_team_roster_v2 a JOIN vacp_available_team_nodes n ON n.id=a.node_id
    WHERE a.room_id=$1 AND a.node_id=$2 AND n.workspace_id=$3 AND n.owner_id=$4 AND n.dsh_team_members
      AND a.member_id=ANY($5::uuid[]) AND a.duty<>'reviewer'`,
    [parent.room,parent.node,parent.workspace,parent.owner,plan.map(item=>item.agentId)])
  if (rows.length!==plan.length) throw new BadRequestException('请使用同一台自有 DSH 设备上的执行成员')
  for (const item of plan) {
    const member=rows.find(m=>m.member_id===item.agentId)
    const input=parent.input+'\n\n你的分工\n'+item.instruction
    if (input.length>2000) throw new BadRequestException('任务内容和分工合计超过 2000 字符，请精简')
    const context={
      workspaceId:parent.workspace,roomId:parent.room,messageId:parent.message,requestedByUserId:parent.owner,
      parentTaskId:parent.id,delegatedByAgentId:parent.primary,targetAgentId:item.agentId,
      sender:{kind:'human',id:parent.owner,displayName:parent.sender},quotedMessages:parent.quotedMessages,
      canDelegate:false,memberName:member.display_name,memberVersion:member.config_version,binding:'task',
      duty:member.duty,roles:member.roles,instructions:member.instructions,
      ...(parent.projectId && {projectId:parent.projectId}),
      // The plugin keys worktrees by task and member. Boardless batches use the server-generated message UUID.
      boardTaskId:parent.boardId ?? parent.message,gitMode:'worktree',modelAlias:parent.modelAlias,
    }
    await db.query(`INSERT INTO vacp_mock_tasks(id,node_id,input,is_chat,team_context,dispatch_until,parent_task_id,delegation_key)
      VALUES($1,$2,$3,true,$4,now()+interval '10 minutes',$5,$6)`,[randomUUID(),parent.node,input,context,parent.id,item.agentId])
  }
}
