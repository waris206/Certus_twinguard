import { useState } from 'react'
import { useAccess, useSmartHome } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { CONNECTION_STATUS } from '../state/smartHomeState'
import { activeDevices, anyActive, pendingDevices } from '../state/selectors'
import DevicesTab from './DevicesTab'
import ActivityTab from './ActivityTab'
import SystemTab from './SystemTab'
import { Icon } from './icons'

const STATUS_LABEL = {
  [CONNECTION_STATUS.ONLINE]: 'LIVE',
  [CONNECTION_STATUS.CONNECTING]: 'CONNECTING',
  [CONNECTION_STATUS.OFFLINE]: 'OFFLINE · RETRYING',
}

const startsCollapsed = () => typeof matchMedia === 'function' && matchMedia('(max-width: 860px)').matches

export default function ControlPanel() {
  const state = useSmartHome()
  const access = useAccess()
  const view = useInteraction()
  const [tab, setTab] = useState('devices')
  const [collapsed, setCollapsed] = useState(startsCollapsed)

  const { status } = state.connection
  const devices = activeDevices(state)
  const live = devices.filter((d) => state.liveness[d.id] === 'live').length
  const pending = pendingDevices(state).length
  const fire = anyActive(state, 'flame')

  return (
    <aside className={`control-panel ${collapsed ? 'collapsed' : ''}`}>
      <header className="panel-header">
        <div className="panel-title">
          <h1>Smart Home Digital Twin</h1>
          <button type="button" className="icon-btn collapse-btn" onClick={() => setCollapsed((c) => !c)} aria-label={collapsed ? 'Expand dashboard' : 'Collapse dashboard'} aria-expanded={!collapsed}>
            <Icon name="chevron" />
          </button>
        </div>
        <div className="status-line">
          <span className={`connection connection-${status}`}>
            <span className="pulse" />
            {STATUS_LABEL[status]}
          </span>
          <span className="summary">
            {devices.length} sensor{devices.length === 1 ? '' : 's'} · {live} reporting
          </span>
          {access.locked && (
            <button type="button" className={`lock-chip ${access.hasToken ? 'unlocked' : ''}`} onClick={access.hasToken ? access.lock : access.openUnlock} title={access.hasToken ? 'Editing unlocked. Click to lock' : 'Editing is protected. Click to unlock'}>
              <Icon name={access.hasToken ? 'unlock' : 'lock'} size={13} />
              {access.hasToken ? 'EDIT' : 'LOCKED'}
            </button>
          )}
        </div>
      </header>

      {fire && (
        <div className="fire-banner" role="alert">
          FIRE DETECTED
        </div>
      )}

      {!collapsed && (
        <>
          <nav className="tabs" role="tablist">
            {[
              ['devices', `Sensors${pending ? ` · ${pending} new` : ''}`],
              ['activity', 'Activity'],
              ['system', 'System'],
            ].map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>

          <div className="panel-body">
            {tab === 'devices' && <DevicesTab />}
            {tab === 'activity' && <ActivityTab />}
            {tab === 'system' && <SystemTab />}
          </div>

          <footer className="view-bar">
            <div className="segmented" role="group" aria-label="Camera mode">
              <button type="button" className={view.mode === 'walk' ? 'active' : ''} onClick={() => view.setMode('walk')}>
                Walk
              </button>
              <button type="button" className={view.mode === 'orbit' ? 'active' : ''} onClick={() => view.setMode('orbit')}>
                Orbit
              </button>
            </div>
            <button type="button" className="reset" onClick={view.resetView}>
              Reset camera
            </button>
          </footer>
        </>
      )}
    </aside>
  )
}
