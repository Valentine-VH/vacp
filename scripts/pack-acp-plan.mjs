import {acpSkill} from '../apps/server/src/acp-plan/skill.mjs'
import {createHash} from 'node:crypto'
import {readFile,mkdir,writeFile} from 'node:fs/promises'
const root=new URL('../.vacp-deploy/acp-plan/',import.meta.url)
const {name,description,content}=acpSkill('__VACP_RUNNER__')
// The DSH plugin pins the serialized bundle digest across Windows and Unix builds.
const runner=(await readFile(new URL('../apps/server/src/acp-plan/plan.mjs',import.meta.url),'utf8')).replaceAll('\r\n','\n')
await mkdir(new URL('scripts/',root),{recursive:true})
await writeFile(new URL('scripts/plan.mjs',root),runner)
await writeFile(new URL('SKILL.md',root),[
  '---','name: '+name,'description: '+description,'---','',
  content.replace(/运行器路径为 .*?下文 RUN/, '根据已加载的技能路径定位同目录下的 scripts/plan.mjs。下文 RUN')
].join('\n'))

const bundle={name,description,content,runner}
await writeFile(new URL('../apps/server/src/planner-package.json',import.meta.url),JSON.stringify(bundle,null,2)+'\n')
console.log('acp-plan SHA-256',createHash('sha256').update(JSON.stringify(bundle)).digest('hex'))
