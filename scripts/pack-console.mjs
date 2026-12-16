import { cp, copyFile, mkdir } from 'node:fs/promises'

const source=new URL('../apps/web/dist/',import.meta.url)
const target=new URL('../apps/server/dist/console-web/',import.meta.url)
await mkdir(target,{recursive:true})
await cp(new URL('assets/',source),new URL('assets/',target),{recursive:true})
await copyFile(new URL('index.html',source),new URL('index.html',target))
