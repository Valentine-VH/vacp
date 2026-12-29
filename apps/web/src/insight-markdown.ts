type TextFields = { name:string; description:string; content:string }
export type ExistingSkill = TextFields & {id:string;revision:string}
export type ShareMode = 'new'|'append'|'replace'

// Quoted, single-line YAML scalars also work with VAH's line-based metadata reader.
function scalar(value:string) {
  const line=value.trim().replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g,' ')
  return line.includes('"') && !line.includes("'") ? "'"+line+"'" : JSON.stringify(line)
}

export function insightMarkdown(note:TextFields & {kind:'skill'|'experience'|'summary'}) {
  const {name,description,content}=note
  const header=note.kind==='skill'
    ? ['---','name: '+scalar(name),'description: '+scalar(description),'---'].join('\n')
    : '# '+name.trim()+'\n\n'+description.trim()
  return header+'\n\n'+content.trim()+'\n'
}

// Keep the private note, source references and analysis rationale out of the shared request.
export function shareDraft(note:TextFields,mode:ShareMode,old?:ExistingSkill) {
  const name=note.name.trim(),description=note.description.trim(),content=note.content.trim()
  if(mode==='new')return {name,description,content}
  if(!old?.revision)throw new Error('请先读取原技能版本')
  return {
    name:old.name,
    description:mode==='append'?old.description:description,
    content:mode==='append'?old.content.trimEnd()+'\n\n'+content:content,
    replace:{id:old.id,revision:old.revision},
  }
}
