import type { Answer, DshQuestion } from './DshQuestionCard'
import type { Api } from './mobile/transport'
import { httpStatus } from './mobile/access-denied.ts'

// VAH exposes a single, fixed MCP decision only in the owner's personal chat.
export function isVahApproval(card:DshQuestion) {
  const item=card.items?.[0]
  return card.kind==='approval' && card.ownerOnly===true && card.items?.length===1 &&
    item?.id==='decision' && item.fixed===true && !item.multiSelect &&
    typeof item.detail==='string' && !!item.detail.trim() &&
    item.options?.length===2 && item.options[0]?.label==='允许一次' && item.options[1]?.label==='拒绝'
}

export async function submitVahApproval(api:Api,channel:string,card:DshQuestion,answers:Answer[]) {
  const [answer]=answers
  if(!channel.startsWith('agent-conversations/') || !isVahApproval(card) || answers.length!==1 ||
    answer.id!=='decision' || answer.custom!=='' || answer.selected.length!==1 ||
    !['允许一次','拒绝'].includes(answer.selected[0])) throw new Error('请选择本次调用的审批决定')
  try {
    await api(channel+'/question','PUT',{id:card.id,answers})
    return 'accepted'
  } catch(error) {
    if([403,404,409,410].includes(httpStatus(error)??0)) return 'expired'
    throw error
  }
}
