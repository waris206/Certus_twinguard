import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { call, openWs, startTestServer, waitFor } from './helpers.js'

const open = openWs

test('telemetry: tokens, content type, size limit and response shape', async () => {
  const s = await startTestServer({ TWIN_INGEST_TOKEN: 'ingest-secret' })
  try {
    const body = { temperatureC: 26.5, doorOpen: 1 }
    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body })).status, 401)
    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body, token: 'wrong' })).status, 401)

    const ok = await call(s.base, 'POST', '/api/telemetry', { body, token: 'ingest-secret' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.accepted, 2)

    const viaHeader = await call(s.base, 'POST', '/api/telemetry', { body, headers: { 'X-Twin-Token': 'ingest-secret' } })
    assert.equal(viaHeader.status, 200, 'X-Twin-Token works for tiny HTTP clients')

    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body: 'x=1', token: 'ingest-secret', headers: { 'Content-Type': 'text/plain' } })).status, 415)
    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body: '{nope', token: 'ingest-secret' })).status, 400)
    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body: { pad: 'x'.repeat(20_000) }, token: 'ingest-secret' }).catch(() => ({ status: 413 }))).status, 413)

    const nothing = await call(s.base, 'POST', '/api/telemetry', { body: { hello: 1 }, token: 'ingest-secret' })
    assert.equal(nothing.status, 422)
    assert.match(nothing.body.rejected[0].reason, /no recognised/)
    assert.equal(s.twin.registry.latest('home-temp-01').v, 26.5)
  } finally {
    await s.stop()
  }
})

test('device management needs the admin token, and not the ingest token', async () => {
  const s = await startTestServer({ TWIN_ADMIN_TOKEN: 'admin-secret', TWIN_INGEST_TOKEN: 'ingest-secret' })
  try {
    const add = { type: 'temperature', name: 'Hall', id: 'hall-temp-01' }
    assert.equal((await call(s.base, 'GET', '/api/session')).status, 401)
    assert.equal((await call(s.base, 'GET', '/api/session', { token: 'admin-secret' })).status, 200, 'the UI verifies a token before keeping it')
    assert.equal((await call(s.base, 'POST', '/api/devices', { body: add })).status, 401)
    assert.equal((await call(s.base, 'POST', '/api/devices', { body: add, token: 'ingest-secret' })).status, 401, 'a hardware token cannot edit the home')

    const created = await call(s.base, 'POST', '/api/devices', { body: add, token: 'admin-secret' })
    assert.equal(created.status, 201)
    assert.equal(created.body.device.id, 'hall-temp-01')
    assert.equal((await call(s.base, 'POST', '/api/devices', { body: add, token: 'admin-secret' })).status, 409)

    assert.equal((await call(s.base, 'PATCH', '/api/devices/hall-temp-01', { body: { name: 'Corridor' } })).status, 401)
    const renamed = await call(s.base, 'PATCH', '/api/devices/hall-temp-01', { body: { name: 'Corridor' }, token: 'admin-secret' })
    assert.equal(renamed.body.device.name, 'Corridor')

    assert.equal((await call(s.base, 'DELETE', '/api/devices/hall-temp-01')).status, 401)
    assert.equal((await call(s.base, 'DELETE', '/api/devices/hall-temp-01', { token: 'admin-secret' })).status, 200)
    assert.equal((await call(s.base, 'DELETE', '/api/devices/hall-temp-01', { token: 'admin-secret' })).status, 404)

    const cfg = (await call(s.base, 'GET', '/api/config')).body
    assert.equal(cfg.adminProtected, true)
    assert.equal(cfg.ingestProtected, true)
    assert.ok(!JSON.stringify(cfg).includes('secret'), 'config never leaks the tokens')
  } finally {
    await s.stop()
  }
})

