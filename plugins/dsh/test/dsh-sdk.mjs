import { readFileSync } from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve from the requesting DSH package, including dependencies hoisted by npm.
export function dshSdk() {
  const installAnchor=resolve(process.env.DSH_LLMPiAI_DIR,'package.json')
  const require=createRequire(installAnchor)
  return {
    installAnchor,
    load:name=>import(pathToFileURL(require.resolve(name)).href),
    pluginPackages:{packageOf(name,from){
      const manifest=findPackageJSON(name,from)
      return {dir:dirname(manifest),manifest:JSON.parse(readFileSync(manifest,'utf8'))}
    }},
  }
}
