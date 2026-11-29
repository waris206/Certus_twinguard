/**
 * Everything that talks to the twin server.
 *
 *   connectTwin()          WebSocket feed (read-only): snapshot, readings, device changes
 *   createRegistryClient() REST calls that change the registry (admin token when required)
 *
 * Sensors reach the server by HTTP or MQTT, never through the browser, so this module only
 * ever reads telemetry and edits the registry.
 */
import { CONNECTION_STATUS } from '../state/smartHomeState'

const RETRY_MS = 2000

/** Override with VITE_TWIN_WS to point a dev build at a twin running elsewhere. */
const feedUrl = () => {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  return import.meta.env.VITE_TWIN_WS || `${scheme}://${location.host}/twin`
}

/** handlers: { onMessage(message), onStatus(status) }. Returns a function that closes the feed. */
export function connectTwin({ onMessage, onStatus }) {
  let socket = null
  let retryTimer = null
  let closedByUs = false

  const open = () => {
    socket = new WebSocket(feedUrl())
    socket.onopen = () => onStatus(CONNECTION_STATUS.ONLINE)
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data)
        if (message && typeof message.type === 'string') onMessage(message)
      } catch {
        /* ignore malformed frames */
      }
    }
    socket.onclose = () => {
      onStatus(CONNECTION_STATUS.OFFLINE)
      if (!closedByUs) retryTimer = setTimeout(open, RETRY_MS)
    }
  }

  onStatus(CONNECTION_STATUS.CONNECTING)
  open()

  return () => {
    closedByUs = true
    clearTimeout(retryTimer)
    socket?.close()
  }
}

/**
 * REST client. `getToken` supplies the admin token; a 401 calls `onUnauthorized` so the UI
 * can ask for it again. Every method resolves to { ok, status, data?, error? }, never throws.
 */
export function createRegistryClient({ getToken, onUnauthorized }) {
  async function request(method, path, body, tokenOverride) {
    const token = tokenOverride ?? getToken()
    try {
      const response = await fetch(path, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await response.json().catch(() => null)
      if (response.status === 401 && tokenOverride === undefined) onUnauthorized?.()
      return response.ok ? { ok: true, status: response.status, data } : { ok: false, status: response.status, error: data?.error ?? `request failed (${response.status})` }
    } catch {
      return { ok: false, status: 0, error: 'cannot reach the twin server' }
    }
  }

  const enc = encodeURIComponent
  return {
    /** Tests a token without storing it or triggering the unlock prompt. */
    checkSession: (token) => request('GET', '/api/session', undefined, token),
    fetchConfig: () => request('GET', '/api/config'),
    fetchTrust: () => request('GET', '/api/trust'),
    addDevice: (device) => request('POST', '/api/devices', device),
    updateDevice: (id, patch) => request('PATCH', `/api/devices/${enc(id)}`, patch),
    removeDevice: (id) => request('DELETE', `/api/devices/${enc(id)}`),
    approveDevice: (id) => request('POST', `/api/devices/${enc(id)}/approve`),
  }
}
