import { useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'

const DIM_EMISSIVE = 0.04

/**
 * Ceiling luminaire. `on` comes straight from the twin state — this component
 * has no idea what produced it.
 */
export default function SmartLight({ position, mountHeight, color, intensity, distance = 11, on }) {
  const lightRef = useRef()
  const bulbRef = useRef()
  const haloRef = useRef()

  useFrame((_, delta) => {
    const target = on ? 1 : 0
    const dt = Math.min(delta, 0.1)

    const eased = THREE.MathUtils.damp(lightRef.current.intensity / intensity, target, 7, dt)
    lightRef.current.intensity = eased * intensity
    bulbRef.current.material.emissiveIntensity = DIM_EMISSIVE + eased * 2.6
    haloRef.current.material.opacity = eased * 0.18
    haloRef.current.visible = eased > 0.01
  })

  const [x, y, z] = position

  return (
    <group>
      {/* stem up to the ceiling beam */}
      <mesh position={[x, (y + 0.16 + mountHeight) / 2, z]}>
        <cylinderGeometry args={[0.018, 0.018, mountHeight - y - 0.16, 8]} />
        <meshStandardMaterial color="#8a9099" roughness={0.4} metalness={0.6} />
      </mesh>

      <group position={position}>
        <mesh castShadow>
          <cylinderGeometry args={[0.3, 0.17, 0.2, 20, 1, true]} />
          <meshStandardMaterial color="#f2f4f7" roughness={0.5} metalness={0.15} side={THREE.DoubleSide} />
        </mesh>

        <mesh ref={bulbRef} position={[0, -0.09, 0]}>
          <sphereGeometry args={[0.115, 20, 16]} />
          <meshStandardMaterial
            color="#fffaf0"
            emissive={color}
            emissiveIntensity={DIM_EMISSIVE}
            roughness={0.25}
          />
        </mesh>

        <mesh ref={haloRef} position={[0, -0.09, 0]}>
          <sphereGeometry args={[0.32, 16, 12]} />
          <meshBasicMaterial color={color} transparent opacity={0} depthWrite={false} />
        </mesh>

        <pointLight
          ref={lightRef}
          position={[0, -0.12, 0]}
          color={color}
          intensity={0}
          distance={distance}
          decay={2}
        />
      </group>
    </group>
  )
}
