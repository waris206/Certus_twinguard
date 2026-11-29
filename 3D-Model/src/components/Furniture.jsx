/** Lightweight procedural furniture — boxes and cylinders only, no external assets. */

const FABRIC = '#5c7a92'
const WOOD = '#8a6a4f'
const LINEN = '#e8e4dc'

export function Rug({ position, size, color = '#2f3945' }) {
  return (
    <mesh receiveShadow position={position} rotation={[-Math.PI / 2, 0, 0]}>
      <planeGeometry args={size} />
      <meshStandardMaterial color={color} roughness={0.95} />
    </mesh>
  )
}

export function Sofa({ position, rotation = [0, 0, 0] }) {
  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow receiveShadow position={[0, 0.28, 0]}>
        <boxGeometry args={[2.1, 0.32, 0.9]} />
        <meshStandardMaterial color={FABRIC} roughness={0.9} />
      </mesh>
      <mesh castShadow position={[0, 0.62, -0.33]}>
        <boxGeometry args={[2.1, 0.62, 0.24]} />
        <meshStandardMaterial color={FABRIC} roughness={0.9} />
      </mesh>
      {[-0.98, 0.98].map((x) => (
        <mesh key={x} castShadow position={[x, 0.52, 0]}>
          <boxGeometry args={[0.16, 0.28, 0.9]} />
          <meshStandardMaterial color="#4d6a80" roughness={0.9} />
        </mesh>
      ))}
      {[-0.5, 0.5].map((x) => (
        <mesh key={`cushion-${x}`} castShadow position={[x, 0.5, 0.02]}>
          <boxGeometry args={[0.92, 0.14, 0.78]} />
          <meshStandardMaterial color="#6d8ba3" roughness={0.9} />
        </mesh>
      ))}
      {[-0.9, 0.9].map((x) =>
        [-0.35, 0.35].map((z) => (
          <mesh key={`leg-${x}-${z}`} position={[x, 0.06, z]}>
            <cylinderGeometry args={[0.04, 0.04, 0.12, 8]} />
            <meshStandardMaterial color={WOOD} roughness={0.6} />
          </mesh>
        )),
      )}
    </group>
  )
}

export function CoffeeTable({ position, rotation = [0, 0, 0] }) {
  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow receiveShadow position={[0, 0.42, 0]}>
        <boxGeometry args={[1.15, 0.07, 0.65]} />
        <meshStandardMaterial color={WOOD} roughness={0.55} />
      </mesh>
      {[-0.48, 0.48].map((x) =>
        [-0.24, 0.24].map((z) => (
          <mesh key={`${x}-${z}`} position={[x, 0.19, z]}>
            <cylinderGeometry args={[0.035, 0.035, 0.38, 8]} />
            <meshStandardMaterial color="#3f4750" roughness={0.4} metalness={0.6} />
          </mesh>
        )),
      )}
      <mesh castShadow position={[0.25, 0.51, 0]}>
        <cylinderGeometry args={[0.07, 0.05, 0.11, 12]} />
        <meshStandardMaterial color="#9fb3c8" roughness={0.3} />
      </mesh>
    </group>
  )
}

export function Bed({ position, rotation = [0, 0, 0] }) {
  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow receiveShadow position={[0, 0.18, 0]}>
        <boxGeometry args={[1.6, 0.3, 2.05]} />
        <meshStandardMaterial color={WOOD} roughness={0.65} />
      </mesh>
      <mesh castShadow receiveShadow position={[0, 0.44, 0.06]}>
        <boxGeometry args={[1.5, 0.24, 1.9]} />
        <meshStandardMaterial color={LINEN} roughness={0.95} />
      </mesh>
      <mesh castShadow position={[0, 0.44, 0.52]}>
        <boxGeometry args={[1.52, 0.26, 1.0]} />
        <meshStandardMaterial color="#7e93ad" roughness={0.92} />
      </mesh>
      {[-0.36, 0.36].map((x) => (
        <mesh key={x} castShadow position={[x, 0.6, -0.7]}>
          <boxGeometry args={[0.62, 0.14, 0.36]} />
          <meshStandardMaterial color="#fbfaf7" roughness={0.95} />
        </mesh>
      ))}
      <mesh castShadow position={[0, 0.6, -1.06]}>
        <boxGeometry args={[1.62, 0.85, 0.1]} />
        <meshStandardMaterial color="#6f5843" roughness={0.6} />
      </mesh>
    </group>
  )
}

export function Nightstand({ position }) {
  return (
    <group position={position}>
      <mesh castShadow receiveShadow position={[0, 0.25, 0]}>
        <boxGeometry args={[0.45, 0.5, 0.4]} />
        <meshStandardMaterial color={WOOD} roughness={0.6} />
      </mesh>
      <mesh position={[0, 0.32, 0.21]}>
        <boxGeometry args={[0.3, 0.03, 0.02]} />
        <meshStandardMaterial color="#c8ccd2" roughness={0.3} metalness={0.7} />
      </mesh>
    </group>
  )
}

export function Wardrobe({ position, rotation = [0, 0, 0] }) {
  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow receiveShadow position={[0, 1.05, 0]}>
        <boxGeometry args={[0.6, 2.1, 1.5]} />
        <meshStandardMaterial color="#b9bec6" roughness={0.7} />
      </mesh>
      <mesh position={[-0.31, 1.05, 0]}>
        <boxGeometry args={[0.02, 2.0, 0.03]} />
        <meshStandardMaterial color="#7d848e" roughness={0.4} metalness={0.5} />
      </mesh>
    </group>
  )
}

export function SideTable({ position }) {
  return (
    <group position={position}>
      <mesh castShadow receiveShadow position={[0, 0.5, 0]}>
        <cylinderGeometry args={[0.24, 0.24, 0.05, 16]} />
        <meshStandardMaterial color="#d7d2c8" roughness={0.6} />
      </mesh>
      <mesh position={[0, 0.24, 0]}>
        <cylinderGeometry args={[0.04, 0.04, 0.5, 10]} />
        <meshStandardMaterial color="#3f4750" roughness={0.4} metalness={0.6} />
      </mesh>
      <mesh position={[0, 0.02, 0]}>
        <cylinderGeometry args={[0.18, 0.18, 0.04, 16]} />
        <meshStandardMaterial color="#3f4750" roughness={0.4} metalness={0.6} />
      </mesh>
    </group>
  )
}
