import { digest } from './crypto.js'

// Older hosts understand task binding only. They must never fall back to the room session.
export function projectSession(projectId:string|null|undefined,workspace:string,room:string,member:string,perTask:boolean) {
  if (!projectId) return {}
  return {projectId,binding:'task' as const,...(!perTask && {
    projectSessionKey:'p-'+digest([workspace,room,member,projectId].join(':'))
  })}
}
