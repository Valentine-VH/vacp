import {codexSkill} from '../plugins/dsh/codex-skill.js'
import {copyFile,mkdir,writeFile} from 'node:fs/promises'
const root=new URL('../.vacp-deploy/codex-plan/',import.meta.url)
const skill=codexSkill('本技能目录下的 scripts/plan.mjs')
await mkdir(new URL('scripts/',root),{recursive:true})
await copyFile(new URL('../plugins/dsh/codex-plan.js',import.meta.url),new URL('scripts/plan.mjs',root))
await writeFile(new URL('SKILL.md',root),[
  '---','name: '+skill.name,'description: '+skill.description,'---','',
  skill.content.replace(/运行器路径为 .*?下文 RUN/, '根据已加载的技能路径定位同目录下的 scripts/plan.mjs。下文 RUN')
].join('\n'))
