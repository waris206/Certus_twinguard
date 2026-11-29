/**
 * Production entry point: one process serves the built web app, the REST API and the
 * WebSocket feed. This is what the Docker image runs.
 *
 *   npm run build && npm start        (configuration: see .env.example)
 */
import http from 'node:http'
import { loadConfig } from './config.js'
import { securityHeaders, createStatic } from './static.js'
import { createTwin } from './twin.js'

const config = loadConfig()
const twin = createTwin(config)
const serveStatic = createStatic(config.distDir)

const server = http.createServer((req, res) => {
  securityHeaders(res, req.headers.host ?? 'localhost')
  const { pathname } = new URL(req.url ?? '/', 'http://twin')
  if (twin.owns(pathname)) return twin.handle(req, res)
  serveStatic(req, res)
})
server.requestTimeout = 15_000
server.headersTimeout = 10_000
twin.attach(server)

server.listen(config.port, config.host, () => {
  console.log(`Digital twin listening on http://${config.host}:${config.port}`)
  console.log(`  data   : ${config.dataDir}`)
  console.log(`  web    : ${config.distDir}`)
  console.log(`  admit  : ${config.admission === 'auto' ? 'new devices join automatically' : 'new devices wait for approval'}`)
  console.log(`  mqtt   : ${config.mqtt.url ? 'enabled' : 'off (set MQTT_URL)'}`)
  console.log(`  cte    : ${config.cte.url ? `${config.cte.url}${config.cte.publishState ? ' (publishing /state)' : ' (read-only)'}` : 'off (set CTE_URL)'}`)
  if (!config.ingestToken) console.warn('  WARNING: TWIN_INGEST_TOKEN is not set: anyone who can reach this port can inject telemetry')
  if (!config.adminToken) console.warn('  WARNING: TWIN_ADMIN_TOKEN is not set: anyone who can reach this port can add or remove devices')
})

twin.start().catch((error) => console.error('startup error', error))

let stopping = false
async function shutdown(signal) {
  if (stopping) return
  stopping = true
  console.log(`${signal} received, shutting down`)
  const force = setTimeout(() => process.exit(1), 5000)
  force.unref()
  await twin.stop()
  server.close(() => process.exit(0))
  server.closeAllConnections?.()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (error) => console.error('unhandled rejection', error))
