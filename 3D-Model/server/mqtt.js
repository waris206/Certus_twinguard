/**
 * Optional MQTT consumer. Subscribes to the same broker the Arduino bridge and the
 * digital-twin backend already use, so existing hardware shows up here without any change.
 * The twin is a passive listener: it never publishes.
 *
 *   home/sensor/data              one reading per message (sensor_bridge.py) or any ingest format
 *   home/devices/<deviceId>/state per-device messages; the payload may even be a bare value
 *
 * `mqtt` is imported lazily so a server without MQTT_URL does not need the package at all.
 */
const MAX_PAYLOAD = 16 * 1024
const DEVICE_TOPIC = /^home\/devices\/([^/#+]+)\/state$/

export async function startMqtt({ url, username, password, topics, onPayload, log = console }) {
  const { default: mqtt } = await import('mqtt')
  const status = { enabled: true, connected: false, url: redact(url) }

  const client = mqtt.connect(url, { username, password, reconnectPeriod: 3000, connectTimeout: 10_000 })

  client.on('connect', () => {
    status.connected = true
    client.subscribe(topics, (error) => {
      if (error) log.error?.(`mqtt: subscribe failed: ${error.message}`)
      else log.info?.(`mqtt: connected to ${status.url}, listening on ${topics.join(', ')}`)
    })
  })
  client.on('close', () => {
    status.connected = false
  })
  // A broker that is down makes the client fail every few seconds. Say so once a minute, not forever.
  let lastWarning = { text: '', at: 0 }
  client.on('error', (error) => {
    const text = error.message || error.code || 'connection error'
    if (text === lastWarning.text && Date.now() - lastWarning.at < 60_000) return
    lastWarning = { text, at: Date.now() }
    log.warn?.(`mqtt: ${text} (will keep retrying)`)
  })

  client.on('message', (topic, buffer) => {
    if (buffer.length > MAX_PAYLOAD) return
    const text = buffer.toString('utf8').trim()
    let body = text
    try {
      body = JSON.parse(text)
    } catch {
      /* a bare word such as "open" stays a string */
    }
    onPayload(body, DEVICE_TOPIC.exec(topic)?.[1])
  })

  return { status, close: () => client.end(true) }
}

/** Never log broker credentials embedded in the URL. */
function redact(url) {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return 'mqtt broker'
  }
}
