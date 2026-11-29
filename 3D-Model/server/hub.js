import { WebSocketServer } from 'ws'

const WS_PATH = '/twin'
const PING_MS = 25_000

/**
 * WebSocket fan-out to the browsers. Strictly one-way: viewers receive the registry and the
 * readings, and anything they send is dropped. Changing the twin always goes through the
 * authenticated HTTP API, never through this socket.
 */
export function createHub({ registry, maxViewers, getConfig, log = console }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  let pinger = null

  const send = (ws, message) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(message))
  }

  const snapshot = () => ({ type: 'snapshot', ...registry.snapshot(), config: getConfig() })

  wss.on('connection', (ws) => {
    ws.isAlive = true
    ws.on('pong', () => {
      ws.isAlive = true
    })
    ws.on('message', () => {}) // read-only channel
    ws.on('error', () => ws.terminate())
    send(ws, snapshot())
  })

  return {
    size: () => wss.clients.size,

    broadcast(message) {
      const text = JSON.stringify(message)
      for (const client of wss.clients) if (client.readyState === 1) client.send(text)
    },

    /** Pushes the current registry to everyone (used when the public config changes). */
    resync() {
      for (const client of wss.clients) send(client, snapshot())
    },

    attach(httpServer) {
      httpServer.on('upgrade', (req, socket, head) => {
        if (req.url?.split('?')[0] !== WS_PATH) return // leave other upgrades (Vite HMR) alone

        // Cross-site WebSocket hijacking: a page on another origin must not read the twin.
        const origin = req.headers.origin
        if (origin) {
          let sameHost = false
          try {
            sameHost = new URL(origin).host === req.headers.host
          } catch {
            /* malformed origin stays rejected */
          }
          if (!sameHost) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
            return socket.destroy()
          }
        }
        if (wss.clients.size >= maxViewers) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          return socket.destroy()
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
      })

      pinger = setInterval(() => {
        for (const client of wss.clients) {
          if (!client.isAlive) {
            client.terminate()
            continue
          }
          client.isAlive = false
          client.ping()
        }
      }, PING_MS)
      pinger.unref?.()
      log.info?.(`hub: WebSocket viewers on ${WS_PATH}`)
    },

    close() {
      clearInterval(pinger)
      for (const client of wss.clients) client.terminate()
      wss.close()
    },
  }
}
