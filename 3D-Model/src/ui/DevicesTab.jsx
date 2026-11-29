import { useEffect, useState } from 'react'
import { DEVICE_TYPES } from '../../shared/deviceTypes.js'
import { useAccess, useSmartHome, useTwinApi } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { activeDevices, formatReading, liveValue, pendingDevices, statusOf } from '../state/selectors'
import { Icon } from './icons'
import { useToasts } from './Toasts'

const STATUS_TEXT = { live: 'Reporting', waiting: 'Waiting for first reading', stale: 'No signal', pending: 'Awaiting approval' }

/** Re-renders every second while mounted, for "5 s ago" style readouts. */
function useNow() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return now
}

const ago = (ms) => (ms < 1500 ? 'just now' : ms < 60_000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60_000)} min ago`)

/** The value pill is coloured by meaning: fire is red, an open door amber, and so on. */
function valueTone(device, value) {
  if (value === null) return 'none'
  if (device.type === 'flame') return value ? 'alarm' : 'ok'
  if (device.type === 'contact') return value ? 'warn' : 'ok'
  if (device.type === 'motion') return value ? 'info' : 'none'
  if (device.type === 'light') return value ? 'warn' : 'none'
  return 'plain'
}

function DeviceDetails({ device, status }) {
  const state = useSmartHome()
  const ui = useInteraction()
  const api = useTwinApi()
  const access = useAccess()
  const { push } = useToasts()
  const now = useNow()
  const [renaming, setRenaming] = useState(null)
  const [confirming, setConfirming] = useState(false)

  const requireEdit = (action) => () => (access.canEdit ? action() : access.openUnlock())
  const reading = state.readings[device.id]

  const rename = async (event) => {
    event.preventDefault()
    const result = await api.updateDevice(device.id, { name: renaming })
    if (result.ok) setRenaming(null)
    else push(result.error, 'warn')
  }

  const remove = async () => {
    const result = await api.removeDevice(device.id)
    if (result.ok) {
      ui.select(null)
      push(`${device.name} removed`, 'info')
    } else push(result.error, 'warn')
  }

  const copy = () => navigator.clipboard?.writeText(device.id).then(() => push('Device ID copied', 'ok'), () => {})

  return (
    <div className="device-details">
      <dl>
        <div>
          <dt>Status</dt>
          <dd>{STATUS_TEXT[status]}</dd>
        </div>
        <div>
          <dt>Last reading</dt>
          <dd>{reading ? ago(now - reading.at) : 'never'}</dd>
        </div>
        <div>
          <dt>Mounted</dt>
          <dd>{device.placement ? `${device.placement.surface} ${device.placement.surface === 'ceiling' ? '' : 'wall'}` : 'not placed'}</dd>
        </div>
        <div>
          <dt>Origin</dt>
          <dd>{{ builtin: 'built-in', user: 'added here', discovered: 'discovered from hardware' }[device.source] ?? device.source}</dd>
        </div>
      </dl>

      {renaming !== null ? (
        <form className="inline-form" onSubmit={rename}>
          <input value={renaming} onChange={(e) => setRenaming(e.target.value)} maxLength={40} autoFocus aria-label="Sensor name" />
          <button type="submit" className="icon-btn ok" aria-label="Save name">
            <Icon name="check" />
          </button>
          <button type="button" className="icon-btn" onClick={() => setRenaming(null)} aria-label="Cancel rename">
            <Icon name="x" />
          </button>
        </form>
      ) : (
        <div className="action-row">
          <button type="button" onClick={() => ui.locateDevice(device.id)} disabled={!device.placement}>
            <Icon name="locate" size={15} /> Locate
          </button>
          <button type="button" onClick={requireEdit(() => ui.startMove(device.id))}>
            <Icon name="move" size={15} /> {device.placement ? 'Move' : 'Place'}
          </button>
          <button type="button" onClick={requireEdit(() => setRenaming(device.name))}>
            <Icon name="pencil" size={15} /> Rename
          </button>
          <button type="button" onClick={copy}>
            <Icon name="copy" size={15} /> ID
          </button>
          {confirming ? (
            <button type="button" className="danger confirm" onClick={requireEdit(remove)} onBlur={() => setConfirming(false)} autoFocus>
              Really remove?
            </button>
          ) : (
            <button type="button" className="danger" onClick={requireEdit(() => setConfirming(true))}>
              <Icon name="trash" size={15} /> Remove
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function DeviceRow({ device }) {
  const state = useSmartHome()
  const ui = useInteraction()
  const status = statusOf(state, device)
  const value = liveValue(state, device.id)
  const selected = ui.selectedId === device.id

  return (
    <li className={`device-row ${selected ? 'selected' : ''}`} onMouseEnter={() => ui.setHovered(device.id)} onMouseLeave={() => ui.setHovered(null)}>
      <button type="button" className="device-main" onClick={() => ui.select(selected ? null : device.id)} aria-expanded={selected}>
        <span className={`device-icon type-${device.type}`}>
          <Icon name={device.type} size={17} />
        </span>
        <span className="device-text">
          <span className="device-name">{device.name}</span>
          <span className="device-id">{device.id}</span>
        </span>
        {!device.placement && <span className="tag-unplaced">NOT PLACED</span>}
        <span className={`value-pill tone-${valueTone(device, value)}`}>{formatReading(device, value)}</span>
        <span className={`live-dot live-${status}`} title={STATUS_TEXT[status]} />
      </button>
      {selected && <DeviceDetails device={device} status={status} />}
    </li>
  )
}

function PendingCard() {
  const state = useSmartHome()
  const api = useTwinApi()
  const access = useAccess()
  const { push } = useToasts()
  const pending = pendingDevices(state)
  if (!pending.length) return null

  const act = async (device, approve) => {
    if (!access.canEdit) return access.openUnlock()
    const result = await (approve ? api.approveDevice(device.id) : api.removeDevice(device.id))
    if (!result.ok) push(result.error, 'warn')
  }

  return (
    <section className="card pending-card">
      <h2>
        Waiting for approval <span className="count">{pending.length}</span>
      </h2>
      <p className="card-hint">These sensors announced themselves but are not part of the home until you accept them.</p>
      <ul className="device-list">
        {pending.map((device) => (
          <li key={device.id} className="device-row pending">
            <div className="device-main static">
              <span className={`device-icon type-${device.type}`}>
                <Icon name={device.type} size={17} />
              </span>
              <span className="device-text">
                <span className="device-name">{device.name}</span>
                <span className="device-id">
                  {device.id} · {DEVICE_TYPES[device.type].label}
                </span>
              </span>
              <span className="value-pill tone-plain">{formatReading(device, liveValue(state, device.id) ?? state.readings[device.id]?.v ?? null)}</span>
            </div>
            <div className="action-row">
              <button type="button" className="primary" onClick={() => act(device, true)}>
                <Icon name="check" size={15} /> Approve
              </button>
              <button type="button" className="danger" onClick={() => act(device, false)}>
                <Icon name="x" size={15} /> Reject
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function DevicesTab() {
  const state = useSmartHome()
  const ui = useInteraction()
  const access = useAccess()
  const devices = activeDevices(state)

  return (
    <>
      <div className="toolbar">
        <button type="button" className="primary" onClick={() => (access.canEdit ? ui.openBuild() : access.openUnlock())} disabled={ui.buildOpen}>
          <Icon name="plus" size={16} /> Add sensor
        </button>
        <span className="toolbar-hint">or plug hardware in: it appears here by itself</span>
      </div>

      <PendingCard />

      <section className="card">
        <h2>
          Sensors <span className="count">{devices.length}</span>
        </h2>
        {devices.length ? (
          <ul className="device-list">
            {devices.map((device) => (
              <DeviceRow key={device.id} device={device} />
            ))}
          </ul>
        ) : (
          <p className="empty">No sensors yet. Add one, or send a reading from your hardware.</p>
        )}
      </section>
    </>
  )
}
