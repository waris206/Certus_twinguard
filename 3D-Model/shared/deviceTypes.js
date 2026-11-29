/**
 * Device catalogue: the one place that says what kinds of sensor the twin understands.
 * Pure data, no React and no Node APIs, so the server (validation, auto-placement) and the
 * browser (rendering, build palette) agree on it.
 *
 * `kind`  number | boolean. Booleans: motion/flame/light true = active, contact true = OPEN.
 * `mount` where it can physically be fixed: a wall tag or the ceiling.
 * `size`  footprint [width, height] in metres, used for collision between devices.
 */
export const DEVICE_TYPES = {
  temperature: { label: 'Temperature', short: 'temp', kind: 'number', unit: '°C', min: -40, max: 125, mount: 'wall', size: [0.4, 0.3] },
  humidity: { label: 'Humidity', short: 'hum', kind: 'number', unit: '%', min: 0, max: 100, mount: 'wall', size: [0.4, 0.3] },
  lux: { label: 'Light level', short: 'lux', kind: 'number', unit: 'lux', min: 0, max: 200_000, mount: 'wall', size: [0.4, 0.3] },
  motion: { label: 'Motion (PIR)', short: 'pir', kind: 'boolean', mount: 'wall', size: [0.48, 0.22] },
  flame: { label: 'Flame', short: 'flame', kind: 'boolean', mount: 'wall', size: [0.48, 0.22] },
  contact: { label: 'Door / window contact', short: 'contact', kind: 'boolean', mount: 'wall', size: [0.48, 0.22] },
  light: { label: 'Smart light', short: 'light', kind: 'boolean', mount: 'ceiling', size: [0.6, 0.6] },
  generic: { label: 'Custom sensor', short: 'sensor', kind: 'number', unit: '', min: -1e9, max: 1e9, mount: 'wall', size: [0.4, 0.3] },
}

/** Display / palette order. */
export const TYPE_ORDER = ['temperature', 'humidity', 'lux', 'motion', 'flame', 'contact', 'light', 'generic']

export const isDeviceType = (type) => typeof type === 'string' && Object.hasOwn(DEVICE_TYPES, type)

/** Device ids double as MQTT topic segments and URL path parts, so keep them boring. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,47}$/

/** Ceiling luminaire geometry (shared by the default seed, ghost preview and renderer). */
export const LIGHT_MOUNT = { y: 2.7, mountHeight: 2.78 }

/** Labels for the boolean states, per type: [inactive, active]. */
export const STATE_WORDS = {
  motion: ['CLEAR', 'MOTION'],
  flame: ['NORMAL', 'FIRE'],
  contact: ['CLOSED', 'OPEN'],
  light: ['OFF', 'ON'],
}

export function cleanText(value, max) {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

/** First free `home-<short>-NN` id for a type, given the ids already taken. */
export function suggestId(type, takenIds) {
  const short = DEVICE_TYPES[type]?.short ?? 'dev'
  const taken = new Set(takenIds)
  for (let n = 1; n < 1000; n++) {
    const id = `home-${short}-${String(n).padStart(2, '0')}`
    if (!taken.has(id)) return id
  }
  return `home-${short}-${Date.now().toString(36)}`
}
