import { useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { DOORWAY } from '../../shared/homeLayout.js'

const LEAF_THICKNESS = 0.06

/**
 * A real hinged leaf: the group sits on the hinge axis and the panel is offset by
 * half its width, so rotating the group swings the door instead of teleporting it.
 */
export default function SmartDoor({ hinge, baseRotation, openAngle, state, exterior }) {
  const pivot = useRef()

  useFrame((_, delta) => {
    const target = baseRotation + (state === 'open' ? openAngle : 0)
    pivot.current.rotation.y = THREE.MathUtils.damp(
      pivot.current.rotation.y,
      target,
      4.5,
      Math.min(delta, 0.1),
    )
  })

  const width = DOORWAY.width - 0.04
  const height = DOORWAY.height - 0.04

  return (
    <group ref={pivot} position={hinge} rotation={[0, baseRotation, 0]}>
      <mesh castShadow receiveShadow position={[width / 2 + 0.02, height / 2, 0]}>
        <boxGeometry args={[width, height, LEAF_THICKNESS]} />
        <meshStandardMaterial color={exterior ? '#5b6673' : '#c9ccd2'} roughness={0.6} metalness={0.1} />
      </mesh>

      {/* recessed panel detail */}
      <mesh position={[width / 2 + 0.02, height / 2, LEAF_THICKNESS / 2 + 0.005]}>
        <boxGeometry args={[width * 0.7, height * 0.78, 0.01]} />
        <meshStandardMaterial color={exterior ? '#6b7684' : '#dcdfe4'} roughness={0.7} />
      </mesh>

      <mesh position={[width - 0.09, height * 0.45, LEAF_THICKNESS / 2 + 0.045]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.022, 0.022, 0.12, 10]} />
        <meshStandardMaterial color="#c8ccd2" roughness={0.25} metalness={0.85} />
      </mesh>
    </group>
  )
}
