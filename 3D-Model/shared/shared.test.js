import test from 'node:test'
import assert from 'node:assert/strict'
import { coerce, parseMessage } from './ingest.js'
import { DEFAULT_DEVICES } from './defaultDevices.js'
import { suggestId } from './deviceTypes.js'
import {
  findFreeSlot,
  normalizePlacement,
  placementFromHit,
  raycastSurfaces,
  surfacePlacement,
  validatePlacement,
} from './placement.js'

// ---------------------------------------------------------------- ingest

test('coerce: booleans accept numbers, words and reject garbage', () => {
  assert.deepEqual(coerce('motion', 'motion'), { ok: true, value: true })
  assert.deepEqual(coerce('motion', 'No'), { ok: true, value: false })
  assert.deepEqual(coerce('contact', 1), { ok: true, value: true })
  assert.deepEqual(coerce('contact', 'closed'), { ok: true, value: false })
  assert.equal(coerce('flame', 'banana').ok, false, 'unknown word must not read as "no fire"')
  assert.equal(coerce('flame', NaN).ok, false)
})

test('coerce: numbers are clamped, non-finite rejected', () => {
  assert.equal(coerce('humidity', 150).value, 100)
  assert.equal(coerce('lux', -5).value, 0)
  assert.equal(coerce('temperature', '23.5').value, 23.5)
  assert.equal(coerce('temperature', '').ok, false)
  assert.equal(coerce('temperature', Infinity).ok, false)
  assert.equal(coerce('nope', 1).ok, false)
})

test('parseMessage: the all-in-one node payload maps to the built-in devices', () => {
  const { observations } = parseMessage({
    doorOpen: 1, lightIntensityLux: 3350.5, motionDetected: 'No', temperatureC: 23.5,
    humidityPercent: 52, lightOn: 0, flameDetected: 0,
  })
  const byId = Object.fromEntries(observations.map((o) => [o.id, o]))
  assert.equal(observations.length, 7)
  assert.ok(observations.every((o) => o.legacy))
  assert.equal(byId['home-door-01'].raw, 1)
  assert.equal(byId['home-lux-01'].raw, 3350.5)
  assert.equal(byId['home-pir-01'].raw, 'No')
})

test('parseMessage: the Arduino bridge format (one reading per message)', () => {
  const { observations, rejected } = parseMessage({ type: 'temperature', value: 23, timestamp: 'x' })
  assert.deepEqual(observations, [{ id: 'home-temp-01', raw: 23, legacy: true }])
  assert.equal(rejected.length, 0)
  const f = parseMessage({ type: 'temperatureF', value: 73 })
  assert.equal(f.observations.length, 0)
  assert.match(f.rejected[0].reason, /no device/)
})

test('parseMessage: per-device messages, batches, topic ids and bad input', () => {
  const one = parseMessage({ deviceId: 'kitchen-temp-01', type: 'temperature', value: 25.1, name: ' Kitchen ' })
  assert.equal(one.observations[0].id, 'kitchen-temp-01')
  assert.equal(one.observations[0].name, 'Kitchen')
  assert.equal(one.observations[0].legacy, false)

  const batch = parseMessage({ devices: [{ deviceId: 'aaa-01', value: 1 }, { deviceId: 'bbb-01', state: 'on' }] })
  assert.equal(batch.observations.length, 2)

  assert.equal(parseMessage(7, 'home-x-01').observations[0].raw, 7)
  assert.match(parseMessage({ deviceId: 'Bad Id!', value: 1 }).rejected[0].reason, /invalid deviceId/)
  assert.match(parseMessage({ deviceId: 'ok-id-01' }).rejected[0].reason, /no value/)
  assert.match(parseMessage({ deviceId: 'ok-id-01', type: 'toaster', value: 1 }).rejected[0].reason, /unknown type/)
  assert.match(parseMessage('text').rejected[0].reason, /JSON object/)
  assert.match(parseMessage({ hello: 1 }).rejected[0].reason, /no recognised/)
})

// -------------------------------------------------------------- placement

test('the seed devices are valid against each other', () => {
  for (const d of DEFAULT_DEVICES) {
    const result = validatePlacement(d.type, d.placement, DEFAULT_DEVICES, d.id)
    assert.equal(result.ok, true, `${d.id}: ${result.reason}`)
  }
})

test('validatePlacement: rejects overlaps, openings, corners and wrong mounts', () => {
  const temp = DEFAULT_DEVICES.find((d) => d.id === 'home-temp-01')
  const clash = surfacePlacement('west', -1.5, 1.5)
  assert.match(validatePlacement('humidity', clash, DEFAULT_DEVICES).reason, /overlaps/)
  assert.equal(validatePlacement('temperature', temp.placement, DEFAULT_DEVICES, temp.id).ok, true, 'ignoreId lets a device move onto itself')

  const onWindow = surfacePlacement('west', 1.2, 1.5)
  assert.match(validatePlacement('temperature', onWindow, DEFAULT_DEVICES).reason, /door or window/)

  assert.match(validatePlacement('temperature', surfacePlacement('north', -5.9, 1.5), []).reason, /corner/)
  assert.match(validatePlacement('temperature', surfacePlacement('north', 0, 2.95), []).reason, /high or too low/)
  assert.match(validatePlacement('light', surfacePlacement('north', 0, 1.5), []).reason, /ceiling/)
})

