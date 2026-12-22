import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,mkdir,rename,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {workspaceResourceSession} from './resource-bindings.js'

export const officialId='999c48dc-988e-4e7e-bd94-742a3ff10d65'
const digest='c30c60823d1964a492e15fc792ac8c41eb65fd6c59b6b56769881aee7b95f501'
function verify(content){
  if(typeof content!=='string'||createHash('sha256').update(content).digest('hex')!==digest)
    throw Error('仓库技能校验失败')
  return JSON.parse(content)
}
async function save(dir,file,data){
  const temp=join(dir,randomUUID())
  try{
    await writeFile(temp,data,{mode:0o600,flag:'wx'})
    await rename(temp,file)
  }finally{await rm(temp,{force:true})}
}
export async function repositorySkill(profile,client,account,workspace){
  const dir=join(profile,'vacp-skills',digest)
  const file=join(dir,'package.json'),script=join(dir,'plan.mjs')
  await mkdir(dir,{recursive:true,mode:0o700})
  let bundle
  try{bundle=verify(await readFile(file,'utf8'))}catch{
    if(!client)return
    const token=await workspaceResourceSession(client,account.token,workspace)
    const row=await client.getSkill(token,officialId)
    if(row.id!==officialId)throw Error('技能不匹配')
    bundle=verify(row.content)
    await save(dir,file,row.content)
  }
  if(await readFile(script,'utf8').catch(()=>null)!==bundle.runner)await save(dir,script,bundle.runner)
  return {name:bundle.name,source:'runtime',description:bundle.description,
    content:bundle.content.replace('"__VACP_RUNNER__"',()=>JSON.stringify(script))}
}
