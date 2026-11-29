import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.map', '.txt'])

/** Security headers for every response. The CSP is per-request because the WebSocket origin is. */
export function securityHeaders(res, host) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      `connect-src 'self' ws://${host} wss://${host}`,
      "worker-src 'self' blob:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
  )
}

/** Serves the Vite build: hashed assets cached forever, index.html never, SPA fallback. */
export function createStatic(distDir) {
  const root = path.resolve(distDir)
  const gzipCache = new Map() // file -> { mtimeMs, buffer }

  const resolveFile = (pathname) => {
    let decoded
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      return null
    }
    if (decoded.includes('\0')) return null
    const candidate = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`)
    return candidate === root || candidate.startsWith(root + path.sep) ? candidate : null
  }

  const isFile = (file) => {
    try {
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  }

  return function serve(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('Allow', 'GET, HEAD')
      return res.end()
    }

    const { pathname } = new URL(req.url, 'http://twin')
    let file = resolveFile(pathname)
    if (!file) {
      res.statusCode = 400
      return res.end()
    }

    if (!isFile(file)) {
      if (path.extname(pathname)) {
        res.statusCode = 404
        return res.end('not found')
      }
      file = path.join(root, 'index.html') // single-page app fallback
      if (!isFile(file)) {
        res.statusCode = 503
        return res.end('the web build is missing: run "npm run build"')
      }
    }

    const ext = path.extname(file).toLowerCase()
    const stat = fs.statSync(file)
    res.setHeader('Content-Type', TYPES[ext] ?? 'application/octet-stream')
    res.setHeader(
      'Cache-Control',
      file.endsWith('index.html') ? 'no-cache' : pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
    )
    res.setHeader('Vary', 'Accept-Encoding')

    const wantsGzip = COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')
    if (wantsGzip) {
      let entry = gzipCache.get(file)
      if (!entry || entry.mtimeMs !== stat.mtimeMs) {
        entry = { mtimeMs: stat.mtimeMs, buffer: zlib.gzipSync(fs.readFileSync(file), { level: 9 }) }
        gzipCache.set(file, entry)
      }
      res.setHeader('Content-Encoding', 'gzip')
      res.setHeader('Content-Length', entry.buffer.length)
      return res.end(req.method === 'HEAD' ? undefined : entry.buffer)
    }

    res.setHeader('Content-Length', stat.size)
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res)
  }
}
