import Wall from './Wall'
import { CEILING_BEAMS, HOUSE, WALL_HEIGHT, WALLS } from '../../shared/homeLayout.js'

const WIDTH = HOUSE.maxX - HOUSE.minX
const DEPTH = HOUSE.maxZ - HOUSE.minZ

/**
 * Floor, walls and beams. The ceiling infill is only filled in from inside, so the
 * overhead view stays a readable doll's house.
 */
export default function HouseStructure({ ceiling }) {
  return (
    <group userData={{ occluder: true }}>
      <mesh receiveShadow position={[0, -0.05, 0]}>
        <boxGeometry args={[WIDTH, 0.1, DEPTH]} />
        <meshStandardMaterial color="#39434f" roughness={0.85} />
      </mesh>

      {/* entrance step */}
      <mesh receiveShadow position={[-3, -0.04, HOUSE.maxZ + 0.7]}>
        <boxGeometry args={[2.4, 0.08, 1.4]} />
        <meshStandardMaterial color="#39424d" roughness={0.9} />
      </mesh>

      {WALLS.map((wall) => (
        <Wall key={wall.id} {...wall} />
      ))}

      {CEILING_BEAMS.map((beam, index) => (
        <mesh key={index} castShadow position={beam.position}>
          <boxGeometry args={beam.size} />
          <meshStandardMaterial color="#eceff3" roughness={0.85} />
        </mesh>
      ))}

      {ceiling && (
        <mesh receiveShadow position={[0, WALL_HEIGHT - 0.03, 0]} userData={{ ceiling: true }}>
          <boxGeometry args={[WIDTH, 0.06, DEPTH]} />
          <meshStandardMaterial color="#f4f6f9" roughness={0.95} />
        </mesh>
      )}
    </group>
  )
}
