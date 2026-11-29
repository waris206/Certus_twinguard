/**
 * The sensors a fresh install starts with: the sensor node described in the README.
 * They are ordinary registry entries (removable, movable) with well-known ids, so the legacy
 * payload formats in ingest.js have somewhere to land. `role: 'front-door'` binds the
 * contact sensor to the 3D door leaf.
 */
import { FRONT_DOOR_X, HALF_DOOR } from './homeLayout.js'
import { ceilingPlacement, surfacePlacement } from './placement.js'

export const DEFAULT_DEVICES = [
  { id: 'home-light-01', type: 'light', name: 'Ceiling light', placement: ceilingPlacement(0, -0.6) },
  { id: 'home-door-01', type: 'contact', name: 'Front door', role: 'front-door', placement: surfacePlacement('south', FRONT_DOOR_X + HALF_DOOR + 0.28, 2.0) },
  { id: 'home-temp-01', type: 'temperature', name: 'Temperature', placement: surfacePlacement('west', -1.4, 1.5) },
  { id: 'home-hum-01', type: 'humidity', name: 'Humidity', placement: surfacePlacement('west', -2.0, 1.5) },
  { id: 'home-lux-01', type: 'lux', name: 'Light level', placement: surfacePlacement('west', -2.6, 1.5) },
  { id: 'home-pir-01', type: 'motion', name: 'Motion', placement: surfacePlacement('west', -1.4, 2.2) },
  { id: 'home-flame-01', type: 'flame', name: 'Flame', placement: surfacePlacement('west', -2.05, 2.2) },
].map((d) => ({ ...d, source: 'builtin', status: 'active' }))
