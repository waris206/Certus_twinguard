import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { Aedes } from 'aedes'
import mqttClient from 'mqtt'
import { call, sleep, startTestServer } from './helpers.js'

/** Minimal stand-in for the Continuous Trust Engine: same routes, records what it is sent. */
async function fakeCte({ enforcing = false } = {}) {
  const received = []
  const server = http.createServer((req, res) => {
    const json = (body) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url === '/health') return json({ status: 'ok', home_id: 'lab-home', enforcing })
    if (req.method === 'GET' && req.url === '/stats') {
      return json({
        events_ingested: 42,
        state: { published: received.length, age_s: 0.8, max_age_s: 30, expired_reads: 0 },
        decisions: { sent: 3, failed: 0, dropped: 1, observe_only: 5 },
      })
    }
    if (req.method === 'POST' && req.url === '/state') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        received.push(JSON.parse(body))
        json({ accepted: true })
      })
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    received,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  }
}

test('cte: the dashboard can read engine status through the twin', async () => {
  const cte = await fakeCte({ enforcing: true })
  const s = await startTestServer({ CTE_URL: cte.url })
  try {
    const trust = (await call(s.base, 'GET', '/api/trust')).body
    assert.equal(trust.up, true)
    assert.equal(trust.enforcing, true)
    assert.equal(trust.homeId, 'lab-home')
    assert.equal(trust.eventsIngested, 42)
    assert.equal(trust.state.ageS, 0.8)
    assert.equal(trust.decisions.observeOnly, 5)
    assert.equal(trust.publisher.enabled, false, 'read-only unless CTE_PUBLISH_STATE is set')
  } finally {
    await s.stop()
    await cte.close()
  }
})

test('cte: an unreachable engine is reported, not thrown', async () => {
  const s = await startTestServer({ CTE_URL: 'http://127.0.0.1:9' })
  try {
    const trust = (await call(s.base, 'GET', '/api/trust')).body
    assert.equal(trust.enabled, true)
    assert.equal(trust.up, false)
    assert.ok(trust.error)
    assert.equal((await call(s.base, 'GET', '/api/config')).body.cte.enabled, true)
  } finally {
    await s.stop()
  }
  const off = await startTestServer()
  try {
    assert.deepEqual((await call(off.base, 'GET', '/api/trust')).body, { enabled: false })
  } finally {
    await off.stop()
  }
})

test('cte: the state publisher sends the engine contract and drops stale sensors', async () => {
  const cte = await fakeCte()
  const s = await startTestServer({ CTE_URL: cte.url, CTE_PUBLISH_STATE: '1', TWIN_STALE_MS: '5000' })
  try {
    await call(s.base, 'POST', '/api/telemetry', {
      body: { temperatureC: 22.5, humidityPercent: 48, doorOpen: 1, motionDetected: 'motion', lightOn: 0 },
    })
    await call(s.base, 'POST', '/api/telemetry', { body: { deviceId: 'attic-temp-01', type: 'temperature', value: 31 } })

    for (let i = 0; i < 30 && cte.received.length === 0; i++) await sleep(100)
    assert.ok(cte.received.length >= 1, 'the publisher fires once a second')
    const state = cte.received[0]
    assert.equal(typeof state.ts, 'number')
    assert.equal(state.sensors.temperature, 22.5)
    assert.equal(state.sensors['attic-temp-01'], 31, 'other devices are keyed by id, so they never take over a stream the engine already learned')
    assert.equal(state.sensors.humidity, 48)
    assert.equal(state.sensors.contact, 1, 'booleans travel as 0/1, like the backend publisher')
    assert.equal(state.sensors.light, 0)
    assert.equal(state.occupancy, true)
    assert.equal(state.alarm_armed, null, 'unknown stays unknown, never guessed as disarmed')

    assert.equal(s.twin.cte.buildSnapshot(Date.now() + 60_000), null, 'every reading is stale a minute later: send nothing rather than old data')
  } finally {
    await s.stop()
    await cte.close()
  }
})

async function startBroker() {
  const broker = await Aedes.createBroker()
  const server = net.createServer(broker.handle)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `mqtt://127.0.0.1:${server.address().port}`,
    publish: (topic, payload) => new Promise((resolve) => broker.publish({ topic, payload, qos: 0, retain: false, cmd: 'publish', dup: false }, resolve)),
    async close() {
      await new Promise((resolve) => broker.close(resolve))
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

test('mqtt: existing Arduino messages work unchanged, and new devices are discovered', async () => {
  const broker = await startBroker()
  const s = await startTestServer({ MQTT_URL: broker.url })
  try {
    for (let i = 0; i < 40 && !(await call(s.base, 'GET', '/api/config')).body.mqtt.connected; i++) await sleep(100)
    assert.equal((await call(s.base, 'GET', '/api/config')).body.mqtt.connected, true)

    // exactly what sensor_bridge.py publishes: one message per reading, no device id
    await broker.publish('home/sensor/data', JSON.stringify({ type: 'temperature', value: 27.5, timestamp: '2026-01-01T00:00:00' }))
    await broker.publish('home/sensor/data', JSON.stringify({ type: 'contact', value: 1.0, timestamp: 'x' }))
    await broker.publish('home/sensor/data', JSON.stringify({ type: 'temperatureF', value: 81.5, timestamp: 'x' }))

    // new style: a topic per device, JSON or a bare word
    await broker.publish('home/devices/garage-temp-01/state', JSON.stringify({ type: 'temperature', value: 12.5, name: 'Garage' }))
    await broker.publish('home/devices/home-light-01/state', 'on')
    // a payload that is not valid for the sensor changes nothing
    await broker.publish('home/devices/home-flame-01/state', 'banana')

    for (let i = 0; i < 40 && !s.twin.registry.has('garage-temp-01'); i++) await sleep(100)
    await sleep(150)

    const r = s.twin.registry
    assert.equal(r.latest('home-temp-01').v, 27.5)
    assert.equal(r.latest('home-door-01').v, true)
    assert.equal(r.get('garage-temp-01').name, 'Garage')
    assert.equal(r.latest('garage-temp-01').v, 12.5)
    assert.equal(r.latest('home-light-01').v, true)
    assert.equal(r.latest('home-flame-01'), undefined)
  } finally {
    await s.stop()
    await broker.close()
  }
})

test('mqtt: broker credentials are not exposed and a dead broker does not stop the server', async () => {
  const s = await startTestServer({ MQTT_URL: 'mqtt://user:hunter2@127.0.0.1:9' })
  try {
    const config = (await call(s.base, 'GET', '/api/config')).body
    assert.equal(config.mqtt.enabled, true)
    assert.equal(config.mqtt.connected, false)
    assert.ok(!JSON.stringify(config).includes('hunter2'))
    assert.equal((await call(s.base, 'POST', '/api/telemetry', { body: { temperatureC: 20 } })).status, 200, 'HTTP ingest keeps working')
  } finally {
    await s.stop()
  }
})

test('the mqtt client library is the one the server uses', () => {
  assert.equal(typeof mqttClient.connect, 'function')
})
