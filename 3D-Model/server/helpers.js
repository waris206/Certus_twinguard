import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { loadConfig } from './config.js'
import { securityHeaders, createStatic } from './static.js'
import { createTwin } from './twin.js'

const quiet = { info() {}, warn() {}, error() {} }

export const tmpDir = (label = 'twin') => fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`))

/** A fully wired twin server on an ephemeral port, the same composition as server/index.js. */
export async function startTestServer(env = {}) {
  const dataDir = env.DATA_DIR ?? tmpDir('twin-data')
  const distDir = env.DIST_DIR ?? tmpDir('twin-dist')
  const config = loadConfig({ DATA_DIR: dataDir, DIST_DIR: distDir, ...env })
  const twin = createTwin(config, { log: quiet })
  const serveStatic = createStatic(config.distDir)

  const server = http.createServer((req, res) => {
    securityHeaders(res, req.headers.host ?? 'localhost')
    const { pathname } = new URL(req.url ?? '/', 'http://twin')
    if (twin.owns(pathname)) return twin.handle(req, res)
    serveStatic(req, res)
  })
  twin.attach(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await twin.start()
  const { port } = server.address()

  return {
    twin,
    config,
    port,
    base: `http://127.0.0.1:${port}`,
    dataDir,
    distDir,
    async stop() {
      await twin.stop()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** Small fetch wrapper: JSON in, { status, body } out. */
export async function call(base, method, route, { body, token, headers = {} } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* keep the raw text */
  }
  return { status: response.status, body: parsed, headers: response.headers }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Opens a WebSocket and starts buffering messages immediately, so nothing the server sends
 * right after the handshake (the snapshot) can be missed while the test is still awaiting.
 */
export function openWs(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    ws.backlog = []
    ws.on('message', (data) => {
      ws.backlog.push(JSON.parse(data.toString()))
      ws.emit('backlog')
    })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('rejected'), { status: res.statusCode })))
  })
}

/** Resolves with the first buffered or future message matching `predicate`. */
export function waitFor(ws, predicate, ms = 3000) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const index = ws.backlog.findIndex(predicate)
      if (index === -1) return false
      clearTimeout(timer)
      ws.off('backlog', check)
      resolve(ws.backlog.splice(index, 1)[0])
      return true
    }
    const timer = setTimeout(() => {
      ws.off('backlog', check)
      reject(new Error('timed out waiting for a WebSocket message'))
    }, ms)
    if (!check()) ws.on('backlog', check)
  })
}
