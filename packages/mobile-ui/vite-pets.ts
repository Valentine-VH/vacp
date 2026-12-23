import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Plugin } from 'vite'
import { petNames } from './src/pack'

// Both clients ship the same versioned VACP packs.
export function mobilePetPacks(consoleWeb = false): Plugin {
  const assets = new Map<string, Buffer>()
  return {
    name: 'vacp-mobile-pet-packs',
    config(config, env) {
      // DSH's embedded console only forwards flat /assets/<file> paths.
      const flat = consoleWeb && env.command === 'build'
      const manifests: Record<string, unknown> = {}
      const root = resolve(config.root ?? process.cwd(), '../../packages/mobile-ui/pets')
      for (const id of Object.keys(petNames)) {
        const manifest = readFileSync(resolve(root, id, 'pack.json'))
        const pack = JSON.parse(manifest.toString('utf8'))
        if (pack.id !== id || pack.schema !== 1 || !pack.animations?.idle) throw Error('Invalid pet pack: ' + id)
        if (flat) manifests[id] = pack
        else assets.set('mobile-pets/' + id + '/pack.json', manifest)
        for (const animation of Object.values(pack.animations) as { sheet: string }[]) {
          if (!/^[\w-]+\.png$/.test(animation.sheet)) throw Error('Invalid pet sprite sheet in ' + id)
          const bytes = readFileSync(resolve(root, id, animation.sheet))
          if (flat) {
            const hash = createHash('sha256').update(bytes).digest('hex').slice(0,16)
            animation.sheet = 'pet-' + id + '-' + hash + '.png'
            assets.set('assets/' + animation.sheet, bytes)
          } else assets.set('mobile-pets/' + id + '/' + animation.sheet, bytes)
        }
      }
      return { define: { __VACP_WEB_PETS__: JSON.stringify(flat ? manifests : null) } }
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
