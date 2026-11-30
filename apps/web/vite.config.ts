import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { mobilePetPacks } from '../../packages/mobile-ui/vite-pets'
export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const port = Number(loadEnv(mode, process.cwd(), 'VACP_DEV_').VACP_DEV_API_PORT
    ?? loadEnv(mode, root, 'VACP_DEV_').VACP_DEV_API_PORT ?? '3320')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VACP_DEV_API_PORT')
  const api = 'http://127.0.0.1:' + port
  return {
    plugins: [react(), mobilePetPacks()],
    server: { proxy: {
      '/api/v1/dsh-connector/': { target: api, ws: true },
      '/api/v1/mobile/secure': { target: api, ws: true },
      '/health': api, '/api': api, '/v1': api,
    } },
  }
})
