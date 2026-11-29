/**
 * Where to stand to look at a mounted device.
 * Wall tags face along (sin ry, cos ry); a ceiling lamp is viewed from the middle of the room.
 */
export function viewOf(placement) {
  const [x, y, z] = placement.position
  const ry = placement.rotation?.[1] ?? 0
  if (placement.surface === 'ceiling') return { eye: [x, 1.65, z + 2.2], target: [x, y, z], normal: [0, 0, 1] }
  const normal = [Math.sin(ry), 0, Math.cos(ry)]
  return { eye: [x + normal[0] * 2, 1.65, z + normal[2] * 2], target: [x, y, z], normal }
}