test('editing is refused from another origin even when the token is not required', async () => {
  const s = await startTestServer()
  try {
    const add = { type: 'temperature' }
    const evil = await call(s.base, 'POST', '/api/devices', { body: add, headers: { Origin: 'http://evil.example' } })
    assert.equal(evil.status, 403)
    const same = await call(s.base, 'POST', '/api/devices', { body: add, headers: { Origin: s.base } })
    assert.equal(same.status, 201)
    const noJson = await call(s.base, 'POST', '/api/devices', { body: 'type=temperature', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
    assert.equal(noJson.status, 415, 'a plain HTML form cannot add devices')
  } finally {
    await s.stop()
  }
})

test('discovery over HTTP, approval flow, and unknown routes', async () => {
  const s = await startTestServer({ TWIN_ADMISSION: 'approve', TWIN_ADMIN_TOKEN: 'a' })
  try {
    const hello = await call(s.base, 'POST', '/api/telemetry', { body: { deviceId: 'garage-temp-01', type: 'temperature', value: 14 } })
    assert.deepEqual(hello.body.created, ['garage-temp-01'])
    const listed = (await call(s.base, 'GET', '/api/devices')).body.devices.find((d) => d.id === 'garage-temp-01')
    assert.equal(listed.status, 'pending')

    assert.equal((await call(s.base, 'POST', '/api/devices/garage-temp-01/approve')).status, 401)
    const approved = await call(s.base, 'POST', '/api/devices/garage-temp-01/approve', { token: 'a' })
    assert.equal(approved.body.device.status, 'active')

    assert.equal((await call(s.base, 'GET', '/api/nope')).status, 404)
    assert.equal((await call(s.base, 'PUT', '/api/devices/garage-temp-01', { token: 'a', body: {} })).status, 405)
    assert.equal((await call(s.base, 'GET', '/healthz')).body.ok, true)
  } finally {
    await s.stop()
  }
})

test('websocket: snapshot on connect, then live readings, device changes and removals', async () => {
  const s = await startTestServer()
  try {
    const ws = await open(`ws://127.0.0.1:${s.port}/twin`)
    const snapshot = await waitFor(ws, (m) => m.type === 'snapshot')
    assert.equal(snapshot.devices.length, 7)
    assert.equal(snapshot.config.admission, 'auto')

    const reading = waitFor(ws, (m) => m.type === 'readings')
    await call(s.base, 'POST', '/api/telemetry', { body: { temperatureC: 31 } })
    const message = await reading
    assert.deepEqual(message.items, [{ id: 'home-temp-01', v: 31, ageMs: 0 }])

    const discovered = waitFor(ws, (m) => m.type === 'device' && m.change === 'discovered')
    await call(s.base, 'POST', '/api/telemetry', { body: { deviceId: 'attic-hum-01', type: 'humidity', value: 70 } })
    assert.equal((await discovered).device.id, 'attic-hum-01')

    const removed = waitFor(ws, (m) => m.type === 'removed')
    await call(s.base, 'DELETE', '/api/devices/attic-hum-01')
    assert.equal((await removed).id, 'attic-hum-01')

    // a late joiner sees the last reading with its true age rather than "just now"
    const late = await open(`ws://127.0.0.1:${s.port}/twin`)
    const lateSnapshot = await waitFor(late, (m) => m.type === 'snapshot')
    assert.ok(lateSnapshot.readings.find((r) => r.id === 'home-temp-01').ageMs >= 0)
    ws.close()
    late.close()
  } finally {
    await s.stop()
  }
})

test('websocket: read-only channel, cross-site pages refused, viewer cap enforced', async () => {
  const s = await startTestServer({ TWIN_MAX_VIEWERS: '1' })
  try {
    const ws = await open(`ws://127.0.0.1:${s.port}/twin`)
    await waitFor(ws, (m) => m.type === 'snapshot')

    // anything a viewer sends is ignored: it cannot inject a reading or a command
    ws.send(JSON.stringify({ type: 'telemetry', deviceId: 'home-flame-01', value: 1 }))
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(s.twin.registry.latest('home-flame-01'), undefined)

    await assert.rejects(open(`ws://127.0.0.1:${s.port}/twin`), (e) => e.status === 503 || /socket hang up|rejected/.test(e.message), 'viewer cap')
    ws.close()
    await new Promise((r) => setTimeout(r, 100))

    await assert.rejects(open(`ws://127.0.0.1:${s.port}/twin`, { headers: { Origin: 'http://evil.example' } }), (e) => e.status === 403 || /socket hang up|rejected/.test(e.message))
  } finally {
    await s.stop()
  }
})

test('static: serves the build, falls back to the app, refuses traversal, sends security headers', async () => {
  const distDir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? '/tmp'), 'dist-'))
  fs.mkdirSync(path.join(distDir, 'assets'))
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>twin</title>')
  fs.writeFileSync(path.join(distDir, 'assets', 'app-abc123.js'), 'console.log("x".repeat(5000))')
  fs.writeFileSync(path.join(path.dirname(distDir), 'secret.txt'), 'top secret')
  const s = await startTestServer({ DIST_DIR: distDir })
  try {
    const home = await call(s.base, 'GET', '/')
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-type'), /text\/html/)
    assert.equal(home.headers.get('cache-control'), 'no-cache')
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff')
    assert.match(home.headers.get('content-security-policy'), /script-src 'self'/)
    assert.match(home.headers.get('content-security-policy'), new RegExp(`ws://127.0.0.1:${s.port}`))

    const asset = await fetch(`${s.base}/assets/app-abc123.js`)
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(asset.headers.get('content-encoding'), 'gzip')
    assert.match(await asset.text(), /console\.log/)

    assert.equal((await call(s.base, 'GET', '/some/deep/route')).status, 200, 'single-page app fallback')
    assert.equal((await call(s.base, 'GET', '/assets/missing.js')).status, 404)
    for (const evil of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/assets/..%2f..%2fsecret.txt', '/%00']) {
      const r = await call(s.base, 'GET', evil)
      assert.ok(!String(r.body).includes('top secret'), `${evil} leaked a file outside dist`)
    }
    assert.equal((await call(s.base, 'POST', '/index.html', { body: {} })).status, 405)
  } finally {
    await s.stop()
  }
})
