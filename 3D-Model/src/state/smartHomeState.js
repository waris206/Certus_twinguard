/**
 * Digital Twin state: a mirror of the server registry, nothing more.
 *
 *   devices   id -> { id, type, name, placement, status, source, ... }   what exists and where
 *   readings  id -> { v, at }                                             latest value (at = client clock)
 *   liveness  id -> 'waiting' | 'live' | 'stale'                          is the sensor reporting?
 *   events    newest first                                                activity feed
 *
 * The browser never edits this directly. Registry changes go through the REST API and come
 * back over the WebSocket, so every viewer converges on the same picture.
 */
import { DEVICE_TYPES } from '../../shared/deviceTypes.js'

export const CONNECTION_STATUS = {
  CONNECTING: 'connecting',
  ONLINE: 'online',
  OFFLINE: 'offline',
}

export const DEFAULT_STALE_MS = 10_000
const MAX_EVENTS = 100

export const ACTIONS = {
  CONNECTION_STATUS: 'connection/status',
  SNAPSHOT: 'twin/snapshot',
  DEVICE: 'twin/device',
  REMOVED: 'twin/removed',
  READINGS: 'twin/readings',
  SWEEP: 'twin/sweep',
  CONFIG: 'twin/config',
}

export const initialSmartHomeState = {
  connection: { source: 'LIVE', status: CONNECTION_STATUS.CONNECTING },
  config: null,
  devices: {},
  readings: {},
  liveness: {},
  events: [],
  eventSeq: 0,
}

const staleMsOf = (state) => state.config?.staleMs ?? DEFAULT_STALE_MS

function liveness(reading, now, staleMs) {
  if (!reading) return 'waiting'
  return now - reading.at <= staleMs ? 'live' : 'stale'
}

/** Appends activity events (newest first) and keeps the feed bounded. */
function withEvents(state, entries, now) {
  if (!entries.length) return state
  let seq = state.eventSeq
  const stamped = entries.map((entry) => ({ id: ++seq, ts: now, ...entry })).reverse()
  return { ...state, eventSeq: seq, events: [...stamped, ...state.events].slice(0, MAX_EVENTS) }
}

/** What a boolean reading changing means, in words. Numeric readings do not make events. */
function transitionEvent(device, active) {
  const name = device.name
  switch (device.type) {
    case 'contact':
      return { kind: 'contact', tone: active ? 'warn' : 'ok', text: `${name} ${active ? 'opened' : 'closed'}` }
    case 'motion':
      return { kind: 'motion', tone: active ? 'warn' : 'info', text: active ? `Motion detected (${name})` : `Motion cleared (${name})` }
    case 'flame':
      return active
        ? { kind: 'fire', tone: 'alarm', toast: true, text: `FIRE detected by ${name}` }
        : { kind: 'fire', tone: 'ok', text: `${name} back to normal` }
    case 'light':
      return { kind: 'light', tone: 'info', text: `${name} turned ${active ? 'on' : 'off'}` }
    default:
      return null
  }
}

export function smartHomeReducer(state, action) {
  const now = action.now ?? Date.now()

  switch (action.type) {
    case ACTIONS.CONNECTION_STATUS:
      if (state.connection.status === action.payload.status) return state
      return { ...state, connection: { ...state.connection, ...action.payload } }

    case ACTIONS.CONFIG:
      return { ...state, config: { ...state.config, ...action.payload } }

    case ACTIONS.SNAPSHOT: {
      const { devices = [], readings = [], config = null } = action.payload
      const staleMs = config?.staleMs ?? DEFAULT_STALE_MS
      const nextDevices = Object.fromEntries(devices.map((d) => [d.id, d]))
      const nextReadings = {}
      for (const r of readings) if (nextDevices[r.id]) nextReadings[r.id] = { v: r.v, at: now - (r.ageMs ?? 0) }
      const nextLiveness = Object.fromEntries(devices.map((d) => [d.id, liveness(nextReadings[d.id], now, staleMs)]))
      return withEvents(
        { ...state, config, devices: nextDevices, readings: nextReadings, liveness: nextLiveness },
        [{ kind: 'system', tone: 'info', text: `Connected: ${devices.length} device${devices.length === 1 ? '' : 's'}` }],
        now,
      )
    }

    case ACTIONS.DEVICE: {
      const { change, device } = action.payload
      const known = state.devices[device.id]
      const next = {
        ...state,
        devices: { ...state.devices, [device.id]: device },
        liveness: { ...state.liveness, [device.id]: state.liveness[device.id] ?? liveness(state.readings[device.id], now, staleMsOf(state)) },
      }
      const events = []
      if (change === 'discovered') {
        events.push({
          kind: 'discovered',
          tone: device.status === 'pending' ? 'warn' : 'info',
          toast: true,
          text: device.status === 'pending' ? `New device waiting for approval: ${device.name} (${device.id})` : `New device discovered: ${device.name} (${device.id})`,
        })
      } else if (change === 'added') events.push({ kind: 'added', tone: 'ok', text: `Device added: ${device.name}` })
      else if (change === 'approved') events.push({ kind: 'approved', tone: 'ok', text: `Device approved: ${device.name}` })
      else if (known && JSON.stringify(known.placement) !== JSON.stringify(device.placement)) {
        events.push({ kind: 'moved', tone: 'info', text: `${device.name} moved` })
      }
      return withEvents(next, events, now)
    }

    case ACTIONS.REMOVED: {
      const { id } = action.payload
      const device = state.devices[id]
      if (!device) return state
      const { [id]: _device, ...devices } = state.devices
      const { [id]: _reading, ...readings } = state.readings
      const { [id]: _live, ...live } = state.liveness
      return withEvents({ ...state, devices, readings, liveness: live }, [{ kind: 'removed', tone: 'warn', text: `Device removed: ${device.name}` }], now)
    }

    case ACTIONS.READINGS: {
      const readings = { ...state.readings }
      const live = { ...state.liveness }
      const events = []
      for (const item of action.payload.items) {
        const device = state.devices[item.id]
        if (!device) continue
        const previous = state.readings[item.id]
        const wasStale = state.liveness[item.id] === 'stale'
        readings[item.id] = { v: item.v, at: now - (item.ageMs ?? 0) }
        live[item.id] = 'live'

        if (wasStale) events.push({ kind: 'online', tone: 'ok', text: `${device.name} is reporting again` })
        if (DEVICE_TYPES[device.type]?.kind === 'boolean' && previous && previous.v !== item.v) {
          const event = transitionEvent(device, Boolean(item.v))
          if (event) events.push(event)
        }
      }
      return withEvents({ ...state, readings, liveness: live }, events, now)
    }

    case ACTIONS.SWEEP: {
      const staleMs = staleMsOf(state)
      let changed = false
      const live = { ...state.liveness }
      const events = []
      for (const id of Object.keys(state.devices)) {
        const reading = state.readings[id]
        if (reading && live[id] === 'live' && now - reading.at > staleMs) {
          live[id] = 'stale'
          changed = true
          events.push({ kind: 'silent', tone: 'warn', text: `${state.devices[id].name} stopped reporting` })
        }
      }
      return changed ? withEvents({ ...state, liveness: live }, events, now) : state
    }

    default:
      return state
  }
}
