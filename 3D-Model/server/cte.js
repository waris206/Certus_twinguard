import { DEVICE_TYPES } from '../shared/deviceTypes.js'

const TIMEOUT_MS = 1500
const CACHE_MS = 2000
const PUBLISH_MS = 1000

/**
 * Link to the Continuous Trust Engine running next to the twin on the Pi.
 *
 *  - fetchStats(): read-only view of the engine for the dashboard (GET /health + /stats).
 *  - the state publisher: optional POST /state once a second, the same contract the
 *    digital-twin backend uses (DeviceStateSnapshot). Enable it only when this server is the
 *    one that sees the sensors, i.e. the backend is not publishing /state itself, otherwise
 *    the engine would receive two interleaved feeds.
 *
 * The engine binds 127.0.0.1 and has no authentication, so this must run on the same host.
 */
export function createCte({ url, publishState, registry, staleMs, log = console }) {
  const publisher = { enabled: Boolean(url && publishState), lastOk: null, lastAt: null, lastError: null, sent: 0 }
  let cached = null
  let timer = null
  let lastWarn = 0

  async function getJson(path) {
    const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!response.ok) throw new Error(`${path} returned ${response.status}`)
    return response.json()
  }

  async function fetchStats() {
    if (!url) return { enabled: false }
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value
    let value
    try {
      const [health, stats] = await Promise.all([getJson('/health'), getJson('/stats')])
      value = {
        enabled: true,
        up: true,
        enforcing: Boolean(health.enforcing),
        homeId: health.home_id ?? null,
        eventsIngested: stats.events_ingested ?? 0,
        state: {
          published: stats.state?.published ?? 0,
          ageS: stats.state?.age_s ?? null,
          maxAgeS: stats.state?.max_age_s ?? null,
        },
        decisions: {
          sent: stats.decisions?.sent ?? null,
          failed: stats.decisions?.failed ?? null,
          dropped: stats.decisions?.dropped ?? null,
          observeOnly: stats.decisions?.observe_only ?? null,
        },
        publisher: { ...publisher },
      }
    } catch (error) {
      value = { enabled: true, up: false, error: error.name === 'TimeoutError' ? 'timed out' : error.message, publisher: { ...publisher } }
    }
    cached = { at: Date.now(), value }
    return value
  }

  /**
   * Current readings in the engine contract: numbers, booleans as 0/1, one key per sensor.
   *
   * Keys must be stable per physical device: the engine learns a baseline for every sensor
   * name, so a new sensor that took over "temperature" would look like a sudden anomaly. The
   * built-in node keeps the plain type names the engine already knows; every other device is
   * keyed by its own id.
   */
  function buildSnapshot(now = Date.now()) {
    const sensors = {}
    let motion = null

    for (const device of registry.list()) {
      if (device.status !== 'active') continue
      const reading = registry.latest(device.id)
      if (!reading || now - reading.at > staleMs) continue // unknown beats stale
      const key = device.source === 'builtin' ? device.type : device.id
      sensors[key] = DEVICE_TYPES[device.type].kind === 'boolean' ? Number(reading.v) : reading.v
      if (device.type === 'motion') motion = Boolean(motion) || reading.v
    }
    if (!Object.keys(sensors).length) return null
    return { ts: Math.floor(now / 1000), sensors, occupancy: motion, alarm_armed: null }
  }

  async function publishOnce() {
    const snapshot = buildSnapshot()
    if (!snapshot) return
    try {
      const response = await fetch(`${url}/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`/state returned ${response.status}`)
      Object.assign(publisher, { lastOk: true, lastAt: Date.now(), lastError: null, sent: publisher.sent + 1 })
    } catch (error) {
      Object.assign(publisher, { lastOk: false, lastAt: Date.now(), lastError: error.message })
      if (Date.now() - lastWarn > 60_000) {
        lastWarn = Date.now()
        log.warn?.(`cte: cannot publish state to ${url}: ${error.message}`)
      }
    }
  }

  return {
    enabled: Boolean(url),
    fetchStats,
    buildSnapshot,
    publishOnce,
    start() {
      if (!publisher.enabled) return
      timer = setInterval(publishOnce, PUBLISH_MS)
      timer.unref?.()
      log.info?.(`cte: publishing twin state to ${url}/state every ${PUBLISH_MS / 1000}s`)
    },
    stop() {
      clearInterval(timer)
    },
  }
}
