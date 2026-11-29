/**
 * Where a device may be mounted. Pure geometry on the house layout, no THREE and no DOM, so
 * the browser (ghost preview while you aim) and the server (the authority on what is stored)
 * use identical rules. Vectors are plain [x, y, z] arrays.
 *
 * A placement is { surface, position, rotation }:
 *   surface   north | south | west | east (the interior face of a wall) or ceiling
 *   position  centre of the device, back flush with the surface
 *   rotation  Euler [0, y, 0]; always derived from the surface, never trusted from a client
 */
import { HOUSE, WALLS, WALL_HEIGHT, WALL_THICKNESS } from './homeLayout.js'
import { DEVICE_TYPES, LIGHT_MOUNT } from './deviceTypes.js'

const PLANE_INSET = 0.09 // wall tags sit 9 cm in from the wall centre line (1 cm off the face)
const END_MARGIN = 0.03
const V_MIN = 0.25
const V_MAX = WALL_HEIGHT - 0.12
const GAP = 0.04
const OPENING_MARGIN = 0.02
const CEILING_MARGIN = 0.6
const CEILING_SPACING = 0.9
const WALL_GRID = 0.05
const CEILING_GRID = 0.1

const NORMALS = { north: [0, 0, 1], south: [0, 0, -1], west: [1, 0, 0], east: [-1, 0, 0] }
const round3 = (n) => Math.round(n * 1000) / 1000
const snap = (n, grid) => Math.round(n / grid) * grid
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

function buildSurface(wall) {
  const along = wall.id === 'north' || wall.id === 'south' ? 'x' : 'z'
  const normal = NORMALS[wall.id]
  const plane = {
    north: HOUSE.minZ + PLANE_INSET,
    south: HOUSE.maxZ - PLANE_INSET,
    west: HOUSE.minX + PLANE_INSET,
    east: HOUSE.maxX - PLANE_INSET,
  }[wall.id]
  const half = WALL_THICKNESS / 2
  const uRange = along === 'x' ? [HOUSE.minX + half, HOUSE.maxX - half] : [HOUSE.minZ + half, HOUSE.maxZ - half]
  return {
    id: wall.id,
    along,
    normal,
    plane,
    uRange,
    rotationY: Math.atan2(normal[0], normal[2]),
    openings: wall.openings.map((o) => ({ u0: o.offset - o.width / 2, u1: o.offset + o.width / 2, v0: o.bottom, v1: o.top })),
  }
}

export const SURFACES = WALLS.filter((wall) => NORMALS[wall.id]).map(buildSurface)
const surfaceById = (id) => SURFACES.find((s) => s.id === id)

const pointOn = (s, u, v) => (s.along === 'x' ? [u, v, s.plane] : [s.plane, v, u])
const uvOf = (s, p) => (s.along === 'x' ? [p[0], p[1]] : [p[2], p[1]])

/** A canonical placement from wall coordinates (u along the wall, v height). */
export function surfacePlacement(surfaceId, u, v) {
  const s = surfaceById(surfaceId)
  return { surface: s.id, position: pointOn(s, round3(u), round3(v)).map(round3), rotation: [0, round3(s.rotationY), 0] }
}

export function ceilingPlacement(x, z) {
  return { surface: 'ceiling', position: [round3(x), LIGHT_MOUNT.y, round3(z)], rotation: [0, 0, 0] }
}

/**
 * Ray against the surfaces a device of this mount can sit on.
 * Walls only count when hit from the room side, so aiming at a near wall from outside
 * (orbit view) reaches the interior of the far wall instead of the back of the near one.
 */
export function raycastSurfaces(origin, dir, mount) {
  if (mount === 'ceiling') {
    if (Math.abs(dir[1]) < 1e-6) return null
    const t = (WALL_HEIGHT - origin[1]) / dir[1]
    if (t <= 0) return null
    return { surface: 'ceiling', u: origin[0] + dir[0] * t, v: origin[2] + dir[2] * t, t }
  }

  let best = null
  for (const s of SURFACES) {
    const axis = s.along === 'x' ? 2 : 0
    if (dir[axis] * s.normal[axis] >= -1e-6) continue
    const t = (s.plane - origin[axis]) / dir[axis]
    if (t <= 0) continue
    const point = [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t]
    const [u, v] = uvOf(s, point)
    if (u < s.uRange[0] || u > s.uRange[1] || v < 0 || v > WALL_HEIGHT) continue
    if (!best || t < best.t) best = { surface: s.id, u, v, t }
  }
  return best
}

/** Snaps a raycast hit to the grid and keeps the device footprint inside the wall. */
export function placementFromHit(type, hit) {
  const def = DEVICE_TYPES[type]
  if (!def || !hit) return null

  if (def.mount === 'ceiling') {
    return ceilingPlacement(
      clamp(snap(hit.u, CEILING_GRID), HOUSE.minX + CEILING_MARGIN, HOUSE.maxX - CEILING_MARGIN),
      clamp(snap(hit.v, CEILING_GRID), HOUSE.minZ + CEILING_MARGIN, HOUSE.maxZ - CEILING_MARGIN),
    )
  }
  const s = surfaceById(hit.surface)
  if (!s) return null
  const [w, h] = def.size
  return surfacePlacement(
    s.id,
    clamp(snap(hit.u, WALL_GRID), s.uRange[0] + w / 2 + END_MARGIN, s.uRange[1] - w / 2 - END_MARGIN),
    clamp(snap(hit.v, WALL_GRID), V_MIN + h / 2, V_MAX - h / 2),
  )
}

