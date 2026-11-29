import path from 'node:path'

function int(value, fallback, min, max) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

const truthy = (value) => ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase())
const list = (value, fallback) => (value ? value : fallback).split(',').map((s) => s.trim()).filter(Boolean)

/** Everything the twin server reads from the environment, in one place (see .env.example). */
export function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 8090, 1, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || './data'),
    distDir: path.resolve(env.DIST_DIR || './dist'),

    /** Hardware / tester credential for POST /api/telemetry. Empty = open. */
    ingestToken: env.TWIN_INGEST_TOKEN || '',
    /** Human credential for adding / moving / removing devices. Empty = open. */
    adminToken: env.TWIN_ADMIN_TOKEN || '',
    /** auto: unknown devices join at once. approve: they wait for an admin to accept them. */
    admission: env.TWIN_ADMISSION === 'approve' ? 'approve' : 'auto',

    staleMs: int(env.TWIN_STALE_MS, 10_000, 1000, 3_600_000),
    maxDevices: int(env.TWIN_MAX_DEVICES, 64, 8, 256),
    maxViewers: int(env.TWIN_MAX_VIEWERS, 50, 1, 1000),

    mqtt: {
      url: env.MQTT_URL || '',
      username: env.MQTT_USERNAME || undefined,
      password: env.MQTT_PASSWORD || undefined,
      topics: list(env.MQTT_TOPICS, 'home/sensor/data,home/devices/+/state'),
    },

    cte: {
      url: (env.CTE_URL || '').replace(/\/+$/, ''),
      /** Off by default: the digital-twin backend normally owns POST /state. */
      publishState: truthy(env.CTE_PUBLISH_STATE),
    },
  }
}
