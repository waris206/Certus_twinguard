import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRegistry } from './registry.js'
import { parseMessage } from '../shared/ingest.js'
import { validatePlacement } from '../shared/placement.js'
import { surfacePlacement } from '../shared/placement.js'
import { tmpDir } from './helpers.js'

const quiet = { info() {}, warn() {}, error() {} }
const make = (opts = {}) => {
  const events = []
  const registry = createRegistry({ dataDir: tmpDir('reg'), emit: (m) => events.push(m), log: quiet, ...opts })
  return { registry, events }
}
const ingest = (registry, body) => registry.ingest(parseMessage(body).observations)

test('a fresh registry is seeded with the sensor node and persists it', () => {
  const dataDir = tmpDir('reg')
  const { registry } = make({ dataDir })
  assert.equal(registry.list().length, 7)
  assert.equal(registry.get('home-door-01').role, 'front-door')
  registry.flush()
  assert.ok(fs.existsSync(path.join(dataDir, 'devices.json')))
})

test('devices survive a restart, readings do not', () => {
  const dataDir = tmpDir('reg')
  const first = make({ dataDir })
  assert.equal(first.registry.add({ type: 'temperature', name: 'Kitchen' }).ok, true)
  ingest(first.registry, { temperatureC: 21 })
  first.registry.flush()

  const second = make({ dataDir })
  assert.equal(second.registry.list().length, 8)
  assert.ok(second.registry.list().some((d) => d.name === 'Kitchen'))
  assert.equal(second.registry.snapshot().readings.length, 0, 'a restarted twin must not show pre-restart values as live')
})

test('a corrupt registry file is set aside, not trusted and not overwritten silently', () => {
  const dataDir = tmpDir('reg')
  fs.writeFileSync(path.join(dataDir, 'devices.json'), '{ this is not json')
  const { registry } = make({ dataDir })
  assert.equal(registry.list().length, 7, 'fell back to the defaults')
  assert.ok(fs.readdirSync(dataDir).some((f) => f.includes('.corrupt-')))
})

test('a hand-edited file cannot smuggle in bad ids, types, roles or placements', () => {
  const dataDir = tmpDir('reg')
  fs.writeFileSync(
    path.join(dataDir, 'devices.json'),
    JSON.stringify({
      version: 1,
      devices: [
        { id: 'Bad Id', type: 'temperature' },
        { id: 'ok-temp-01', type: 'toaster' },
        { id: 'ok-temp-02', type: 'temperature', name: 'x'.repeat(500), role: 'front-door', placement: { surface: 'west', position: [-5.91, 1.5, 1.2] } },
      ],
    }),
  )
  const { registry } = make({ dataDir })
  assert.equal(registry.list().length, 1)
  const device = registry.get('ok-temp-02')
  assert.equal(device.name.length, 40)
  assert.equal(device.role, undefined, 'only built-ins may bind the door')
  assert.equal(device.placement, null, 'a placement inside a window is dropped, the device stays unplaced')
})

test('legacy payloads update built-ins but never create devices', () => {
  const { registry, events } = make()
  const result = ingest(registry, { temperatureC: 24.5, doorOpen: 1, lightOn: 'on', flameDetected: 0 })
  assert.equal(result.accepted, 4)
  assert.equal(registry.latest('home-temp-01').v, 24.5)
  assert.equal(registry.latest('home-door-01').v, true)
  assert.equal(events.at(-1).type, 'readings')

  registry.remove('home-temp-01')
  const again = ingest(registry, { temperatureC: 25 })
  assert.equal(again.ignored, 1)
  assert.equal(registry.has('home-temp-01'), false, 'a removed built-in is not resurrected by old firmware')
})

test('auto-admission: an unknown sensor joins, gets a valid free slot and reports', () => {
  const { registry, events } = make()
  const result = ingest(registry, { deviceId: 'kitchen-temp-01', type: 'temperature', value: 25.1, name: 'Kitchen' })
  assert.deepEqual(result.created, ['kitchen-temp-01'])
  const device = registry.get('kitchen-temp-01')
  assert.equal(device.source, 'discovered')
  assert.equal(device.status, 'active')
  assert.equal(registry.latest('kitchen-temp-01').v, 25.1)
  assert.equal(validatePlacement('temperature', device.placement, registry.list(), device.id).ok, true)
  assert.ok(events.some((e) => e.type === 'device' && e.change === 'discovered'))
})

