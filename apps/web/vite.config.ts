import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { mobilePetPacks } from '../../packages/mobile-ui/vite-pets'

// A static host may have no SPA fallback. Reuse the processed HTML (including
// hashed module and CSS URLs) instead of building a second copy of the app.
function mobileEntry(): Plugin {
  return {
    name: 'vacp-mobile-entry',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const index = bundle['index.html']
      if (index?.type !== 'asset') this.error('Missing Web entry index.html')
      this.emitFile({ type: 'asset', fileName: 'm/index.html', source: index.source })
    },
  }
}

export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const local=loadEnv(mode, process.cwd(), 'VACP_DEV_')
  // Allow a running preview to switch the HTTP and WebSocket backends together.
  const port = Number(local.VACP_DEV_PREVIEW_API_PORT ?? local.VACP_DEV_API_PORT
    ?? loadEnv(mode, root, 'VACP_DEV_').VACP_DEV_API_PORT ?? '3320')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VACP_DEV_API_PORT')
  const api = 'http://127.0.0.1:' + port
  return {
    plugins: [react(), mobilePetPacks(true), mobileEntry()],
    server: { proxy: {
      '/api/v1/agent-connector/': { target: api, ws: true },
      '/api/v1/dsh-connector/': { target: api, ws: true },
      '/api/v1/mobile/secure': { target: api, ws: true },
      '/health': api,
      '/api': {
        target: api,
        configure(proxy) {
          // Vite defaults to 500 on transport errors. Let the client reconnect
          // without treating actual application errors as outages.
          proxy.on('error', (_error, _request, response) => {
            if (response instanceof ServerResponse && !response.headersSent && !response.writableEnded) {
              response.writeHead(502).end()
            }
          })
        },
      },
      '/v1': api,
    } },
  }
})
