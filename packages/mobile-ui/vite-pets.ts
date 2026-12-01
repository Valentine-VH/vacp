import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnv, type Plugin } from 'vite'
import { petNames } from './src/pack'

// A local checkout is available in development. Including artwork in an export is explicit.
export function mobilePetPacks(options: { privateBuildMode?: string } = {}): Plugin {
  const assets = new Map<string, Buffer>()
  return {
    name: 'vacp-mobile-pet-packs',
    configResolved(config) {
      const configured = process.env.VACP_PET_PACKS_DIR || loadEnv(config.mode, config.envDir, 'VACP_PET_').VACP_PET_PACKS_DIR
      const local = resolve(config.root, '../../.local-mobile-pets')
      const privateBuild = config.mode === options.privateBuildMode
      const root = configured || (privateBuild || (config.command === 'serve' && existsSync(local)) ? local : undefined)
      if (!root) return
      for (const id of Object.keys(petNames)) {
        const manifest = readFileSync(resolve(root, id, 'pack.json'))
        const pack = JSON.parse(manifest.toString('utf8'))
        if (pack.id !== id || pack.schema !== 1 || !pack.animations?.idle) throw Error('Invalid pet pack: ' + id)
        assets.set('mobile-pets/' + id + '/pack.json', manifest)
        for (const animation of Object.values(pack.animations) as { sheet: string }[]) {
          if (!/^[\w-]+\.png$/.test(animation.sheet)) throw Error('Invalid pet sprite sheet in ' + id)
          assets.set('mobile-pets/' + id + '/' + animation.sheet, readFileSync(resolve(root, id, animation.sheet)))
        }
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0]
        if (!path.startsWith('/mobile-pets/') || (req.method !== 'GET' && req.method !== 'HEAD')) return next()
        const data = assets.get(path.slice(1))
        if (!data) { res.statusCode = 404; res.end(); return }
        res.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'image/png')
        res.setHeader('Content-Length', data.length)
        res.end(req.method === 'HEAD' ? undefined : data)
      })
    },
    generateBundle() {
      for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source })
    },
  }
}
