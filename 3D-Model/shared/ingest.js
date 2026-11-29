/**
 * Telemetry parsing. Turns whatever a sensor node sends into a flat list of observations;
 * knows nothing about the registry or the transport (HTTP and MQTT both land here).
 *
 * Three wire formats are accepted, so existing hardware keeps working unchanged:
 *
 *  1. Per-device (preferred, enables auto-discovery of new sensors):
 *       { "deviceId": "kitchen-temp-01", "type": "temperature", "value": 25.1 }
 *       { "deviceId": "hall-door-01", "type": "contact", "state": "open" }
 *       { "devices": [ { ... }, { ... } ] }
 *     optional: "name", "unit" (custom sensors)
 *
 *  2. The Arduino bridge (sensor_bridge.py): one message per reading, no device id.
 *       { "type": "temperature", "value": 23.0, "timestamp": "..." }
 *
 *  3. The sensor-node JSON used by the tester: one object holding every reading.
 *       { "doorOpen": 1, "temperatureC": 23.5, "humidityPercent": 52, "lightIntensityLux": 300,
 *         "motionDetected": "motion", "lightOn": 0, "flameDetected": 0 }
 *
 * Formats 2 and 3 carry no device id, so they map onto the built-in default devices and never
 * create new ones.
 */
import { DEVICE_TYPES, ID_PATTERN, cleanText, isDeviceType } from './deviceTypes.js'

export const LEGACY_FLAT_KEYS = {
  doorOpen: 'home-door-01',
  lightOn: 'home-light-01',
  motionDetected: 'home-pir-01',
  flameDetected: 'home-flame-01',
  temperatureC: 'home-temp-01',
  humidityPercent: 'home-hum-01',
  lightIntensityLux: 'home-lux-01',
}

/** Arduino `type` names -> built-in device. `temperatureF` has no twin device and is dropped. */
export const LEGACY_READING_TYPES = {
  temperature: 'home-temp-01',
  humidity: 'home-hum-01',
  light: 'home-light-01',
  motion: 'home-pir-01',
  contact: 'home-door-01',
  // The ESP32 node (sensor_bridge.py) also sends these. light_level is its raw LDR reading
  // (0-4095), shown on the light-level tag; it is not calibrated lux. "smoke" has no device type.
  flame: 'home-flame-01',
  light_level: 'home-lux-01',
}

const TRUE_WORDS = new Set(['1', 'true', 'on', 'open', 'opened', 'yes', 'y', 'motion', 'detected', 'fire', 'flame', 'active'])
const FALSE_WORDS = new Set(['0', 'false', 'off', 'closed', 'close', 'no', 'n', 'none', 'clear', 'normal', 'inactive', ''])

/**
 * Validates one raw value for a device type.
 * Returns { ok: true, value } or { ok: false, reason }. Unknown words are rejected rather than
 * read as "false": silently turning garbage into "no fire" would be the unsafe default.
 */
export function coerce(type, raw) {
  const def = DEVICE_TYPES[type]
  if (!def) return { ok: false, reason: 'unknown type' }

  if (def.kind === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw }
    if (typeof raw === 'number') return Number.isFinite(raw) ? { ok: true, value: raw !== 0 } : { ok: false, reason: 'not a number' }
    if (typeof raw === 'string') {
      const word = raw.trim().toLowerCase()
      if (TRUE_WORDS.has(word)) return { ok: true, value: true }
      if (FALSE_WORDS.has(word)) return { ok: true, value: false }
    }
    return { ok: false, reason: 'not a boolean' }
  }

  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return { ok: false, reason: 'not a finite number' }
  return { ok: true, value: Math.min(def.max, Math.max(def.min, n)) }
}

const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const has = (o, k) => o[k] !== undefined && o[k] !== null

function fromDeviceMessage(item, out, fallbackId) {
  const id = typeof item.deviceId === 'string' ? item.deviceId.trim() : fallbackId
  if (!id || !ID_PATTERN.test(id)) return out.rejected.push({ reason: 'invalid deviceId', item: id ?? null })
  const raw = has(item, 'value') ? item.value : has(item, 'state') ? item.state : undefined
  if (raw === undefined) return out.rejected.push({ reason: 'no value or state', item: id })
  const type = has(item, 'type') ? String(item.type) : undefined
  if (type !== undefined && !isDeviceType(type)) return out.rejected.push({ reason: `unknown type "${type.slice(0, 24)}"`, item: id })
  out.observations.push({
    id,
    type,
    raw,
    name: cleanText(item.name, 40) || undefined,
    unit: cleanText(item.unit, 12) || undefined,
    legacy: false,
  })
}

/**
 * @param {unknown} body       parsed JSON (an object, or an array of objects)
 * @param {string} [topicId]   device id taken from an MQTT topic, when the payload has none
 * @returns {{ observations: object[], rejected: {reason:string,item:unknown}[] }}
 */
export function parseMessage(body, topicId) {
  const out = { observations: [], rejected: [] }

  if (Array.isArray(body)) {
    body.slice(0, 200).forEach((entry) => {
      const sub = parseMessage(entry)
      out.observations.push(...sub.observations)
      out.rejected.push(...sub.rejected)
    })
    return out
  }

  // A bare number / word published to home/devices/<id>/state.
  if (topicId && !isPlainObject(body)) {
    fromDeviceMessage({ value: body }, out, topicId)
    return out
  }
  if (!isPlainObject(body)) {
    out.rejected.push({ reason: 'body must be a JSON object', item: null })
    return out
  }

  if (Array.isArray(body.devices)) {
    return parseMessage(body.devices)
  }

  if (has(body, 'deviceId') || topicId) {
    fromDeviceMessage(body, out, topicId)
    return out
  }

  // Format 2: the Arduino bridge.
  if (has(body, 'type') && has(body, 'value')) {
    const id = LEGACY_READING_TYPES[String(body.type)]
    if (id) out.observations.push({ id, raw: body.value, legacy: true })
    else out.rejected.push({ reason: `no device for reading "${String(body.type).slice(0, 24)}"`, item: null })
    return out
  }

  // Format 3: the all-in-one node payload.
  let matched = false
  for (const [key, id] of Object.entries(LEGACY_FLAT_KEYS)) {
    if (has(body, key)) {
      matched = true
      out.observations.push({ id, raw: body[key], legacy: true })
    }
  }
  if (!matched) out.rejected.push({ reason: 'no recognised fields', item: null })
  return out
}
