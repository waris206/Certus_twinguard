import { memo } from 'react'
import { Edges } from '@react-three/drei'
import SmartLight from './SmartLight'
import { ReadingTag, StatusTag } from './SensorPanels'
import { DEVICE_TYPES, LIGHT_MOUNT } from '../../shared/deviceTypes.js'
import { useSmartHome } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { activeDevices, liveValue } from '../state/selectors'

const HIGHLIGHT = { hover: '#38bdf8', select: '#fbbf24' }
const TAG_DEPTH = 0.1

/**
 * Invisible, slightly oversized box (or sphere for a lamp) around a device. The placement
 * controller raycasts against these to find what you are pointing at, and it carries the
 * hover / selection outline.
 */
function HitProxy({ device, highlight }) {
  const def = DEVICE_TYPES[device.type]
  const ceiling = def.mount === 'ceiling'
  const [w, h] = def.size

  return (
    <group position={device.placement.position} rotation={device.placement.rotation}>
      <mesh userData={{ deviceId: device.id }} position={ceiling ? [0, -0.1, 0] : [0, 0, TAG_DEPTH / 2]}>
        {ceiling ? <sphereGeometry args={[0.4, 14, 10]} /> : <boxGeometry args={[w + 0.04, h + 0.04, TAG_DEPTH]} />}
        <meshBasicMaterial visible={false} />
        {highlight && <Edges color={HIGHLIGHT[highlight]} threshold={20} />}
      </mesh>
    </group>
  )
}

const DeviceView = memo(function DeviceView({ device, value, highlight }) {
  const { type, placement, id, name } = device
  const pose = { position: placement.position, rotation: placement.rotation, deviceId: id, name }

  let tag
  if (type === 'light') {
    tag = <SmartLight position={placement.position} mountHeight={LIGHT_MOUNT.mountHeight} color="#ffe9c4" intensity={45} distance={18} on={value === true} />
  } else if (DEVICE_TYPES[type].kind === 'number') {
    tag = <ReadingTag {...pose} type={type} unit={device.unit} value={value} />
  } else {
    tag = <StatusTag {...pose} type={type} active={value} />
  }

  return (
    <group>
      {tag}
      <HitProxy device={device} highlight={highlight} />
    </group>
  )
})

/** Every placed, approved device in the registry, drawn from its type and its latest reading. */
export default function Devices() {
  const state = useSmartHome()
  const { selectedId, hoveredId, tool } = useInteraction()
  const movingId = tool?.kind === 'move' ? tool.id : null

  return (
    <group name="devices">
      {activeDevices(state)
        .filter((device) => device.placement && device.id !== movingId)
        .map((device) => (
          <DeviceView
            key={device.id}
            device={device}
            value={liveValue(state, device.id)}
            highlight={device.id === selectedId ? 'select' : device.id === hoveredId ? 'hover' : null}
          />
        ))}
    </group>
  )
}
