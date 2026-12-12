import { useMemo, useState } from 'react'
import { Button } from 'antd'
import { MessageMarkdown } from './MessageMarkdown'

function tableRows(text:string, separator:string) {
  const rows:string[][]=[]
  let row:string[]=[], cell='', quoted=false
  for(let i=0;i<text.length;i++){
    const c=text[i]
    if(c==='"' && (quoted || !cell)){
      if(quoted && text[i+1]==='"'){cell+='"';i++}
      else quoted=!quoted
    } else if(!quoted && c===separator){
      row.push(cell);cell=''
      if(row.length>=48)return null
    } else if(!quoted && (c==='\n'||c==='\r')){
      if(c==='\r' && text[i+1]==='\n')i++
      rows.push([...row,cell]);row=[];cell=''
      if(rows.length>=160 && i<text.length-1)return null
    } else cell+=c
  }
  if(quoted)return null
  if(row.length||cell)rows.push([...row,cell])
  return rows
}

export function TextAttachmentBody({name,text}:{name:string;text:string}) {
  const [raw,setRaw]=useState(false)
  const markdown=/\.md$/i.test(name)
  const rows=useMemo(()=>/\.(csv|tsv)$/i.test(name)?tableRows(text,/\.csv$/i.test(name)?',':'\t'):null,[name,text])
  return <>
    {(markdown || !!rows?.length) && <Button size="small" onClick={()=>setRaw(!raw)}>{raw?'查看排版':'查看原文'}</Button>}
    <div style={{maxHeight:'55dvh',overflow:'auto'}}>
      {!raw && markdown ? <MessageMarkdown text={text} live={false} collectLinks={false} attachment/> :
        !raw && rows?.length ? <table aria-label={name}><tbody>{rows.map((row,i)=><tr key={i}>{row.map((cell,j)=>
          <td key={j} style={{padding:'4px 9px',border:'1px solid var(--ant-color-border)',whiteSpace:'pre-wrap'}}>{cell}</td>)}</tr>)}</tbody></table> :
          <pre className="vacp-file-text-preview">{text}</pre>}
    </div>
  </>
}
