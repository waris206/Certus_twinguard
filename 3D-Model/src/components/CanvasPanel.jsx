import { useEffect, useMemo } from 'react'
import * as THREE from 'three'

const PIXELS_PER_METRE = 512

/**
 * A flat readout drawn with the 2D canvas API and mapped onto a plane.
 * Self-contained (no font files, no DOM overlay), so it occludes correctly
 * behind walls and stays crisp when you walk up to it.
 */
export default function CanvasPanel({ width, height, draw, ...props }) {
  const texture = useMemo(() => {
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * PIXELS_PER_METRE)
    canvas.height = Math.round(height * PIXELS_PER_METRE)
    const canvasTexture = new THREE.CanvasTexture(canvas)
    canvasTexture.colorSpace = THREE.SRGBColorSpace
    canvasTexture.anisotropy = 4
    return canvasTexture
  }, [width, height])

  // Redraws whenever the owning component re-renders, i.e. on every state change.
  useEffect(() => {
    const canvas = texture.image
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    draw(ctx, canvas.width, canvas.height)
    texture.needsUpdate = true
  })

  useEffect(() => () => texture.dispose(), [texture])

  return (
    <mesh {...props}>
      <planeGeometry args={[width, height]} />
      <meshBasicMaterial map={texture} toneMapped={false} transparent />
    </mesh>
  )
}

export function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}
