import { useEffect, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { DEVICE_TYPES } from '../../shared/deviceTypes.js'
import { placementFromHit, raycastSurfaces, validatePlacement } from '../../shared/placement.js'
import { useSmartHome, useTwinApi } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { activeDevices } from '../state/selectors'
import { useToasts } from '../ui/Toasts'

const VALID = '#34d399'
const INVALID = '#ef4444'
const CLICK_SLOP_PX = 6
const OCCLUSION_SLACK = 0.04 // wall faces sit a hair behind the tag plane
const CENTER = new THREE.Vector2(0, 0)

/** The static solids that can hide a wall: the house shell and the furniture. */
function collectOccluders(scene) {
  const found = []
  scene.traverse((object) => object.userData.occluder && found.push(object))
  return found
}

/**
 * Aiming and clicking in the scene.
 *
 * The aim comes from the crosshair in first-person view (pointer locked) or from the mouse
 * in orbit view. With a build tool active the aim is turned into a ghost on the nearest valid
 * surface (green = can be mounted, red = blocked, with the reason in the HUD); a click commits
 * it. With no tool, a click selects the device under the aim.
 */
export default function PlacementController({ mode, locked }) {
  const { camera, gl, scene } = useThree()
  const state = useSmartHome()
  const api = useTwinApi()
  const { push } = useToasts()
  const ui = useInteraction()

  const raycaster = useRef(new THREE.Raycaster()).current
  const pointer = useRef({ x: 0, y: 0, inside: false })
  const down = useRef(null)
  const aim = useRef({ placement: null, valid: false, reason: '', hoverId: null })
  const lastHud = useRef('')
  const ghost = useRef()
  const wallGhost = useRef()
  const lampGhost = useRef()
  const devicesGroup = useRef(null)
  const occluders = useRef(null)

  // Latest values for the event handlers, which are registered once.
  const live = useRef({})
  live.current = { mode, locked, state, ui, api, push }

  useEffect(() => {
    const canvas = gl.domElement

    const onMove = (event) => {
      const rect = canvas.getBoundingClientRect()
      pointer.current = { x: ((event.clientX - rect.left) / rect.width) * 2 - 1, y: -((event.clientY - rect.top) / rect.height) * 2 + 1, inside: true }
    }
    const onLeave = () => {
      pointer.current.inside = false
    }
    const onDown = (event) => {
      down.current = event.button === 0 ? { x: event.clientX, y: event.clientY } : null
    }
    const onUp = (event) => {
      const start = down.current
      down.current = null
      const { mode: m, locked: isLocked } = live.current
      if (!start || event.button !== 0) return
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_SLOP_PX) return // an orbit drag
      if (m === 'walk' ? !isLocked : event.target !== canvas) return // the click that locks the pointer is not a pick
      handleClick()
    }
    const onContext = (event) => {
      // Right click leaves the current build tool, like putting the item away.
      if (live.current.ui.tool && (live.current.mode === 'orbit' ? event.target === canvas : live.current.locked)) {
        event.preventDefault()
        live.current.ui.cancelTool()
      }
    }

    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerleave', onLeave)
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('contextmenu', onContext)
    return () => {
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('contextmenu', onContext)
    }
    // handleClick reads everything through `live`, so it is safe to register once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gl])

  function handleClick() {
    const { ui: interaction, api: client, push: toast } = live.current
    const { tool } = interaction
    const target = aim.current

    if (!tool) return interaction.select(target.hoverId)

    if (!target.placement) return
    if (!target.valid) return toast(`Cannot place here: ${target.reason}`, 'warn')

    if (tool.kind === 'place') {
      document.exitPointerLock?.() // the form needs the mouse back
      interaction.openDialog({ type: tool.type, placement: target.placement })
    } else {
      client.updateDevice(tool.id, { placement: target.placement }).then((result) => {
        if (result.ok) {
          toast('Sensor moved', 'ok')
          interaction.cancelTool()
        } else toast(result.error, 'warn')
      })
    }
  }

  useFrame(() => {
    const { mode: m, locked: isLocked, ui: interaction, state: twin } = live.current
    const { tool } = interaction

    const canAim = m === 'walk' ? isLocked : pointer.current.inside
    if (ghost.current) ghost.current.visible = false
    if (!canAim) {
      aim.current = { placement: null, valid: false, reason: '', hoverId: null }
      publish(interaction, tool)
      return
    }

    raycaster.setFromCamera(m === 'walk' ? CENTER : new THREE.Vector2(pointer.current.x, pointer.current.y), camera)

    if (!tool) {
      devicesGroup.current ??= scene.getObjectByName('devices')
      const hit = devicesGroup.current
        ? raycaster.intersectObjects(devicesGroup.current.children, true).find((h) => h.object.userData.deviceId)
        : null
      aim.current = { placement: null, valid: false, reason: '', hoverId: hit?.object.userData.deviceId ?? null }
      publish(interaction, tool)
      return
    }

    const device = tool.kind === 'move' ? twin.devices[tool.id] : null
    const type = tool.kind === 'place' ? tool.type : device?.type
    const def = DEVICE_TYPES[type]
    if (!def) return

    const { origin, direction } = raycaster.ray
    let hit = raycastSurfaces(origin.toArray(), direction.toArray(), def.mount)

    // Only what you can see may be chosen: a wall face behind the rim of the near wall, or
    // behind the sofa, is refused instead of silently placing a sensor nobody can see.
    let hidden = false
    if (hit && def.mount === 'wall') {
      occluders.current ??= collectOccluders(scene)
      const blocker = raycaster.intersectObjects(occluders.current, true).find((h) => !h.object.userData.ceiling)
      if (blocker && blocker.distance < hit.t - OCCLUSION_SLACK) {
        hit = null
        hidden = true
      }
    }

    const placement = hit && placementFromHit(type, hit)
    const check = placement
      ? validatePlacement(type, placement, activeDevices(twin), tool.kind === 'move' ? tool.id : undefined)
      : { ok: false, reason: hidden ? 'hidden behind a wall or furniture' : 'aim at a wall' }
    aim.current = { placement, valid: check.ok, reason: check.reason ?? '', hoverId: null }

    if (placement && ghost.current) {
      const color = check.ok ? VALID : INVALID
      ghost.current.visible = true
      ghost.current.position.set(...placement.position)
      ghost.current.rotation.set(...placement.rotation)
      const isLamp = def.mount === 'ceiling'
      wallGhost.current.visible = !isLamp
      lampGhost.current.visible = isLamp
      if (!isLamp) wallGhost.current.scale.set(def.size[0] + 0.06, def.size[1] + 0.06, 0.06)
      wallGhost.current.material.color.set(color)
      lampGhost.current.material.color.set(color)
    }
    publish(interaction, tool)
  })

  /** Pushes hover / HUD hints into React state, only when they actually change. */
  function publish(interaction, tool) {
    const { hoverId, valid, reason, placement } = aim.current
    if (interaction.hoveredId !== hoverId) interaction.setHovered(hoverId)
    const key = tool ? `${placement && valid ? 'ok' : reason || 'none'}` : ''
    if (key !== lastHud.current) {
      lastHud.current = key
      interaction.setAim(tool ? { valid: Boolean(placement) && valid, reason: reason || 'aim at a wall' } : null)
    }
  }

  return (
    <group ref={ghost} visible={false}>
      <mesh ref={wallGhost} position={[0, 0, 0.03]} visible={false}>
        <boxGeometry args={[1, 1, 1]} />
        <meshBasicMaterial transparent opacity={0.8} depthWrite={false} toneMapped={false} />
      </mesh>
      <mesh ref={lampGhost} position={[0, -0.05, 0]} visible={false}>
        <sphereGeometry args={[0.28, 16, 12]} />
        <meshBasicMaterial transparent opacity={0.55} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  )
}
