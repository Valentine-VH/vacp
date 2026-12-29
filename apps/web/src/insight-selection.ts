export type InsightMode='skill'|'experience'|'summary'|'discover'
export type ChatSource={id:string;scope:string;group?:string;title:string;updatedAt?:number;lastSeq?:number;running?:boolean;blank?:boolean;writable?:boolean}
export type InsightTarget={device:string;scope:string;group:string}
export type SourceMessage={seq:number;role:'user'|'assistant';text:string}
export function insightPath(workspace?:string) {
  return (workspace?'workspaces/'+encodeURIComponent(workspace)+'/':'')+'conversation-insights'
}
export function projectSources(current:ChatSource,catalogue:ChatSource[],own:boolean) {
  return catalogue.filter(row=>row.scope===current.scope && row.group===current.group &&
    !row.blank && (own || row.writable!==false)).sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0))
}
export function recentSources(rows:ChatSource[]) {
  return rows.filter(row=>!row.running).slice(0,8)
}
export function analysisRequest(target:InsightTarget,mode:InsightMode,ids:string[],seqs?:number[],routeId?:string) {
  if(ids.length<(mode==='discover'?2:1) || ids.length>8 || new Set(ids).size!==ids.length)
    throw new Error(mode==='discover'?'请选择 2 至 8 条会话':'请选择 1 至 8 条会话')
  if(seqs && (!seqs.length || ids.length!==1 || seqs.length>192)) throw new Error('请选择 1 至 192 条消息')
  return {device:target.device,scope:target.scope,group:target.group,mode,
    sessions:ids.map(id=>seqs?{id,seqs}:{id}),...(routeId?{routeId}:{})}
}
