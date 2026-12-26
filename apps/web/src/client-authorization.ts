export const clientNames = { android: 'VACP 安卓 App', dsh: 'DeepSeek Harness 插件', 'va-harness': 'Vector Agent Harness 模型插件' } as const

export function readRequest(value: string) {
  const match = /^(android|dsh|va-harness):([a-f0-9]{64})$/.exec(value.replace(/\s/g,''))
  return match ? {client: match[1] as keyof typeof clientNames, challenge: match[2]} : undefined
}

export function grantRequest(request: NonNullable<ReturnType<typeof readRequest>>, userId: string) {
  return {...request, userId, console: request.client==='dsh'}
}
