import type {Api} from '../../mobile/transport'

const partBytes=192*1024
const identities=new WeakMap<File,{path:string;id:string}>()

export async function uploadParts(files:File[],api:Api,path:string,id:()=>string,
  read:(blob:Blob)=>Promise<string>,progress:(percent:number)=>void) {
  const total=files.reduce((sum,file)=>sum+file.size,0)
  const result=[]
  let sent=0
  for(const file of files) {
    const previous=identities.get(file)
    const uploadId=previous?.path===path?previous.id:id()
    identities.set(file,{path,id:uploadId})
    for(let offset=0;offset<file.size;offset+=partBytes) {
      const blob=file.slice(offset,offset+partBytes)
      const part=offset/partBytes
      const data=await read(blob)
      for(let attempt=0;;attempt++){
        try {
          const ack=await api<{part:number}>(path,'POST',{uploadId,part,data})
          if(ack?.part!==part)throw new Error('附件分片未确认')
          break
        } catch(error) {
          const status=(error as {status?:number})?.status
          if(attempt>=3 || (status && status<500 && status!==429 && status!==408))throw error
          await new Promise(resolve=>setTimeout(resolve,500*2**attempt))
        }
      }
      sent+=blob.size
      progress(Math.floor(sent*100/total))
    }
    result.push({name:file.name,size:file.size,uploadId})
  }
  return result
}
