import { useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'

const FLAMES = [
  // x, z, height, radius, color
  { x: 0, z: 0, h: 0.95, r: 0.2, color: '#ff4a0f', seed: 0.3 },
  { x: 0.2, z: 0.08, h: 0.7, r: 0.15, color: '#ff6a1a', seed: 1.7 },
  { x: -0.22, z: -0.06, h: 0.75, r: 0.16, color: '#ff5a14', seed: 2.9 },
  { x: 0.05, z: -0.2, h: 0.6, r: 0.13, color: '#ff7a22', seed: 4.1 },
  { x: -0.08, z: 0.2, h: 0.55, r: 0.13, color: '#ff8a2a', seed: 5.3 },
  { x: 0, z: 0, h: 0.62, r: 0.12, color: '#ffc233', seed: 6.2 }, // inner glow
  { x: 0.02, z: 0.02, h: 0.34, r: 0.07, color: '#fff2b0', seed: 7.4 }, // hot core
]
const EMBER_COUNT = 36
const SMOKE_COUNT = 9

const noise = (t, seed) =>
  0.5 +
  0.5 * (Math.sin(t * 9 + seed) * 0.5 + Math.sin(t * 15.7 + seed * 2.3) * 0.3 + Math.sin(t * 3.1 + seed * 5) * 0.2)

/**
 * A procedural fire: flickering cones, rising embers, drifting smoke and a flickering light.
 * `active` fades the whole effect in/out, so a flame flag from the sensor feels continuous.
 * `ceilingHeight` places a pulsing red alarm light under the ceiling above the fire.
 */
export default function Fire({ position, active, ceilingHeight = 2.7 }) {
  const root = useRef()
  const flameRefs = useRef([])
  const smokeRefs = useRef([])
  const emberRef = useRef()
  const lightRef = useRef()
  const alarmRef = useRef()
  const level = useRef(0)

  const embers = useMemo(() => {
    const positions = new Float32Array(EMBER_COUNT * 3)
    const phase = Array.from({ length: EMBER_COUNT }, () => ({
      t: Math.random(),
      speed: 0.35 + Math.random() * 0.6,
      angle: Math.random() * Math.PI * 2,
      radius: Math.random() * 0.3,
    }))
    return { positions, phase }
  }, [])

  useFrame(({ clock }, delta) => {
    const dt = Math.min(delta, 0.1)
    level.current = THREE.MathUtils.damp(level.current, active ? 1 : 0, active ? 2.5 : 1.5, dt)
    const k = level.current
    root.current.visible = k > 0.01
    if (!root.current.visible) return

    const t = clock.elapsedTime

    FLAMES.forEach((flame, i) => {
      const mesh = flameRefs.current[i]
      const n = noise(t, flame.seed)
      mesh.scale.set(
        k * (0.85 + 0.3 * noise(t * 1.3, flame.seed + 1)),
        k * (0.7 + 0.6 * n),
        k * (0.85 + 0.3 * noise(t * 1.1, flame.seed + 2)),
      )
      mesh.rotation.z = Math.sin(t * 5 + flame.seed) * 0.12
      mesh.rotation.x = Math.cos(t * 4.3 + flame.seed) * 0.12
      mesh.material.opacity = k * (0.55 + 0.35 * n)
    })

    const { positions, phase } = embers
    phase.forEach((e, i) => {
      e.t += dt * e.speed
      if (e.t > 1) {
        e.t = 0
        e.angle = Math.random() * Math.PI * 2
        e.radius = Math.random() * 0.3
      }
      positions[i * 3] = Math.cos(e.angle) * e.radius + Math.sin(t * 3 + i) * 0.08 * e.t
      positions[i * 3 + 1] = 0.15 + e.t * 1.8
      positions[i * 3 + 2] = Math.sin(e.angle) * e.radius + Math.cos(t * 2.7 + i) * 0.08 * e.t
    })
    emberRef.current.geometry.attributes.position.needsUpdate = true
    emberRef.current.material.opacity = k

    smokeRefs.current.forEach((puff, i) => {
      const p = (t * 0.18 + i / SMOKE_COUNT) % 1
      puff.position.set(
        Math.sin(t * 0.7 + i * 2) * 0.25 * p,
        0.5 + p * (ceilingHeight - 0.9),
        Math.cos(t * 0.6 + i * 3) * 0.25 * p,
      )
      puff.scale.setScalar(k * (0.25 + p * 0.9))
      puff.material.opacity = k * 0.4 * Math.sin(p * Math.PI)
    })

    lightRef.current.intensity = k * (14 + 10 * noise(t * 1.5, 9))
    alarmRef.current.intensity = k * (4 + 4 * Math.sin(t * 6))
  })

  return (
    <group ref={root} position={position} visible={false}>
      {/* scorched patch under the flames */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.005, 0]}>
        <circleGeometry args={[0.38, 24]} />
        <meshBasicMaterial color="#090706" transparent opacity={0.85} />
      </mesh>

      <group scale={1.5}>
      {FLAMES.map((flame, i) => (
        <mesh
          key={i}
          ref={(el) => (flameRefs.current[i] = el)}
          position={[flame.x, flame.h / 2, flame.z]}
        >
          <coneGeometry args={[flame.r, flame.h, 12, 1, true]} />
          <meshBasicMaterial
            color={flame.color}
            transparent
            opacity={0.8}
            depthWrite={false}
            blending={THREE.AdditiveBlending}
            side={THREE.DoubleSide}
            toneMapped={false}
          />
        </mesh>
      ))}
      </group>

      <points ref={emberRef}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[embers.positions, 3]} />
        </bufferGeometry>
        <pointsMaterial
          color="#ffb347"
          size={0.045}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          toneMapped={false}
        />
      </points>

      {Array.from({ length: SMOKE_COUNT }, (_, i) => (
        <mesh key={i} ref={(el) => (smokeRefs.current[i] = el)}>
          <sphereGeometry args={[0.5, 10, 8]} />
          <meshBasicMaterial color="#2b2a2a" transparent opacity={0} depthWrite={false} />
        </mesh>
      ))}

      <pointLight ref={lightRef} position={[0, 0.6, 0]} color="#ff7a1f" intensity={0} distance={9} decay={2} />
      <pointLight
        ref={alarmRef}
        position={[0, ceilingHeight - 0.2, 0]}
        color="#ff1f1f"
        intensity={0}
        distance={12}
        decay={2}
      />
    </group>
  )
}
