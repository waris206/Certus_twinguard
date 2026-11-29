import fs from 'node:fs'
import path from 'node:path'
import { DEVICE_TYPES, ID_PATTERN, cleanText, isDeviceType, suggestId } from '../shared/deviceTypes.js'
import { DEFAULT_DEVICES } from '../shared/defaultDevices.js'
import { coerce } from '../shared/ingest.js'
import { findFreeSlot, normalizePlacement, validatePlacement } from '../shared/placement.js'

const SOURCES = new Set(['builtin', 'user', 'discovered'])

const fail = (status, error) => ({ ok: false, status, error })

/**
 * The device registry: which sensors exist, where they are mounted, and their latest reading.
 * This is the twin's single source of truth. Every viewer gets it over the WebSocket and
 * nobody else can change it except through add / update / remove / approve / ingest.
 *
 * Registry entries persist to <dataDir>/devices.json. Readings are deliberately NOT persisted:
 * after a restart a sensor shows "awaiting data" until it really reports, rather than
 * displaying a value from before the restart as if it were live.
 */
export function createRegistry({ dataDir, maxDevices = 64, admission = 'auto', emit = () => {}, log = console } = {}) {
  const file = dataDir ? path.join(dataDir, 'devices.json') : null
  const devices = new Map()
  const readings = new Map() // id -> { v, at }
  let saveTimer = null

  const all = () => [...devices.values()]
  const placed = () => all().filter((d) => d.status === 'active')

  function sanitize(raw) {
    if (!raw || typeof raw !== 'object') return null
    if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id) || !isDeviceType(raw.type)) return null
    const def = DEVICE_TYPES[raw.type]
    const device = {
      id: raw.id,
      type: raw.type,
      name: cleanText(raw.name, 40) || def.label,
      source: SOURCES.has(raw.source) ? raw.source : 'user',
      status: raw.status === 'pending' ? 'pending' : 'active',
      placement: null,
    }
    if (raw.type === 'generic') device.unit = cleanText(raw.unit, 12)
    if (raw.role === 'front-door' && raw.type === 'contact' && device.source === 'builtin') device.role = 'front-door'
    const placement = normalizePlacement(raw.placement)
    if (placement && validatePlacement(device.type, placement, [], device.id).ok) device.placement = placement
    return device
  }

  function load() {
    if (file && fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        for (const entry of Array.isArray(parsed?.devices) ? parsed.devices : []) {
          const device = sanitize(entry)
          if (device && !devices.has(device.id) && devices.size < maxDevices) devices.set(device.id, device)
        }
        log.info?.(`registry: loaded ${devices.size} device(s) from ${file}`)
        return
      } catch (error) {
        const aside = `${file}.corrupt-${Date.now()}`
        try {
          fs.renameSync(file, aside)
        } catch {
          /* nothing more we can do */
        }
        log.warn?.(`registry: ${file} unreadable (${error.message}); moved aside to ${aside}, starting from defaults`)
      }
    }
    for (const entry of DEFAULT_DEVICES) devices.set(entry.id, sanitize(entry))
    save()
  }

  function writeNow() {
    if (!file) return
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices: all() }, null, 2))
      fs.renameSync(tmp, file) // atomic: a crash mid-write cannot leave half a file
    } catch (error) {
      log.error?.(`registry: could not save ${file}: ${error.message}`)
    }
  }

  function save() {
    if (!file || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      writeNow()
    }, 250)
    saveTimer.unref?.()
  }

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
      writeNow()
    }
  }

  const readingMessage = (id, now) => {
    const reading = readings.get(id)
    return reading ? { id, v: reading.v, ageMs: Math.max(0, now - reading.at) } : null
  }

  /** Cleans a user-supplied placement or finds the first free slot when none was given. */
  function resolvePlacement(type, requested, ignoreId) {
    if (requested === undefined || requested === null) return { ok: true, placement: findFreeSlot(type, placed()) }
    const placement = normalizePlacement(requested)
    if (!placement) return fail(422, 'invalid placement')
    const check = validatePlacement(type, placement, placed(), ignoreId)
    return check.ok ? { ok: true, placement } : fail(422, check.reason)
  }

  load()

  return {
    list: all,
    get: (id) => devices.get(id),
    has: (id) => devices.has(id),
    flush,

    snapshot(now = Date.now()) {
      return { devices: all(), readings: [...readings.keys()].map((id) => readingMessage(id, now)) }
    },

    /** A reading that is still current, for the CTE state publisher. */
    latest: (id) => readings.get(id),

    add(input, { source = 'user' } = {}) {
      if (!input || !isDeviceType(input.type)) return fail(422, 'unknown device type')
      if (devices.size >= maxDevices) return fail(409, `device limit reached (${maxDevices})`)

      const id = input.id === undefined || input.id === '' ? suggestId(input.type, devices.keys()) : String(input.id).trim()
      if (!ID_PATTERN.test(id)) return fail(422, 'id must be 3-48 characters: a-z, 0-9, - or _')
      if (devices.has(id)) return fail(409, `a device with id "${id}" already exists`)

      const resolved = resolvePlacement(input.type, input.placement)
      if (!resolved.ok) return resolved

      const device = sanitize({ ...input, id, source, status: 'active', placement: resolved.placement })
      devices.set(id, device)
      save()
      emit({ type: 'device', change: 'added', device })
      return { ok: true, device }
    },

    update(id, patch) {
      const device = devices.get(id)
      if (!device) return fail(404, 'no such device')
      const next = { ...device }

      if (patch.name !== undefined) {
        const name = cleanText(patch.name, 40)
        if (!name) return fail(422, 'name cannot be empty')
        next.name = name
      }
      if (patch.unit !== undefined && device.type === 'generic') next.unit = cleanText(patch.unit, 12)
      if (patch.placement !== undefined) {
        if (patch.placement === null) next.placement = null
        else {
          const resolved = resolvePlacement(device.type, patch.placement, id)
          if (!resolved.ok) return resolved
          next.placement = resolved.placement
        }
      }

      devices.set(id, next)
      save()
      emit({ type: 'device', change: 'updated', device: next })
      return { ok: true, device: next }
    },

    remove(id) {
      if (!devices.delete(id)) return fail(404, 'no such device')
      readings.delete(id)
      save()
      emit({ type: 'removed', id })
      return { ok: true }
    },

    /** Accepts a device that was waiting for approval. */
    approve(id) {
      const device = devices.get(id)
      if (!device) return fail(404, 'no such device')
      if (device.status === 'active') return { ok: true, device }
      const next = { ...device, status: 'active', placement: findFreeSlot(device.type, placed()) }
      devices.set(id, next)
      save()
      emit({ type: 'device', change: 'approved', device: next })
      return { ok: true, device: next }
    },

    /**
     * Applies parsed observations (see shared/ingest.js). Legacy observations only update
     * built-in devices; per-device ones may register a new device.
     */
    ingest(observations, now = Date.now()) {
      const result = { accepted: 0, created: [], ignored: 0, rejected: [] }
      const items = []

      for (const o of observations) {
        let device = devices.get(o.id)

        if (!device) {
          if (o.legacy) {
            result.ignored++
            continue
          }
          if (!isDeviceType(o.type)) {
            result.rejected.push({ id: o.id, reason: 'unknown device: include a "type" to register it' })
            continue
          }
          if (!coerce(o.type, o.raw).ok) {
            result.rejected.push({ id: o.id, reason: 'invalid value for a new device' })
            continue
          }
          if (devices.size >= maxDevices) {
            result.rejected.push({ id: o.id, reason: `device limit reached (${maxDevices})` })
            continue
          }
          const status = admission === 'auto' ? 'active' : 'pending'
          const placement = status === 'active' ? findFreeSlot(o.type, placed()) : null
          device = sanitize({ id: o.id, type: o.type, name: o.name, unit: o.unit, source: 'discovered', status, placement })
          if (!device) {
            result.rejected.push({ id: o.id, reason: 'invalid device' })
            continue
          }
          devices.set(device.id, device)
          result.created.push(device.id)
          save()
          emit({ type: 'device', change: 'discovered', device })
        } else if (o.type && o.type !== device.type) {
          result.rejected.push({ id: o.id, reason: `type mismatch: registered as ${device.type}` })
          continue
        }

        const value = coerce(device.type, o.raw)
        if (!value.ok) {
          result.rejected.push({ id: o.id, reason: value.reason })
          continue
        }
        readings.set(device.id, { v: value.value, at: now })
        items.push({ id: device.id, v: value.value, ageMs: 0 })
        result.accepted++
      }

      if (items.length) emit({ type: 'readings', items })
      return result
    },
  }
}
