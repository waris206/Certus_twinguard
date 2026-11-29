import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useSmartHome } from '../state/SmartHomeProvider'

const ToastContext = createContext(null)
const LIFETIME_MS = { alarm: 9000, warn: 6000, ok: 4000, info: 4000 }
const MAX_VISIBLE = 4

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  const seq = useRef(0)

  const dismiss = useCallback((id) => setToasts((list) => list.filter((t) => t.id !== id)), [])
  const push = useCallback(
    (text, tone = 'info') => {
      const id = ++seq.current
      setToasts((list) => [...list.slice(-(MAX_VISIBLE - 1)), { id, text, tone }])
      setTimeout(() => dismiss(id), LIFETIME_MS[tone] ?? 4000)
    },
    [dismiss],
  )

  const value = useMemo(() => ({ push }), [push])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <EventToasts />
      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <button key={toast.id} type="button" className={`toast toast-${toast.tone}`} onClick={() => dismiss(toast.id)}>
            {toast.text}
          </button>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

/** Raises a toast for the activity events flagged as worth interrupting for (fire, new device). */
function EventToasts() {
  const { events } = useSmartHome()
  const { push } = useToasts()
  const lastSeen = useRef(events[0]?.id ?? 0)

  useEffect(() => {
    const fresh = events.filter((e) => e.id > lastSeen.current)
    if (!fresh.length) return
    lastSeen.current = events[0].id
    fresh.reverse().forEach((event) => event.toast && push(event.text, event.tone))
  }, [events, push])

  return null
}

export function useToasts() {
  const value = useContext(ToastContext)
  if (!value) throw new Error('useToasts must be used inside <ToastProvider>')
  return value
}
