import {createHash} from 'node:crypto'
import bundle from './planner-package.json' with {type:'json'}

const content=JSON.stringify(bundle)
export const plannerRelease={
  id:'999c48dc-988e-4e7e-bd94-742a3ff10d65',name:bundle.name,description:bundle.description,
  version:'1.0.0',source:'official',digest:createHash('sha256').update(content).digest('hex')
}
export const plannerDownload={...plannerRelease,content}
