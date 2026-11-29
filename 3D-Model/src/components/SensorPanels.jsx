import { memo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import CanvasPanel, { roundedRect } from './CanvasPanel'

const UNKNOWN = '#64748b'

/** Shrinks text with an ellipsis until it fits, so long names never spill off a tag. */
function fit(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text
  let cut = text
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1)
  return `${cut}…`
}

// ------------------------------------------------------------------ status tags

const STATUS_STYLES = {
  motion: { words: ['CLEAR', 'MOTION'], activeColor: '#38bdf8', idleColor: '#64748b' },
  flame: { words: ['NORMAL', 'FIRE!'], activeColor: '#ef4444', idleColor: '#34d399', alarm: true },
  contact: { words: ['CLOSED', 'OPEN'], activeColor: '#fbbf24', idleColor: '#34d399' },
}

/**
 * Wall tag for a two-state sensor: LED, name, state word, device id.
 * `active` is true / false, or null when the sensor is not reporting.
 */
export const StatusTag = memo(function StatusTag({ position, rotation, deviceId, name, type, active }) {
  const style = STATUS_STYLES[type]
  const ledRef = useRef()
  const known = active !== null && active !== undefined
  const color = !known ? UNKNOWN : active ? style.activeColor : style.idleColor
  const word = !known ? 'NO DATA' : style.words[active ? 1 : 0]

  useFrame(({ clock }) => {
    const target = known && active ? 1.8 + Math.sin(clock.elapsedTime * 7) * 1.2 : known ? 1.1 : 0.2
    const material = ledRef.current.material
    material.emissiveIntensity = THREE.MathUtils.lerp(material.emissiveIntensity, target, 0.25)
  })

  const draw = (ctx, w, h) => {
    ctx.fillStyle = known && active && style.alarm ? '#3a1316' : '#11161f'
    roundedRect(ctx, 0, 0, w, h, h * 0.16)
    ctx.fill()

    const pad = h * 0.16
    ctx.textBaseline = 'middle'
    ctx.fillStyle = '#78859a'
    ctx.font = `600 ${h * 0.16}px system-ui, sans-serif`
    ctx.fillText(fit(ctx, name.toUpperCase(), w - pad * 2), pad, h * 0.2)
    ctx.fillStyle = color
    ctx.font = `700 ${h * 0.34}px system-ui, sans-serif`
    ctx.fillText(word, pad, h * 0.53)
    ctx.fillStyle = '#5c6879'
    ctx.font = `500 ${h * 0.14}px system-ui, sans-serif`
    ctx.fillText(fit(ctx, deviceId, w - pad * 2), pad, h * 0.84)
  }

  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow position={[0, 0, 0.03]}>
        <boxGeometry args={[0.48, 0.22, 0.06]} />
        <meshStandardMaterial color="#232a35" roughness={0.55} />
      </mesh>
      <mesh ref={ledRef} position={[-0.195, 0.07, 0.072]}>
        <sphereGeometry args={[0.02, 12, 10]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={0.2} />
      </mesh>
      <CanvasPanel width={0.4} height={0.18} draw={draw} position={[0.02, 0, 0.062]} />
    </group>
  )
})

// ---------------------------------------------------------------- reading tags

const luxLabel = (lux) => (lux >= 1000 ? `${(lux / 1000).toFixed(1)}k` : `${Math.round(lux)}`)

const READING_STYLES = {
  temperature: {
    color: (v) => (v <= 19 ? '#60a5fa' : v >= 27 ? '#fb923c' : '#7dd3a8'),
    text: (v) => v.toFixed(1),
    ratio: (v) => (v - 10) / 25,
    unit: () => '°C',
  },
  humidity: { color: () => '#38bdf8', text: (v) => `${Math.round(v)}`, ratio: (v) => v / 100, unit: () => '%' },
  lux: { color: () => '#fbbf24', text: luxLabel, ratio: (v) => Math.log10(v + 1) / 4.5, unit: () => 'lux' },
  generic: {
    color: () => '#2dd4bf',
    text: (v) => (Number.isInteger(v) ? String(v) : v.toFixed(Math.abs(v) < 100 ? 2 : 1)),
    ratio: null,
    unit: (device) => device.unit ?? '',
  },
}

