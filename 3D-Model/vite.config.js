import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import twinServer from './server/vitePlugin.js'

// Dev and production both listen on 8090, so the tester, the docs and the Pi all use one address.
// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), twinServer()],
  server: { port: 8090 },
  preview: { port: 8090 },
})
