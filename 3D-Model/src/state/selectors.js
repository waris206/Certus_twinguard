import { DEVICE_TYPES, STATE_WORDS, TYPE_ORDER } from '../../shared/deviceTypes.js'

/** Active devices in palette order, then id. Pending ones are listed separately. */
export function activeDevices(state) {
  return Object.values(state.devices)
    .filter((d) => d.status === 'active')
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.id.localeCompare(b.id))
}

export const pendingDevices = (state) => Object.values(state.devices).filter((d) => d.status === 'pending')

/** Latest value, or null when the sensor is not currently reporting (unknown beats stale). */
export function liveValue(state, id) {
  return state.liveness[id] === 'live' ? (state.readings[id]?.v ?? null) : null
}

/** True when any live device of this type reports an active state (fire, motion...). */
export function anyActive(state, type) {
  return Object.values(state.devices).some((d) => d.type === type && d.status === 'active' && liveValue(state, d.id) === true)
}

/** Mean of the live light-level sensors, or null when there are none. */
export function meanLux(state) {
  const values = Object.values(state.devices)
    .filter((d) => d.type === 'lux' && d.status === 'active')
    .map((d) => liveValue(state, d.id))
    .filter((v) => v !== null)
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
}

export const deviceByRole = (state, role) => Object.values(state.devices).find((d) => d.role === role && d.status === 'active')

/** Human text for a reading: "23.5 °C", "OPEN", "ON". */
export function formatReading(device, value) {
  if (value === null || value === undefined) return '--'
  const def = DEVICE_TYPES[device.type]
  if (def.kind === 'boolean') return STATE_WORDS[device.type][value ? 1 : 0]
  const unit = device.type === 'generic' ? device.unit : def.unit
  if (device.type === 'temperature') return `${value.toFixed(1)} ${unit}`
  if (device.type === 'humidity') return `${Math.round(value)} ${unit}`
  if (device.type === 'lux') return `${value >= 1000 ? `${(value / 1000).toFixed(1)}k` : Math.round(value)} ${unit}`
  const text = Number.isInteger(value) ? String(value) : value.toFixed(Math.abs(value) < 100 ? 2 : 1)
  return unit ? `${text} ${unit}` : text
}

/** 'live' | 'waiting' | 'stale' | 'pending' for badges. */
export const statusOf = (state, device) => (device.status === 'pending' ? 'pending' : (state.liveness[device.id] ?? 'waiting'))