/** Rebuilds rotation and rounding from the surface, so stored placements are always canonical. */
export function normalizePlacement(placement) {
  if (!placement || typeof placement !== 'object' || !Array.isArray(placement.position)) return null
  const p = placement.position.map(Number)
  if (p.length !== 3 || !p.every(Number.isFinite)) return null
  if (placement.surface === 'ceiling') return ceilingPlacement(p[0], p[2])
  const s = surfaceById(placement.surface)
  if (!s) return null
  const [u, v] = uvOf(s, p)
  return surfacePlacement(s.id, u, v)
}

const overlaps = (a, b, pad) => a.u0 < b.u1 + pad && a.u1 > b.u0 - pad && a.v0 < b.v1 + pad && a.v1 > b.v0 - pad
const asList = (devices) => (Array.isArray(devices) ? devices : Object.values(devices ?? {}))

/**
 * Can a device of this type be fixed here? `devices` is everything already placed (array or
 * map); `ignoreId` leaves one out, for moving a device.
 */
export function validatePlacement(type, placement, devices, ignoreId) {
  const def = DEVICE_TYPES[type]
  const bad = (reason) => ({ ok: false, reason })
  if (!def) return bad('unknown device type')
  if (!placement) return bad('aim at a surface')
  const others = asList(devices).filter((d) => d.id !== ignoreId && d.placement)

  if (def.mount === 'ceiling') {
    if (placement.surface !== 'ceiling') return bad('this device mounts on the ceiling')
    const [x, , z] = placement.position
    if (x < HOUSE.minX + CEILING_MARGIN || x > HOUSE.maxX - CEILING_MARGIN || z < HOUSE.minZ + CEILING_MARGIN || z > HOUSE.maxZ - CEILING_MARGIN) {
      return bad('too close to a wall')
    }
    const crowded = others.find((d) => DEVICE_TYPES[d.type]?.mount === 'ceiling' && Math.hypot(d.placement.position[0] - x, d.placement.position[2] - z) < CEILING_SPACING)
    return crowded ? bad(`too close to ${crowded.name || crowded.id}`) : { ok: true }
  }

  const s = surfaceById(placement.surface)
  if (!s) return bad('this device mounts on a wall')
  const axis = s.along === 'x' ? 2 : 0
  if (Math.abs(placement.position[axis] - s.plane) > 0.02) return bad('not on the wall surface')

  const [u, v] = uvOf(s, placement.position)
  const [w, h] = def.size
  const rect = { u0: u - w / 2, u1: u + w / 2, v0: v - h / 2, v1: v + h / 2 }
  if (rect.u0 < s.uRange[0] + END_MARGIN - 1e-6 || rect.u1 > s.uRange[1] - END_MARGIN + 1e-6) return bad('too close to the corner')
  if (rect.v0 < V_MIN - 1e-6 || rect.v1 > V_MAX + 1e-6) return bad('too high or too low')
  if (s.openings.some((o) => overlaps(rect, o, OPENING_MARGIN))) return bad('blocked by a door or window')

  for (const d of others) {
    if (d.placement.surface !== s.id || DEVICE_TYPES[d.type]?.mount !== 'wall') continue
    const [ou, ov] = uvOf(s, d.placement.position)
    const [ow, oh] = DEVICE_TYPES[d.type].size
    if (overlaps(rect, { u0: ou - ow / 2, u1: ou + ow / 2, v0: ov - oh / 2, v1: ov + oh / 2 }, GAP)) return bad(`overlaps ${d.name || d.id}`)
  }
  return { ok: true }
}

/** First free spot for a device nobody has placed (e.g. one discovered from hardware). */
export function findFreeSlot(type, devices) {
  const def = DEVICE_TYPES[type]
  if (!def) return null

  if (def.mount === 'ceiling') {
    for (const z of [-0.6, 2.0, -3.0, 0.6, -2.0, 3.0]) {
      for (const x of [0, -3, 3, -5, 5, -1.5, 1.5]) {
        const candidate = ceilingPlacement(x, z)
        if (validatePlacement(type, candidate, devices).ok) return candidate
      }
    }
    return null
  }

  const [w, h] = def.size
  for (const id of ['west', 'north', 'east', 'south']) {
    const s = surfaceById(id)
    for (const v of [1.5, 2.2, 0.9, 1.9]) {
      for (let u = s.uRange[0] + w / 2 + END_MARGIN + 0.05; u < s.uRange[1] - w / 2 - END_MARGIN; u += 0.1) {
        const candidate = surfacePlacement(id, snap(u, WALL_GRID), clamp(v, V_MIN + h / 2, V_MAX - h / 2))
        if (validatePlacement(type, candidate, devices).ok) return candidate
      }
    }
  }
  return null
}
