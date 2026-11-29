import { createContext, useCallback, useContext, useMemo, useState } from 'react'

const InteractionContext = createContext(null)

/**
 * Everything about what the user is doing in the scene, kept apart from the twin state (which
 * only mirrors hardware): the active build tool, which device is selected or hovered, the
 * placement dialog, camera mode and the "locate" request.
 *
 *   tool   null | { kind: 'place', type } | { kind: 'move', id }
 */
export function InteractionProvider({ children }) {
  const [mode, setMode] = useState('walk')
  const [resetSignal, setResetSignal] = useState(0)
  const [tool, setTool] = useState(null)
  const [buildOpen, setBuildOpen] = useState(false)
  const [selectedId, setSelectedId] = useState(null)
  const [hoveredId, setHoveredId] = useState(null)
  const [dialog, setDialog] = useState(null) // { type, placement } while the add-device form is open
  const [aim, setAim] = useState(null) // { valid, reason } for the HUD hint
  const [locate, setLocate] = useState({ id: null, n: 0 })

  const closeBuild = useCallback(() => {
    setTool(null)
    setBuildOpen(false)
    setAim(null)
  }, [])

  const value = useMemo(
    () => ({
      mode,
      setMode,
      resetSignal,
      resetView: () => setResetSignal((n) => n + 1),
      tool,
      buildOpen,
      openBuild: () => setBuildOpen(true),
      closeBuild,
      startPlace: (type) => {
        setBuildOpen(true)
        setTool({ kind: 'place', type })
        setSelectedId(null)
      },
      startMove: (id) => {
        setBuildOpen(false)
        setTool({ kind: 'move', id })
      },
      cancelTool: () => {
        setTool(null)
        setAim(null)
      },
      selectedId,
      select: setSelectedId,
      hoveredId,
      setHovered: setHoveredId,
      dialog,
      openDialog: setDialog,
      closeDialog: () => setDialog(null),
      aim,
      setAim,
      locate,
      locateDevice: (id) => setLocate((previous) => ({ id, n: previous.n + 1 })),
    }),
    [mode, resetSignal, tool, buildOpen, selectedId, hoveredId, dialog, aim, locate, closeBuild],
  )

  return <InteractionContext.Provider value={value}>{children}</InteractionContext.Provider>
}

export function useInteraction() {
  const value = useContext(InteractionContext)
  if (!value) throw new Error('useInteraction must be used inside <InteractionProvider>')
  return value
}
