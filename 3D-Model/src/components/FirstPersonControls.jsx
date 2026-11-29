import { useEffect, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { PointerLockControls } from '@react-three/drei'
import * as THREE from 'three'
import {
  EYE_HEIGHT,
  HOUSE,
  MOVE_SPEED,
  PLAYER_RADIUS,
  SPAWN,
} from '../../shared/homeLayout.js'
import { useSmartHome } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { viewOf } from './locate'

const KEY_MAP = {
  KeyW: 'forward',
  ArrowUp: 'forward',
  KeyS: 'back',
  ArrowDown: 'back',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
}

const forward = new THREE.Vector3()
const right = new THREE.Vector3()
const move = new THREE.Vector3()

/** Keeps the walker inside the house. */
function constrain(position) {
  position.x = THREE.MathUtils.clamp(
    position.x,
    HOUSE.minX + PLAYER_RADIUS,
    HOUSE.maxX - PLAYER_RADIUS,
  )
  position.z = THREE.MathUtils.clamp(
    position.z,
    HOUSE.minZ + PLAYER_RADIUS,
    HOUSE.maxZ - PLAYER_RADIUS,
  )


  position.y = EYE_HEIGHT
}

const isTyping = (target) => target instanceof HTMLElement && target.matches('input, textarea, select, [contenteditable]')

export default function FirstPersonControls({ resetSignal, onLockChange }) {
  const camera = useThree((three) => three.camera)
  const keys = useRef({})
  const { devices } = useSmartHome()
  const { locate } = useInteraction()

  useEffect(() => {
    const setKey = (event, value) => {
      const action = KEY_MAP[event.code]
      if (!action || isTyping(event.target)) return // never swallow keys typed into a form
      keys.current[action] = value
      event.preventDefault()
    }
    const down = (event) => setKey(event, true)
    const up = (event) => setKey(event, false)

    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      keys.current = {}
    }
  }, [])

  useEffect(() => {
    camera.position.set(...SPAWN.position)
    camera.rotation.set(SPAWN.pitch, SPAWN.yaw, 0, 'YXZ')
  }, [camera, resetSignal])

  // "Locate" in the device list: stand 2 m in front of the sensor, looking at it.
  useEffect(() => {
    const device = devices[locate.id]
    if (!device?.placement) return
    const { eye, target } = viewOf(device.placement)
    camera.position.set(eye[0], EYE_HEIGHT, eye[2])
    constrain(camera.position)
    const dx = target[0] - camera.position.x
    const dz = target[2] - camera.position.z
    camera.rotation.set(Math.atan2(target[1] - EYE_HEIGHT, Math.hypot(dx, dz)), Math.atan2(-dx, -dz), 0, 'YXZ')
    // only a new request should move the camera, not every later registry change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate.n])

  useFrame((_, delta) => {
    const { forward: f, back: b, left: l, right: r } = keys.current
    if (!f && !b && !l && !r) return

    const dt = Math.min(delta, 0.1)
    camera.getWorldDirection(forward)
    forward.y = 0
    forward.normalize()
    right.crossVectors(forward, camera.up).normalize()

    move.set(0, 0, 0)
    if (f) move.add(forward)
    if (b) move.sub(forward)
    if (r) move.add(right)
    if (l) move.sub(right)
    if (move.lengthSq() === 0) return

    camera.position.addScaledVector(move.normalize(), MOVE_SPEED * dt)
    constrain(camera.position)
  })

  return (
    // Without a selector drei locks on any document click, which would swallow
    // clicks meant for the dashboard.
    <PointerLockControls
      selector=".viewport canvas"
      onLock={() => onLockChange(true)}
      onUnlock={() => onLockChange(false)}
    />
  )
}
