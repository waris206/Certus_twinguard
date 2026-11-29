import { parseMessage } from '../shared/ingest.js'
import { tokenFrom, tokenMatches } from './auth.js'

const MAX_BODY = 16 * 1024
const MAX_REJECTIONS_SHOWN = 10
const DEVICE_PATH = /^\/api\/devices\/([^/]+)(\/approve)?$/

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      return reject(new HttpError(415, 'send Content-Type: application/json'))
    }
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, `body larger than ${MAX_BODY} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'))
      } catch {
        reject(new HttpError(400, 'body is not valid JSON'))
      }
    })
    req.on('error', () => reject(new HttpError(400, 'request aborted')))
  })
}

/**
 * The REST surface of the twin server. `handle` returns false for paths it does not own, so
 * the caller can fall through to static files (production) or Vite (development).
 */
export function createApi({ registry, hub, config, cte, mqttStatus }) {
  const startedAt = Date.now()
  let lastIngestAt = null

  const publicConfig = () => ({
    admission: config.admission,
    adminProtected: Boolean(config.adminToken),
    ingestProtected: Boolean(config.ingestToken),
    staleMs: config.staleMs,
    maxDevices: config.maxDevices,
    mqtt: mqttStatus(),
    cte: { enabled: cte.enabled },
    serverTime: Date.now(),
  })

  function send(res, status, body) {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(body === undefined ? '' : JSON.stringify(body))
  }

  /** A browser sending a mutating request from another site carries a foreign Origin. */
  function assertSameOrigin(req) {
    const origin = req.headers.origin
    if (!origin) return
    let host = null
    try {
      host = new URL(origin).host
    } catch {
      /* falls through to the rejection */
    }
    if (host !== req.headers.host) throw new HttpError(403, 'cross-origin request refused')
  }

  const requireAdmin = (req) => {
    if (!tokenMatches(config.adminToken, tokenFrom(req))) throw new HttpError(401, 'admin token required')
  }

  /** Every route that changes the registry: same origin, then the admin token. */
  const requireAdminWrite = (req) => {
    assertSameOrigin(req)
    requireAdmin(req)
  }

  const result = (res, outcome, okStatus = 200) =>
    outcome.ok ? send(res, okStatus, outcome.device ? { device: outcome.device } : { ok: true }) : send(res, outcome.status, { error: outcome.error })

  async function route(req, res, url) {
    const { method } = req
    const path = url.pathname

    if (path === '/healthz') return send(res, 200, { ok: true, uptimeS: Math.round((Date.now() - startedAt) / 1000) })

    if (path === '/api/config' && method === 'GET') return send(res, 200, publicConfig())
    if (path === '/api/session' && method === 'GET') {
      requireAdmin(req)
      return send(res, 200, { ok: true })
    }
    if (path === '/api/devices' && method === 'GET') return send(res, 200, registry.snapshot())

    if (path === '/api/devices' && method === 'POST') {
      requireAdminWrite(req)
      const body = await readJson(req)
      return result(res, registry.add(body, { source: 'user' }), 201)
    }

    const device = DEVICE_PATH.exec(path)
    if (device) {
      const id = decodeURIComponent(device[1])
      if (device[2] && method === 'POST') {
        requireAdminWrite(req)
        return result(res, registry.approve(id))
      }
      if (!device[2] && method === 'PATCH') {
        requireAdminWrite(req)
        const body = await readJson(req)
        if (!body || typeof body !== 'object') throw new HttpError(400, 'body must be an object')
        return result(res, registry.update(id, body))
      }
      if (!device[2] && method === 'DELETE') {
        requireAdminWrite(req)
        return result(res, registry.remove(id))
      }
      return send(res, 405, { error: 'method not allowed' })
    }

    if (path === '/api/telemetry') {
      if (method === 'GET') return send(res, 200, { devices: registry.list().length, viewers: hub.size(), lastIngestAt })
      if (method !== 'POST') return send(res, 405, { error: 'use POST' })
      if (!tokenMatches(config.ingestToken, tokenFrom(req))) throw new HttpError(401, 'ingest token required')
      const body = await readJson(req)
      const { observations, rejected } = parseMessage(body)
      const applied = registry.ingest(observations)
      const problems = [...rejected, ...applied.rejected]
      if (applied.accepted || applied.ignored) lastIngestAt = Date.now()
      const status = !applied.accepted && !applied.ignored && problems.length ? 422 : 200
      return send(res, status, {
        ok: status === 200,
        accepted: applied.accepted,
        created: applied.created,
        ignored: applied.ignored,
        rejected: problems.slice(0, MAX_REJECTIONS_SHOWN),
        viewers: hub.size(),
      })
    }

    if (path === '/api/trust' && method === 'GET') return send(res, 200, await cte.fetchStats())

    return send(res, 404, { error: 'not found' })
  }

  return {
    publicConfig,
    owns: (url) => url === '/healthz' || url.startsWith('/api/'),

    async handle(req, res) {
      try {
        await route(req, res, new URL(req.url, 'http://twin'))
      } catch (error) {
        if (error instanceof HttpError) {
          if (error.status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
          return send(res, error.status, { error: error.message })
        }
        console.error('api: unhandled error', error)
        send(res, 500, { error: 'internal error' })
      }
    },
  }
}
