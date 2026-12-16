import { open,readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { normalizePublicOrigin,publicOrigin } from './deployment-pairing.js'

const packed=new URL('./console-web/',import.meta.url)
const root=existsSync(new URL('index.html',packed)) ? packed : new URL('../../web/dist/',import.meta.url)
const types=new Map(Object.entries({
  js:'text/javascript',css:'text/css',svg:'image/svg+xml',woff:'font/woff',woff2:'font/woff2',
  ttf:'font/ttf',png:'image/png',jpg:'image/jpeg',webp:'image/webp',wasm:'application/wasm'
}))

export async function consoleFile(name:string) {
  const index=name==='index.html'
  const type=index?'text/html; charset=utf-8':types.get(name.split('.').at(-1)!)
  if (!type || !/^[\w-][\w.-]*\.[a-z0-9]+$/.test(name)) return
  if (index) {
    const html=await readFile(new URL(name,root),'utf8').catch(()=>undefined)
    if (!html) return
    const origin=publicOrigin()??(process.env.WEB_ORIGIN && normalizePublicOrigin(process.env.WEB_ORIGIN))
    return {type,stream:origin ? html.replace('<head>','<head><meta name="vacp-origin" content="'+origin+'">') : html}
  }
  const file=await open(new URL('assets/'+name,root),'r').catch(()=>undefined)
  if (file) return {type,stream:file.createReadStream()}
}