test('validatePlacement: ceiling lights keep their distance', () => {
  const lamp = DEFAULT_DEVICES.find((d) => d.type === 'light')
  const near = { surface: 'ceiling', position: [0.4, 2.7, -0.6], rotation: [0, 0, 0] }
  assert.match(validatePlacement('light', near, DEFAULT_DEVICES).reason, /too close to/)
  const far = { surface: 'ceiling', position: [3, 2.7, -0.6], rotation: [0, 0, 0] }
  assert.equal(validatePlacement('light', far, DEFAULT_DEVICES).ok, true)
  assert.equal(validatePlacement('light', lamp.placement, DEFAULT_DEVICES, lamp.id).ok, true)
})

test('raycastSurfaces: reaches the interior of the far wall, never the back of the near one', () => {
  // outside to the south, looking north
  const hit = raycastSurfaces([0, 1.65, 12], [0, 0, -1], 'wall')
  assert.equal(hit.surface, 'north')
  // standing inside facing west
  assert.equal(raycastSurfaces([0, 1.65, 0], [-1, 0, 0], 'wall').surface, 'west')
  // from the orbit camera towards the west wall interior
  const o = [6.5, 7.5, 10]
  const target = [-5.9, 1.5, -1]
  const d = target.map((v, i) => v - o[i])
  const len = Math.hypot(...d)
  assert.equal(raycastSurfaces(o, d.map((v) => v / len), 'wall').surface, 'west')
  // looking up reaches the ceiling plane
  assert.equal(raycastSurfaces([0, 1.65, 0], [0, 1, 0], 'ceiling').surface, 'ceiling')
  assert.equal(raycastSurfaces([0, 1.65, 0], [0, -1, 0], 'ceiling'), null, 'looking down never reaches the ceiling')
})

test('placementFromHit snaps to the grid and keeps the footprint on the wall', () => {
  const p = placementFromHit('temperature', { surface: 'north', u: 0.123, v: 1.487 })
  assert.equal(p.surface, 'north')
  assert.deepEqual(p.rotation, [0, 0, 0])
  assert.equal(p.position[0], 0.1)
  assert.equal(p.position[1], 1.5)
  const edge = placementFromHit('temperature', { surface: 'north', u: 5.99, v: 1.5 })
  assert.equal(validatePlacement('temperature', edge, []).ok, true, 'clamped inside the corner margin')
  // wall tags face into the room
  assert.equal(placementFromHit('motion', { surface: 'south', u: 0, v: 1.5 }).rotation[1], 3.142)
  assert.equal(placementFromHit('motion', { surface: 'west', u: 0, v: 1.5 }).rotation[1], 1.571)
})

test('normalizePlacement rebuilds the rotation, so a client cannot store a skewed device', () => {
  const skewed = { surface: 'west', position: [-5.91, 1.5, 0.003], rotation: [1, 2, 3] }
  const clean = normalizePlacement(skewed)
  assert.deepEqual(clean.rotation, [0, 1.571, 0])
  assert.equal(normalizePlacement({ surface: 'moon', position: [0, 0, 0] }), null)
  assert.equal(normalizePlacement({ surface: 'west', position: [0, 'x', 0] }), null)
  assert.equal(normalizePlacement(null), null)
})

test('findFreeSlot fills the wall without collisions and eventually runs out', () => {
  const devices = [...DEFAULT_DEVICES]
  for (let i = 0; i < 40; i++) {
    const placement = findFreeSlot('temperature', devices)
    assert.ok(placement, `slot ${i}`)
    assert.equal(validatePlacement('temperature', placement, devices).ok, true)
    devices.push({ id: `extra-temp-${i}`, type: 'temperature', name: `extra ${i}`, placement })
  }
  assert.ok(findFreeSlot('light', DEFAULT_DEVICES), 'a second ceiling lamp fits')
})

test('suggestId picks the first free number', () => {
  assert.equal(suggestId('temperature', ['home-temp-01', 'home-temp-02']), 'home-temp-03')
  assert.equal(suggestId('motion', []), 'home-pir-01')
  assert.equal(suggestId('generic', ['home-sensor-01']), 'home-sensor-02')
})

test('ESP32 bridge readings land on the built-in devices; smoke has none', () => {
  const ids = (type) => parseMessage({ type, value: 1 }).observations.map((o) => o.id)
  assert.deepEqual(ids('flame'), ['home-flame-01'])
  assert.deepEqual(ids('light_level'), ['home-lux-01'])
  assert.deepEqual(ids('smoke'), [])
})
