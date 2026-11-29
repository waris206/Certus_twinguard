/**
 * Physical layout of the twin, in metres. Kept separate from device state so the
 * 3D components stay generic — they place whatever the layout tells them to.
 */

export const WALL_HEIGHT = 3
export const WALL_THICKNESS = 0.16

export const HOUSE = { minX: -6, maxX: 6, minZ: -4, maxZ: 4 }

export const DOORWAY = { width: 1.1, height: 2.15 }
export const HALF_DOOR = DOORWAY.width / 2

/** The front door sits in the south wall. */
export const FRONT_DOOR_X = -3

export const EYE_HEIGHT = 1.65
export const MOVE_SPEED = 3.1
export const PLAYER_RADIUS = 0.32

export const SPAWN = { position: [-3, EYE_HEIGHT, 2.6], yaw: 0, pitch: -0.05 }
export const ORBIT_VIEW = { position: [6.5, 7.5, 10], target: [0, 0.5, 0] }

const WINDOW = { bottom: 1.0, top: 2.2, glass: true }

/**
 * Walls run along their local X axis. rotationY = -PI/2 maps local +X to world +Z,
 * so an opening's `offset` is simply the world Z of that opening.
 */
export const WALLS = [
  {
    id: 'north',
    position: [0, 0, HOUSE.minZ],
    rotationY: 0,
    length: 12,
    openings: [
      { offset: -3.6, width: 1.7, ...WINDOW },
      { offset: 4.4, width: 1.7, ...WINDOW },
    ],
  },
  {
    id: 'south',
    position: [0, 0, HOUSE.maxZ],
    rotationY: 0,
    length: 12,
    openings: [
      { offset: FRONT_DOOR_X, width: DOORWAY.width, bottom: 0, top: DOORWAY.height },
      { offset: 3.2, width: 1.7, ...WINDOW },
    ],
  },
  {
    id: 'west',
    position: [HOUSE.minX, 0, 0],
    rotationY: -Math.PI / 2,
    length: 8,
    openings: [{ offset: 1.2, width: 1.6, ...WINDOW }],
  },
  {
    id: 'east',
    position: [HOUSE.maxX, 0, 0],
    rotationY: -Math.PI / 2,
    length: 8,
    openings: [{ offset: -1.5, width: 1.6, ...WINDOW }],
  },
]

export const CEILING_BEAMS = [
  // perimeter band
  { size: [12, 0.24, 0.9], position: [0, 2.88, -3.55] },
  { size: [12, 0.24, 0.9], position: [0, 2.88, 3.55] },
  { size: [0.9, 0.24, 6.2], position: [-5.55, 2.88, 0] },
  { size: [0.9, 0.24, 6.2], position: [5.55, 2.88, 0] },
  // exposed beams the luminaires hang from — the rest stays open from above
  { size: [0.3, 0.22, 6.2], position: [-3, 2.89, 0] },
  { size: [0.3, 0.22, 6.2], position: [0, 2.89, 0] },
  { size: [0.3, 0.22, 6.2], position: [3, 2.89, 0] },
]

/**
 * The one open room. Devices are NOT listed here any more: they live in the device registry
 * (see defaultDevices.js / the server) so sensors can be added and removed at runtime.
 * Only the fixed architecture and the two physical effects stay: the door leaf and the
 * scenery that reacts to flame / motion readings.
 */
export const HOME_LAYOUT = {
  name: 'Home',
  floor: { size: [11.6, 7.6], position: [0, 0.011, 0], color: '#4c5766' },

  // Swings inward (towards -Z) about the hinge at the left edge of the opening.
  door: {
    hinge: [FRONT_DOOR_X - HALF_DOOR, 0, HOUSE.maxZ],
    baseRotation: 0,
    openAngle: Math.PI * 0.47,
    exterior: true,
  },

  // Where the fire breaks out: on top of the coffee table (table top is y = 0.455).
  fire: { position: [-3.5, 0.455, -0.4] },
  presence: { position: [-2.2, 0, -2.2] },
}
