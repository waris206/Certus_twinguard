import test from 'node:test'
import assert from 'node:assert/strict'
import { ACTIONS, initialSmartHomeState, smartHomeReducer } from './smartHomeState.js'
import { activeDevices, anyActive, deviceByRole, formatReading, liveValue, meanLux, pendingDevices, statusOf } from './selectors.js'
import { DEFAULT_DEVICES } from '../../shared/defaultDevices.js'

const T0 = 1_000_000
const snapshot = (extra = {}) => ({
  type: ACTIONS.SNAPSHOT,
  now: T0,
  payload: { devices: DEFAULT_DEVICES, readings: [], config: { staleMs: 10_000 }, ...extra },
})
const reduce = (state, ...actions) => actions.reduce(smartHomeReducer, state)
const readings = (items, now) => ({ type: ACTIONS.READINGS, now, payload: { items } })

test('snapshot loads the registry; sensors with no reading are waiting, never live', () => {
  const state = reduce(initialSmartHomeState, snapshot())
  assert.equal(activeDevices(state).length, 7)
  assert.equal(state.liveness['home-temp-01'], 'waiting')
  assert.equal(liveValue(state, 'home-temp-01'), null)
  assert.equal(deviceByRole(state, 'front-door').id, 'home-door-01')
})

test('a snapshot reading keeps its true age: an old reading arrives already stale', () => {
  const state = reduce(initialSmartHomeState, snapshot({ readings: [{ id: 'home-temp-01', v: 22, ageMs: 60_000 }, { id: 'home-hum-01', v: 40, ageMs: 500 }] }))
  assert.equal(state.liveness['home-temp-01'], 'stale')
  assert.equal(liveValue(state, 'home-temp-01'), null, 'stale is shown as unknown, not as the old number')
  assert.equal(state.liveness['home-hum-01'], 'live')
  assert.equal(liveValue(state, 'home-hum-01'), 40)
})

test('boolean transitions become activity events, numbers do not, the first reading does not', () => {
  let state = reduce(initialSmartHomeState, snapshot())
  state = reduce(state, readings([{ id: 'home-door-01', v: false, ageMs: 0 }, { id: 'home-temp-01', v: 20, ageMs: 0 }], T0 + 1000))
  const baseline = state.events.length
  state = reduce(state, readings([{ id: 'home-door-01', v: true, ageMs: 0 }, { id: 'home-temp-01', v: 21, ageMs: 0 }], T0 + 2000))
  assert.equal(state.events.length, baseline + 1)
  assert.equal(state.events[0].text, 'Front door opened')

  state = reduce(state, readings([{ id: 'home-flame-01', v: false, ageMs: 0 }], T0 + 3000), readings([{ id: 'home-flame-01', v: true, ageMs: 0 }], T0 + 4000))
  assert.equal(state.events[0].kind, 'fire')
  assert.equal(state.events[0].tone, 'alarm')
  assert.equal(state.events[0].toast, true)
  assert.equal(anyActive(state, 'flame'), true)
})

test('sweep marks silent sensors stale once, and a returning sensor says so', () => {
  let state = reduce(initialSmartHomeState, snapshot(), readings([{ id: 'home-temp-01', v: 22, ageMs: 0 }], T0))
  assert.equal(smartHomeReducer(state, { type: ACTIONS.SWEEP, now: T0 + 5000 }), state, 'nothing changed: same object, no re-render')

  state = smartHomeReducer(state, { type: ACTIONS.SWEEP, now: T0 + 11_000 })
  assert.equal(state.liveness['home-temp-01'], 'stale')
  assert.equal(state.events[0].text, 'Temperature stopped reporting')
  assert.equal(smartHomeReducer(state, { type: ACTIONS.SWEEP, now: T0 + 12_000 }), state, 'reported only once')

  state = smartHomeReducer(state, readings([{ id: 'home-temp-01', v: 23, ageMs: 0 }], T0 + 13_000))
  assert.equal(state.liveness['home-temp-01'], 'live')
  assert.equal(state.events[0].text, 'Temperature is reporting again')
})

test('discovery, approval and removal keep devices, readings and liveness consistent', () => {
  let state = reduce(initialSmartHomeState, snapshot())
  const rogue = { id: 'garage-temp-01', type: 'temperature', name: 'Garage', status: 'pending', source: 'discovered', placement: null }
  state = smartHomeReducer(state, { type: ACTIONS.DEVICE, now: T0, payload: { change: 'discovered', device: rogue } })
  assert.equal(pendingDevices(state).length, 1)
  assert.equal(activeDevices(state).length, 7, 'a pending device is not part of the home yet')
  assert.match(state.events[0].text, /waiting for approval/)
  assert.equal(statusOf(state, rogue), 'pending')

  state = smartHomeReducer(state, { type: ACTIONS.DEVICE, now: T0, payload: { change: 'approved', device: { ...rogue, status: 'active' } } })
  state = smartHomeReducer(state, readings([{ id: 'garage-temp-01', v: 12, ageMs: 0 }], T0 + 1))
  assert.equal(liveValue(state, 'garage-temp-01'), 12)

  state = smartHomeReducer(state, { type: ACTIONS.REMOVED, now: T0, payload: { id: 'garage-temp-01' } })
  assert.equal(state.devices['garage-temp-01'], undefined)
  assert.equal(state.readings['garage-temp-01'], undefined)
  assert.equal(state.liveness['garage-temp-01'], undefined)
  assert.equal(smartHomeReducer(state, { type: ACTIONS.REMOVED, now: T0, payload: { id: 'garage-temp-01' } }), state)
})

test('readings for a device the registry does not know are ignored', () => {
  const state = reduce(initialSmartHomeState, snapshot())
  const next = smartHomeReducer(state, readings([{ id: 'ghost-temp-01', v: 1, ageMs: 0 }], T0))
  assert.equal(next.readings['ghost-temp-01'], undefined)
})

test('the activity feed is bounded', () => {
  let state = reduce(initialSmartHomeState, snapshot())
  for (let i = 0; i < 150; i++) state = smartHomeReducer(state, readings([{ id: 'home-light-01', v: i % 2 === 0, ageMs: 0 }], T0 + i))
  assert.equal(state.events.length, 100)
})

test('selectors: mean light level over live sensors only, and readable formatting', () => {
  let state = reduce(initialSmartHomeState, snapshot())
  assert.equal(meanLux(state), null)
  state = smartHomeReducer(state, readings([{ id: 'home-lux-01', v: 400, ageMs: 0 }], T0))
  assert.equal(meanLux(state), 400)

  const d = (type, extra = {}) => ({ type, name: 'x', ...extra })
  assert.equal(formatReading(d('temperature'), 23.46), '23.5 °C')
  assert.equal(formatReading(d('humidity'), 51.6), '52 %')
  assert.equal(formatReading(d('lux'), 3350), '3.4k lux')
  assert.equal(formatReading(d('contact'), true), 'OPEN')
  assert.equal(formatReading(d('flame'), false), 'NORMAL')
  assert.equal(formatReading(d('generic', { unit: 'ppm' }), 612), '612 ppm')
  assert.equal(formatReading(d('generic', { unit: '' }), 3.14159), '3.14')
  assert.equal(formatReading(d('temperature'), null), '--')
})
