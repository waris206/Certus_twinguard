import { useMemo } from 'react'
import { WALL_HEIGHT, WALL_THICKNESS } from '../../shared/homeLayout.js'

/**
 * Builds the solid parts of a wall around its openings: the piers either side,
 * the lintel above and the sill below. Openings with `glass` get a pane.
 */
function buildSegments(length, openings) {
  const sorted = [...openings].sort((a, b) => a.offset - b.offset)
  const segments = []
  let cursor = -length / 2

  for (const opening of sorted) {
    const start = opening.offset - opening.width / 2
    if (start - cursor > 0.001) {
      segments.push({ center: (cursor + start) / 2, width: start - cursor, bottom: 0, top: WALL_HEIGHT })
    }
    cursor = opening.offset + opening.width / 2
  }
  if (length / 2 - cursor > 0.001) {
    segments.push({
      center: (cursor + length / 2) / 2,
      width: length / 2 - cursor,
      bottom: 0,
      top: WALL_HEIGHT,
    })
  }

  for (const opening of sorted) {
    if (opening.top < WALL_HEIGHT - 0.001) {
      segments.push({ center: opening.offset, width: opening.width, bottom: opening.top, top: WALL_HEIGHT })
    }
    if (opening.bottom > 0.001) {
      segments.push({ center: opening.offset, width: opening.width, bottom: 0, top: opening.bottom })
    }
  }

  return segments
}

export default function Wall({ position, rotationY = 0, length, openings = [], interior = false }) {
  const segments = useMemo(() => buildSegments(length, openings), [length, openings])
  const panes = openings.filter((opening) => opening.glass)

  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      {segments.map((segment, index) => (
        <mesh
          key={index}
          castShadow
          receiveShadow
          position={[segment.center, (segment.bottom + segment.top) / 2, 0]}
        >
          <boxGeometry args={[segment.width, segment.top - segment.bottom, WALL_THICKNESS]} />
          <meshStandardMaterial color={interior ? '#e2e6ec' : '#d7dce4'} roughness={0.92} />
        </mesh>
      ))}

      {panes.map((pane, index) => (
        <group key={`pane-${index}`} position={[pane.offset, (pane.bottom + pane.top) / 2, 0]}>
          <mesh>
            <boxGeometry args={[pane.width, pane.top - pane.bottom, 0.03]} />
            <meshStandardMaterial
              color="#bfe4f5"
              transparent
              opacity={0.28}
              roughness={0.05}
              metalness={0.1}
            />
          </mesh>
          <mesh>
            <boxGeometry args={[0.05, pane.top - pane.bottom, WALL_THICKNESS * 0.7]} />
            <meshStandardMaterial color="#8f98a5" roughness={0.5} metalness={0.3} />
          </mesh>
        </group>
      ))}
    </group>
  )
}
