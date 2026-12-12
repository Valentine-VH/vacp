import type { DshCommand } from './dsh-chat-rounds'

export type DshMenuItem = DshCommand & { kind: 'command' | 'file' | 'model' }
type MenuOptions = { bulb: boolean; file: boolean; model: boolean }

/** 只有空草稿或正在补全的首个 token 可以被替换。未知路径、正文和参数不转为命令参数。 */
export function insertDshCommand(text: string, name: string, commands: readonly DshCommand[] = [{ name, description: '' }]) {
  if (!text.trim() || text === '/' || (text.startsWith('/') && !/\s/.test(text) &&
      commands.some(command => command.name.startsWith(text.slice(1).toLowerCase())))) return '/' + name + ' '
  return text
}

export function commandMenuItems(text: string, commands: readonly DshCommand[], options: MenuOptions) {
  if (!options.bulb && (!text.startsWith('/') || /\s/.test(text))) return []
  const prefix = options.bulb ? '' : text.slice(1).toLowerCase()
  const items: DshMenuItem[] = []
  const seen = new Set<string>()
  function add(item: DshMenuItem) {
    if (!item.name.startsWith(prefix) || seen.has(item.name)) return
    seen.add(item.name)
    items.push(item)
  }
  for (const command of commands) add({ ...command, kind: 'command' })
  if (options.file) add({ kind: 'file', name: 'file', description: '添加附件' })
  if (options.model) add({ kind: 'model', name: 'model', description: '选择模型与思考等级' })
  return items
}

export function menuKeyAction(event: {
  key: string; isComposing?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean
}) {
  if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
  switch (event.key) {
    case 'ArrowDown': return 'next'
    case 'ArrowUp': return 'previous'
    case 'Escape': return 'close'
    case 'Enter':
    case 'Tab': return 'pick'
  }
}
