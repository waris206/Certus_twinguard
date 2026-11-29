import crypto from 'node:crypto'

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest()

/** Bearer token (or X-Twin-Token, easier from tiny HTTP clients on microcontrollers). */
export function tokenFrom(req) {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^bearer /i.test(header)) return header.slice(7).trim()
  const custom = req.headers['x-twin-token']
  return typeof custom === 'string' ? custom.trim() : ''
}

/**
 * Constant-time comparison. Both sides are hashed first so a length mismatch cannot be
 * told apart from a content mismatch by timing. An empty `expected` means "no auth".
 */
export function tokenMatches(expected, provided) {
  if (!expected) return true
  return crypto.timingSafeEqual(digest(expected), digest(provided ?? ''))
}
