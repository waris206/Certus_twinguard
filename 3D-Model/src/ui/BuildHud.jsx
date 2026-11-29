import { TYPE_ORDER, DEVICE_TYPES } from '../../shared/deviceTypes.js'
import { useAccess, useSmartHome } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { Icon } from './icons'

const SLOT_LABEL = {
  temperature: 'Temp',
  humidity: 'Humidity',
  lux: 'Light level',
  motion: 'Motion',
  flame: 'Flame',
  contact: 'Door / window',
  light: 'Lamp',
  generic: 'Custom',
}

/** What to tell the user right now: how to aim, why a spot is refused, or "click to place". */
function hintFor({ mode, locked, tool, aim }) {
  if (mode === 'walk' && !locked) return { tone: 'info', text: 'Click the scene to capture the mouse, then aim at a wall' }
  if (!tool) return { tone: 'info', text: 'Pick a sensor from the bar (keys 1 to 8)' }
  if (!aim) return { tone: 'info', text: tool.kind === 'move' ? 'Aim at the new spot' : 'Aim at a wall' }
  if (aim.valid) return { tone: 'ok', text: 'Click to place' }
  return { tone: 'bad', text: aim.reason ? `Cannot place here: ${aim.reason}` : 'Aim at a wall' }
}

/** The Minecraft-style item bar, plus the hint line above it. */
export default function BuildHud({ locked }) {
  const state = useSmartHome()
  const ui = useInteraction()
  const access = useAccess()
  const { tool, buildOpen, aim, mode } = ui

  if (!buildOpen && tool?.kind !== 'move') return null
  const hint = hintFor({ mode, locked, tool, aim })

  if (tool?.kind === 'move') {
    return (
      <div className="hud" role="status">
        <div className={`hud-hint ${hint.tone}`}>
          Moving <strong>{state.devices[tool.id]?.name ?? 'sensor'}</strong>: {hint.text}
        </div>
        <div className="hud-actions">
          <button type="button" onClick={ui.cancelTool}>
            <Icon name="x" size={15} /> Cancel (Esc)
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="hud" role="status">
      <div className={`hud-hint ${hint.tone}`}>{hint.text}</div>
      <div className="hotbar" role="toolbar" aria-label="Sensor types">
        {TYPE_ORDER.map((type, index) => (
          <button
            key={type}
            type="button"
            className={`slot ${tool?.kind === 'place' && tool.type === type ? 'active' : ''}`}
            onClick={() => (access.canEdit ? ui.startPlace(type) : access.openUnlock())}
            title={`${DEVICE_TYPES[type].label} (${index + 1})`}
          >
            <span className="slot-key">{index + 1}</span>
            <Icon name={type} size={22} />
            <span className="slot-label">{SLOT_LABEL[type]}</span>
          </button>
        ))}
        <button type="button" className="slot slot-done" onClick={ui.closeBuild} title="Leave build mode (Esc)">
          <Icon name="check" size={22} />
          <span className="slot-label">Done</span>
        </button>
      </div>
    </div>
  )
}
