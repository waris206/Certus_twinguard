import { useEffect, useState } from 'react'
import Scene from './components/Scene'
import ControlPanel from './ui/ControlPanel'
import BuildHud from './ui/BuildHud'
import { PlaceDialog, UnlockDialog } from './ui/Dialogs'
import { ToastProvider } from './ui/Toasts'
import { SmartHomeProvider, useAccess } from './state/SmartHomeProvider'
import { InteractionProvider, useInteraction } from './state/InteractionProvider'
import { TYPE_ORDER } from '../shared/deviceTypes.js'
import './App.css'

const isTyping = (target) => target instanceof HTMLElement && target.matches('input, textarea, select, [contenteditable]')

/** 1-8 pick a sensor type (like a hotbar), B opens build mode, Esc backs out one level. */
function useHotkeys() {
  const ui = useInteraction()
  const access = useAccess()

  useEffect(() => {
    const onKey = (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target) || ui.dialog || access.unlockOpen) return
      const digit = /^Digit([1-8])$/.exec(event.code)
      if (digit) {
        if (!access.canEdit) return access.openUnlock()
        ui.startPlace(TYPE_ORDER[Number(digit[1]) - 1])
      } else if (event.code === 'KeyB') {
        if (ui.buildOpen) ui.closeBuild()
        else if (access.canEdit) ui.openBuild()
        else access.openUnlock()
      } else if (event.code === 'Escape') {
        if (ui.tool) ui.cancelTool()
        else if (ui.buildOpen) ui.closeBuild()
        else ui.select(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ui, access])
}

function Workspace() {
  const ui = useInteraction()
  const [locked, setLocked] = useState(false)
  useHotkeys()

  const aiming = ui.mode === 'walk' && locked
  return (
    <div className="app">
      <div className="viewport">
        <Scene mode={ui.mode} resetSignal={ui.resetSignal} locked={locked} onLockChange={setLocked} />
        {ui.mode === 'walk' && !locked && (
          <div className="lock-hint">
            <span>Click to walk through the house</span>
            <small>WASD / arrows to move · mouse to look · Esc to release</small>
          </div>
        )}
        {aiming && <div className={`crosshair ${ui.tool ? (ui.aim?.valid ? 'ok' : 'bad') : ui.hoveredId ? 'hot' : ''}`} />}
      </div>
      <ControlPanel />
      <BuildHud locked={locked} />
      <PlaceDialog />
      <UnlockDialog />
    </div>
  )
}

export default function App() {
  return (
    <SmartHomeProvider>
      <InteractionProvider>
        <ToastProvider>
          <Workspace />
        </ToastProvider>
      </InteractionProvider>
    </SmartHomeProvider>
  )
}
