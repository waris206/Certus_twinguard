/**
 * The admin token lives in sessionStorage only: it dies with the tab and is never written to
 * localStorage. When storage is blocked (private windows, some embedded browsers) it falls
 * back to memory, which has the same lifetime.
 */
const KEY = 'twin.adminToken'
const listeners = new Set()
let memory = ''

export function getAdminToken() {
  try {
    return sessionStorage.getItem(KEY) ?? memory
  } catch {
    return memory
  }
}

export function setAdminToken(token) {
  memory = token
  try {
    if (token) sessionStorage.setItem(KEY, token)
    else sessionStorage.removeItem(KEY)
  } catch {
    /* memory fallback already holds it */
  }
  listeners.forEach((listener) => listener())
}

export function subscribeAdminToken(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
