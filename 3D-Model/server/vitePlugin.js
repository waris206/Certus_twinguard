import { loadConfig } from './config.js'
import { createTwin } from './twin.js'

/**
 * Mounts the twin server inside the Vite dev (and preview) server, so a single
 * `npm run dev` gives the web app, the REST API and the WebSocket feed, hot reload included.
 * Configuration comes from the environment exactly as in production.
 */
function mount(server) {
  const twin = createTwin(loadConfig())
  server.middlewares.use((req, res, next) => {
    const { pathname } = new URL(req.url ?? '/', 'http://twin')
    if (twin.owns(pathname)) return twin.handle(req, res)
    next()
  })
  twin.attach(server.httpServer)
  twin.start().catch((error) => console.error('twin startup error', error))
  server.httpServer?.on('close', () => twin.stop())
}

export default function twinServer() {
  return {
    name: 'twin-server',
    configureServer: mount,
    configurePreviewServer: mount,
  }
}
