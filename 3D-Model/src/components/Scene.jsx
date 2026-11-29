import { useEffect, useRef } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { useSmartHome } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { meanLux } from '../state/selectors'
import { OrbitControls } from '@react-three/drei'
import SmartHome from './SmartHome'
import FirstPersonControls from './FirstPersonControls'
import PlacementController from './PlacementController'
import { viewOf } from './locate'
import { ORBIT_VIEW } from '../../shared/homeLayout.js'

function OrbitView({ resetSignal }) {
  const controls = useRef()
  const camera = useThree((three) => three.camera)
  const { devices } = useSmartHome()
  const { locate } = useInteraction()

  useEffect(() => {
    camera.position.set(...ORBIT_VIEW.position)
    controls.current?.target.set(...ORBIT_VIEW.target)
    controls.current?.update()
  }, [camera, resetSignal])

  // "Locate" in the device list: swing the orbit camera round to face the sensor.
  useEffect(() => {
    const device = devices[locate.id]
    if (!device?.placement) return
    const { target, normal } = viewOf(device.placement)
    camera.position.set(target[0] + normal[0] * 3.2, target[1] + 1.2, target[2] + normal[2] * 3.2 + (device.placement.surface === 'ceiling' ? 2 : 0))
    controls.current?.target.set(...target)
    controls.current?.update()
    // only a new request should move the camera, not every later registry change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate.n])

  return (
    <OrbitControls
      ref={controls}
      makeDefault
      enablePan
      minDistance={3}
      maxDistance={40}
      maxPolarAngle={Math.PI / 2.05}
    />
  )
}

const NIGHT = new THREE.Color('#0a0e14')
const DAY = new THREE.Color('#2a3a52')
const DEFAULT_LUX = 300

/** The light-level sensors are the "outside brightness": they drive sun, sky and background. */
function Lighting() {
  const state = useSmartHome()
  const lux = meanLux(state) ?? DEFAULT_LUX
  const level = useRef(0.6)
  const refs = { ambient: useRef(), hemi: useRef(), sun: useRef() }
  const scene = useThree((three) => three.scene)

  useFrame((_, delta) => {
    // Log scale: 10 lux ~ dusk, 1000 lux ~ bright room, 10k+ ~ daylight.
    const target = Math.min(1, Math.log10(lux + 1) / 4)
    level.current = THREE.MathUtils.damp(level.current, target, 3, Math.min(delta, 0.1))
    const k = level.current
    refs.ambient.current.intensity = 0.12 + 0.5 * k
    refs.hemi.current.intensity = 0.15 + 0.65 * k
    refs.sun.current.intensity = 0.2 + 1.5 * k
    scene.background.copy(NIGHT).lerp(DAY, k)
    scene.fog.color.copy(scene.background)
  })

  return (
    <>
      <ambientLight ref={refs.ambient} intensity={0.55} />
      <hemisphereLight ref={refs.hemi} args={['#cfe4ff', '#3b3f47', 0.7]} />
      <directionalLight
        ref={refs.sun}
        castShadow
        position={[9, 12, 7]}
        intensity={1.6}
        shadow-mapSize={[1024, 1024]}
        shadow-camera-left={-14}
        shadow-camera-right={14}
        shadow-camera-top={12}
        shadow-camera-bottom={-12}
        shadow-camera-near={1}
        shadow-camera-far={40}
        shadow-bias={-0.0006}
      />
      <directionalLight position={[-8, 6, -6]} intensity={0.35} />
    </>
  )
}

export default function Scene({ mode, resetSignal, locked, onLockChange }) {
  return (
    <Canvas
      shadows="percentage"
      dpr={[1, 1.75]}
      camera={{ fov: 62, near: 0.1, far: 120, position: [-3, 1.65, 2.6] }}
    >
      <color attach="background" args={['#151b24']} />
      <fog attach="fog" args={['#151b24', 26, 60]} />

      <Lighting />
      <SmartHome ceiling={mode === 'walk'} />
      <PlacementController mode={mode} locked={locked} />

      {/* ground plane so the house does not float */}
      <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.11, 0]}>
        <planeGeometry args={[80, 80]} />
        <meshStandardMaterial color="#1d232c" roughness={1} />
      </mesh>

      <gridHelper args={[80, 40, '#2b3542', '#232b35']} position={[0, -0.1, 0]} />

      {mode === 'walk' ? (
        <FirstPersonControls resetSignal={resetSignal} onLockChange={onLockChange} />
      ) : (
        <OrbitView resetSignal={resetSignal} />
      )}
    </Canvas>
  )
}