test('approval mode: a discovered sensor waits, has no 3D presence, and is placed on approval', () => {
  const { registry } = make({ admission: 'approve' })
  ingest(registry, { deviceId: 'rogue-sensor-01', type: 'motion', value: 1 })
  assert.equal(registry.get('rogue-sensor-01').status, 'pending')
  assert.equal(registry.get('rogue-sensor-01').placement, null)
  assert.equal(registry.latest('rogue-sensor-01').v, true, 'its readings are kept so the admin sees it is alive')

  const approved = registry.approve('rogue-sensor-01')
  assert.equal(approved.device.status, 'active')
  assert.ok(approved.device.placement)
  assert.equal(registry.approve('missing-id-01').status, 404)
})

test('discovery refuses garbage and respects the device cap', () => {
  const { registry } = make({ maxDevices: 8 })
  assert.equal(ingest(registry, { deviceId: 'new-thing-01', value: 1 }).rejected[0].reason.includes('type'), true)
  assert.equal(ingest(registry, { deviceId: 'new-flame-01', type: 'flame', value: 'banana' }).rejected.length, 1)
  assert.equal(registry.has('new-flame-01'), false, 'a bad first value must not create the device')

  assert.deepEqual(ingest(registry, { deviceId: 'room-temp-08', type: 'temperature', value: 20 }).created, ['room-temp-08'])
  const flood = ingest(registry, { deviceId: 'room-temp-09', type: 'temperature', value: 20 })
  assert.match(flood.rejected[0].reason, /limit/)
  assert.equal(registry.list().length, 8)
})

test('a known device rejects a different type and bad values keep the last good reading', () => {
  const { registry } = make()
  ingest(registry, { deviceId: 'home-temp-01', type: 'temperature', value: 22 })
  assert.match(ingest(registry, { deviceId: 'home-temp-01', type: 'humidity', value: 50 }).rejected[0].reason, /type mismatch/)
  assert.equal(ingest(registry, { deviceId: 'home-temp-01', value: 'hot' }).rejected.length, 1)
  assert.equal(registry.latest('home-temp-01').v, 22)
})

test('add: ids are generated, validated and unique; placement is checked', () => {
  const { registry } = make()
  const first = registry.add({ type: 'temperature', placement: surfacePlacement('north', 0, 1.5) })
  assert.equal(first.device.id, 'home-temp-02')

  assert.equal(registry.add({ type: 'temperature', id: 'home-temp-02' }).status, 409)
  assert.equal(registry.add({ type: 'temperature', id: 'No Spaces!' }).status, 422)
  assert.equal(registry.add({ type: 'toaster' }).status, 422)
  assert.equal(registry.add({ type: 'temperature', placement: surfacePlacement('north', 0.1, 1.5) }).status, 422, 'overlaps the sensor just added')
  assert.equal(registry.add({ type: 'temperature', placement: { surface: 'west', position: 'nope' } }).status, 422)

  const claimed = registry.add({ type: 'contact', role: 'front-door' })
  assert.equal(claimed.device.role, undefined, 'a user cannot claim the front-door role')
})

test('add: no placement means the first free slot, and the result can always be placed', () => {
  const { registry } = make()
  const added = registry.add({ type: 'light' })
  assert.equal(added.device.placement.surface, 'ceiling')
  assert.equal(validatePlacement('light', added.device.placement, registry.list(), added.device.id).ok, true)
})

test('update: rename, move, unplace; invalid moves are refused', () => {
  const { registry, events } = make()
  assert.equal(registry.update('home-temp-01', { name: 'Hall' }).device.name, 'Hall')
  assert.equal(registry.update('home-temp-01', { name: '   ' }).status, 422)

  const moved = registry.update('home-temp-01', { placement: surfacePlacement('north', 0, 1.5) })
  assert.equal(moved.device.placement.surface, 'north')
  assert.equal(registry.update('home-temp-01', { placement: surfacePlacement('west', 1.2, 1.5) }).status, 422, 'a window blocks it')
  assert.equal(registry.update('home-temp-01', { placement: null }).device.placement, null)
  assert.equal(registry.update('nope-nope-01', { name: 'x' }).status, 404)
  assert.ok(events.filter((e) => e.change === 'updated').length >= 3)
})

test('remove drops the device and its reading and tells the viewers', () => {
  const { registry, events } = make()
  ingest(registry, { temperatureC: 20 })
  assert.equal(registry.remove('home-temp-01').ok, true)
  assert.equal(registry.latest('home-temp-01'), undefined)
  assert.deepEqual(events.at(-1), { type: 'removed', id: 'home-temp-01' })
  assert.equal(registry.remove('home-temp-01').status, 404)
})
