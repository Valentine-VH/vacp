import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { mobilePetPacks } from '../../packages/mobile-ui/vite-pets'

export default defineConfig({ plugins: [react(), mobilePetPacks({ privateBuildMode: 'private-apk' })] })
