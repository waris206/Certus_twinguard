import { useEffect, useState } from 'react'
import { useAccess, useSmartHome, useTwinApi } from '../state/SmartHomeProvider'
import { CONNECTION_STATUS } from '../state/smartHomeState'
import { Icon } from './icons'
import { curlExample } from './snippets'
import { useToasts } from './Toasts'

const TRUST_REFRESH_MS = 4000

function Row({ label, children, tone }) {
  return (
    <div className="kv">
      <dt>{label}</dt>
      <dd className={tone ? `tone-${tone}` : ''}>{children}</dd>
    </div>
  )
}

/** Polls the Continuous Trust Engine through the twin server while this tab is open. */
function useTrust(enabled) {
  const api = useTwinApi()
  const [trust, setTrust] = useState(null)

  useEffect(() => {
    if (!enabled) return undefined
    let stopped = false
    const load = async () => {
      const result = await api.fetchTrust()
      if (!stopped && result.ok) setTrust(result.data)
    }
    load()
    const timer = setInterval(load, TRUST_REFRESH_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [api, enabled])

  return trust
}

function TrustCard({ config }) {
  const trust = useTrust(Boolean(config?.cte.enabled))

  if (!config?.cte.enabled) {
    return (
      <section className="card">
        <h2>Continuous Trust Engine</h2>
        <p className="empty">Not linked. Set CTE_URL on the twin server to see the engine here.</p>
      </section>
    )
  }
  if (!trust) {
    return (
      <section className="card">
        <h2>Continuous Trust Engine</h2>
        <p className="empty">Checking…</p>
      </section>
    )
  }

  const fresh = trust.up && trust.state.ageS !== null && trust.state.maxAgeS !== null && trust.state.ageS <= trust.state.maxAgeS
  return (
    <section className="card">
      <h2>Continuous Trust Engine</h2>
      <dl className="kv-list">
        <Row label="Engine" tone={trust.up ? 'ok' : 'alarm'}>
          {trust.up ? 'Running' : `Unreachable (${trust.error})`}
        </Row>
        {trust.up && (
          <>
            <Row label="Mode" tone={trust.enforcing ? 'ok' : 'warn'}>
              {trust.enforcing ? 'Enforcing' : 'Observe only'}
            </Row>
            <Row label="Home">{trust.homeId ?? '—'}</Row>
            <Row label="Telemetry events">{trust.eventsIngested.toLocaleString()}</Row>
            <Row label="Physical state feed" tone={fresh ? 'ok' : 'warn'}>
              {trust.state.published === 0 ? 'no state received yet' : `${trust.state.ageS?.toFixed(1)} s old · ${trust.state.published.toLocaleString()} sent`}
            </Row>
            <Row label="Decisions sent">{trust.decisions.sent ?? '—'}</Row>
            <Row label="Failed / dropped">
              {trust.decisions.failed ?? '—'} / {trust.decisions.dropped ?? '—'}
            </Row>
          </>
        )}
        {trust.publisher?.enabled && (
          <Row label="This twin publishes state" tone={trust.publisher.lastOk ? 'ok' : 'warn'}>
            {trust.publisher.lastOk ? `yes · ${trust.publisher.sent} sent` : trust.publisher.lastError ?? 'starting'}
          </Row>
        )}
      </dl>
    </section>
  )
}

function ConnectCard({ config }) {
  const { push } = useToasts()
  const [copied, setCopied] = useState(false)
  const http = curlExample({ deviceId: 'kitchen-temp-01', type: 'temperature', sample: '"value":24.5', ingestProtected: config?.ingestProtected })
  const mqtt = config?.mqtt.enabled ? `\n\n# or over MQTT\nmosquitto_pub -t home/devices/kitchen-temp-01/state \\\n  -m '{"type":"temperature","value":24.5}'` : ''

  const copy = () =>
    navigator.clipboard?.writeText(http + mqtt).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => push('Copy failed: select the text instead', 'warn'),
    )

  return (
    <section className="card">
      <h2>Connect hardware</h2>
      <p className="card-hint">
        {config?.admission === 'approve'
          ? 'Send a reading from a new device ID and it appears under “Waiting for approval”.'
          : 'Send a reading from a new device ID and it joins the home automatically.'}
      </p>
      <pre className="snippet">{http + mqtt}</pre>
      <button type="button" className="snippet-copy" onClick={copy}>
        <Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? 'Copied' : 'Copy'}
      </button>
    </section>
  )
}

export default function SystemTab() {
  const state = useSmartHome()
  const access = useAccess()
  const { config, connection } = state

  return (
    <>
      <TrustCard config={config} />

      <section className="card">
        <h2>Security</h2>
        <dl className="kv-list">
          <Row label="Editing the home" tone={config?.adminProtected ? 'ok' : 'warn'}>
            {config?.adminProtected ? (access.hasToken ? 'Token protected · unlocked' : 'Token protected · locked') : 'OPEN: no admin token set'}
          </Row>
          <Row label="Sensor ingest" tone={config?.ingestProtected ? 'ok' : 'warn'}>
            {config?.ingestProtected ? 'Token required' : 'OPEN: no ingest token set'}
          </Row>
          <Row label="New devices" tone={config?.admission === 'approve' ? 'ok' : 'info'}>
            {config?.admission === 'approve' ? 'Wait for approval' : 'Join automatically'}
          </Row>
        </dl>
      </section>

      <section className="card">
        <h2>Data sources</h2>
        <dl className="kv-list">
          <Row label="Live feed" tone={connection.status === CONNECTION_STATUS.ONLINE ? 'ok' : 'warn'}>
            {connection.status}
          </Row>
          <Row label="HTTP ingest">/api/telemetry</Row>
          <Row label="MQTT broker" tone={config?.mqtt.connected ? 'ok' : config?.mqtt.enabled ? 'warn' : undefined}>
            {config?.mqtt.enabled ? (config.mqtt.connected ? 'Connected' : 'Disconnected') : 'Not configured'}
          </Row>
          <Row label="Marked silent after">{config ? `${config.staleMs / 1000} s` : '—'}</Row>
          <Row label="Device limit">{config?.maxDevices ?? '—'}</Row>
        </dl>
      </section>

      <ConnectCard config={config} />
    </>
  )
}