/** Wall tag for a numeric sensor: name, big value, range bar, device id. `value` null = no data. */
export const ReadingTag = memo(function ReadingTag({ position, rotation, deviceId, name, type, unit, value }) {
  const style = READING_STYLES[type]
  const known = value !== null && value !== undefined

  const draw = (ctx, w, h) => {
    const color = known ? style.color(value) : UNKNOWN
    ctx.fillStyle = '#0d1219'
    roundedRect(ctx, 0, 0, w, h, h * 0.12)
    ctx.fill()

    const pad = h * 0.12
    ctx.textBaseline = 'middle'

    ctx.fillStyle = '#7c8a9d'
    ctx.font = `600 ${h * 0.12}px system-ui, sans-serif`
    ctx.fillText(fit(ctx, name.toUpperCase(), w - pad * 2), pad, h * 0.16)

    const text = known ? style.text(value) : '--'
    ctx.fillStyle = color
    ctx.font = `700 ${h * 0.42}px system-ui, sans-serif`
    const textWidth = Math.min(ctx.measureText(text).width, w - pad * 2)
    ctx.fillText(fit(ctx, text, w - pad * 2 - h * 0.3), pad, h * 0.47)

    const unitText = style.unit({ unit })
    if (unitText && known) {
      ctx.font = `600 ${h * 0.2}px system-ui, sans-serif`
      ctx.fillText(unitText, Math.min(pad + textWidth + h * 0.04, w - pad - ctx.measureText(unitText).width), h * 0.34)
    }

    if (style.ratio) {
      const barY = h * 0.76
      const barH = h * 0.07
      const barW = w - pad * 2
      ctx.fillStyle = '#1e2733'
      roundedRect(ctx, pad, barY, barW, barH, barH / 2)
      ctx.fill()
      if (known) {
        const ratio = Math.min(1, Math.max(0, style.ratio(value)))
        ctx.fillStyle = color
        roundedRect(ctx, pad, barY, Math.max(barH, barW * ratio), barH, barH / 2)
        ctx.fill()
      }
    }

    ctx.fillStyle = '#5c6879'
    ctx.font = `500 ${h * 0.1}px system-ui, sans-serif`
    ctx.fillText(fit(ctx, deviceId, w - pad * 2), pad, h * 0.93)
  }

  return (
    <group position={position} rotation={rotation}>
      <mesh castShadow position={[0, 0, 0.025]}>
        <boxGeometry args={[0.4, 0.3, 0.05]} />
        <meshStandardMaterial color="#1c232e" roughness={0.5} />
      </mesh>
      <CanvasPanel width={0.36} height={0.26} draw={draw} position={[0, 0, 0.052]} />
    </group>
  )
})

// -------------------------------------------------------------------- presence

/** A translucent figure that fades in and wanders while a PIR reports movement. */
export function Presence({ position, active }) {
  const root = useRef()
  const level = useRef(0)

  useFrame(({ clock }, delta) => {
    level.current = THREE.MathUtils.damp(level.current, active ? 1 : 0, 4, Math.min(delta, 0.1))
    const k = level.current
    root.current.visible = k > 0.01
    root.current.children.forEach((mesh) => (mesh.material.opacity = k * 0.45))
    root.current.position.x = Math.sin(clock.elapsedTime * 0.8) * 0.5
    root.current.position.z = Math.cos(clock.elapsedTime * 0.6) * 0.4
  })

  return (
    <group position={position}>
      <group ref={root} visible={false}>
        <mesh position={[0, 0.85, 0]}>
          <capsuleGeometry args={[0.22, 0.85, 6, 12]} />
          <meshBasicMaterial color="#38bdf8" transparent opacity={0} depthWrite={false} toneMapped={false} />
        </mesh>
        <mesh position={[0, 1.55, 0]}>
          <sphereGeometry args={[0.15, 14, 12]} />
          <meshBasicMaterial color="#38bdf8" transparent opacity={0} depthWrite={false} toneMapped={false} />
        </mesh>
      </group>
    </group>
  )
}
