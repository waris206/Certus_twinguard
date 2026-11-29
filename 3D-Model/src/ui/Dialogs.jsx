import { useEffect, useRef, useState } from 'react'
import { DEVICE_TYPES, ID_PATTERN, suggestId } from '../../shared/deviceTypes.js'
import { useAccess, useSmartHome, useTwinApi } from '../state/SmartHomeProvider'
import { useInteraction } from '../state/InteractionProvider'
import { Icon } from './icons'
import { curlExample } from './snippets'
import { useToasts } from './Toasts'

/** Modal shell: backdrop, Esc to close, focus moved inside. */
function Modal({ title, onClose, children }) {
  const ref = useRef(null)
  useEffect(() => {
    const onKey = (event) => event.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        {children}
      </div>
    </div>
  )
}

function ConnectSnippet({ device, config }) {
  const sample = DEVICE_TYPES[device.type].kind === 'boolean' ? '"state":"on"' : '"value":24.5'
  return <pre className="snippet">{curlExample({ deviceId: device.id, type: device.type, sample, ingestProtected: config?.ingestProtected })}</pre>
}

function PlaceForm({ dialog }) {
  const state = useSmartHome()
  const api = useTwinApi()
  const ui = useInteraction()
  const { push } = useToasts()
  const def = DEVICE_TYPES[dialog.type]
  const taken = Object.keys(state.devices)
  const sameType = Object.values(state.devices).filter((d) => d.type === dialog.type).length

  const [name, setName] = useState(sameType ? `${def.label} ${sameType + 1}` : def.label)
  const [id, setId] = useState(() => suggestId(dialog.type, taken))
  const [unit, setUnit] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState(null)

  const idProblem = !ID_PATTERN.test(id) ? 'Use 3 to 48 characters: a-z, 0-9, - or _' : taken.includes(id) ? 'That ID is already in use' : ''

  const submit = async (event) => {
    event.preventDefault()
    if (idProblem || busy) return
    setBusy(true)
    setError('')
    const result = await api.addDevice({ type: dialog.type, id, name: name.trim() || def.label, unit: unit.trim(), placement: dialog.placement })
    setBusy(false)
    if (!result.ok) return setError(result.error)
    setAdded(result.data.device)
    push(`${result.data.device.name} added. Waiting for its first reading`, 'ok')
  }

  if (added) {
    return (
      <Modal title="Sensor added" onClose={ui.closeDialog}>
        <div className="modal-body">
          <p>
            <strong>{added.name}</strong> is mounted. It shows <em>awaiting data</em> until your hardware reports under the ID{' '}
            <code>{added.id}</code>:
          </p>
          <ConnectSnippet device={added} config={state.config} />
        </div>
        <footer>
          <button type="button" className="primary" onClick={ui.closeDialog} autoFocus>
            Done
          </button>
        </footer>
      </Modal>
    )
  }

  return (
    <Modal title={`Add ${def.label.toLowerCase()} sensor`} onClose={ui.closeDialog}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <label>
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoFocus />
          </label>
          <label>
            <span>Device ID</span>
            <input className="mono" value={id} onChange={(e) => setId(e.target.value.trim().toLowerCase())} maxLength={48} spellCheck={false} aria-invalid={Boolean(idProblem)} />
            <small className={idProblem ? 'bad' : ''}>{idProblem || 'Your hardware must report under exactly this ID.'}</small>
          </label>
          {dialog.type === 'generic' && (
            <label>
              <span>Unit (optional)</span>
              <input value={unit} onChange={(e) => setUnit(e.target.value)} maxLength={12} placeholder="ppm, dB, W ..." />
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer>
          <button type="button" onClick={ui.closeDialog}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={Boolean(idProblem) || busy}>
            {busy ? 'Adding…' : 'Add sensor'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

export function PlaceDialog() {
  const { dialog } = useInteraction()
  // keyed so each open starts from fresh defaults
  return dialog ? <PlaceForm key={`${dialog.type}-${dialog.placement.position.join(',')}`} dialog={dialog} /> : null
}

export function UnlockDialog() {
  const access = useAccess()
  const api = useTwinApi()
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  if (!access.unlockOpen) return null

  const close = () => {
    setValue('')
    setError('')
    access.closeUnlock()
  }

  const submit = async (event) => {
    event.preventDefault()
    setBusy(true)
    const result = await api.checkSession(value.trim())
    setBusy(false)
    if (result.ok) {
      setValue('')
      setError('')
      access.unlockWith(value.trim())
    } else setError(result.status === 401 ? 'That token is not correct' : result.error)
  }

  return (
    <Modal title="Unlock editing" onClose={close}>
      <form onSubmit={submit}>
        <div className="modal-body">
          <p>Adding, moving and removing sensors needs the admin token (the twin server&apos;s TWIN_ADMIN_TOKEN). It is kept for this tab only.</p>
          <label>
            <span>Admin token</span>
            <input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" autoFocus />
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!value.trim() || busy}>
            {busy ? 'Checking…' : 'Unlock'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
