import { parseMessage } from '../shared/ingest.js'
import { createApi } from './api.js'
import { createCte } from './cte.js'
import { createHub } from './hub.js'
import { startMqtt } from './mqtt.js'
import { createRegistry } from './registry.js'

/**
 * Wires the twin server together. The same instance backs both the production server
 * (server/index.js) and the Vite dev plugin (server/vitePlugin.js).
 */
export function createTwin(config, { log = console } = {}) {
  let hub = null
  const registry = createRegistry({
    dataDir: config.dataDir,
    maxDevices: config.maxDevices,
    admission: config.admission,
    emit: (message) => hub.broadcast(message),
    log,
  })

  let mqtt = null
  const mqttStatus = () => ({ enabled: Boolean(config.mqtt.url), connected: Boolean(mqtt?.status.connected) })
  const cte = createCte({ url: config.cte.url, publishState: config.cte.publishState, registry, staleMs: config.staleMs, log })

  let api = null
  hub = createHub({ registry, maxViewers: config.maxViewers, getConfig: () => api.publicConfig(), log })
  api = createApi({ registry, hub, config, cte, mqttStatus })

  return {
    registry,
    hub,
    api,
    cte,
    owns: api.owns,
    handle: api.handle,
    attach: (httpServer) => hub.attach(httpServer),

    /** Starts the optional background links (MQTT, CTE publisher). Safe to call once. */
    async start() {
      if (config.mqtt.url) {
        try {
          mqtt = await startMqtt({
            ...config.mqtt,
            log,
            onPayload: (body, topicId) => {
              const { observations } = parseMessage(body, topicId)
              if (observations.length) registry.ingest(observations)
            },
          })
        } catch (error) {
          log.error?.(`mqtt: could not start (${error.message}). Is the "mqtt" package installed?`)
        }
      }
      cte.start()
    },

    async stop() {
      cte.stop()
      mqtt?.close()
      hub.close()
      registry.flush()
    },
  }
}
