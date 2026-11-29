// Mutual TLS on the controller's machine links, over real TLS, with the guards server.ts uses
// (src/utils/mtls.ts). Needs the server build and the home PKI:
//
//   npm run build:server
//   bash ../../infra/pki/make_home_ca.sh /tmp/pki
//   node tests/mtls.itest.cjs /tmp/pki
//
// Checks: the machine port refuses a client with no certificate or a foreign one at the handshake,
// answers 403 to a home certificate that is not the engine's, and admits the engine's; the web port
// strips a forged peer header and refuses trust decisions; the WebSocket port reads the connector
// certificate while still admitting a certificate-less resident app.
'use strict';
process.on('uncaughtException', (e) => { console.error('uncaught', e.code, e.stack); process.exit(1); });
const assert = require('assert');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { machinePortGuard, webPortGuard, peerName, roleOf, PEER_HEADER } =
  require(path.join(__dirname, '..', 'dist', 'src', 'utils', 'mtls.js'));

const pki = process.argv[2];
if (!pki) { console.error('usage: node tests/mtls.itest.cjs <pki dir>'); process.exit(2); }
const read = (f) => fs.readFileSync(path.join(pki, f));
const serverTls = { cert: read('controller.crt'), key: read('controller.key'), ca: read('ca.crt') };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, { role, method = 'POST', url = '/api/ai-decision', headers = {}, foreignPki }) {
  const certDir = foreignPki || pki;
  const opts = {
    host: '127.0.0.1', port, method, path: url, headers, ca: read('ca.crt'),
    ...(role ? { cert: fs.readFileSync(path.join(certDir, `${role}.crt`)), key: fs.readFileSync(path.join(certDir, `${role}.key`)) } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

(async () => {
  let seen = null;
  const machine = https.createServer({ ...serverTls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    if (!machinePortGuard(req, res)) return;
    seen = req.headers[PEER_HEADER];
    res.writeHead(200); res.end('ok');
  });
  const web = https.createServer(serverTls, (req, res) => {
    if (!webPortGuard(req, res, true, 3443)) return;
    res.writeHead(200); res.end(String(req.headers[PEER_HEADER] ?? 'none'));
  });
  let wsPeer = 'unset';
  const wsPort = https.createServer({ ...serverTls, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    wsPeer = peerName(req.socket);
    res.writeHead(200); res.end('ok');
  });
  const [mp, wp, sp] = [await listen(machine), await listen(web), await listen(wsPort)];

  // machine port
  await assert.rejects(request(mp, { role: null }), 'no client certificate: refused at the handshake');
  const foreign = process.argv[3];
  if (foreign) await assert.rejects(request(mp, { role: 'cte', foreignPki: foreign }), 'foreign CA: refused');
  assert.strictEqual((await request(mp, { role: 'connector' })).status, 403, 'a connector cannot post a decision');
  assert.strictEqual((await request(mp, { role: 'cte', method: 'GET', url: '/api/users' })).status, 403, 'decisions only');
  const ok = await request(mp, { role: 'cte', headers: { [PEER_HEADER]: 'forged' } });
  assert.strictEqual(ok.status, 200, 'the engine certificate is admitted');
  assert.strictEqual(seen, 'cte', 'the route sees the verified name, not the forged header');

  // web port
  assert.strictEqual((await request(wp, { role: null })).status, 403, 'no decisions on the web port');
  const page = await request(wp, { role: null, method: 'GET', url: '/', headers: { [PEER_HEADER]: 'cte' } });
  assert.strictEqual(page.body, 'none', 'a forged peer header is stripped');

  // WebSocket port
  await request(sp, { role: 'connector', method: 'GET', url: '/ws' });
  assert.strictEqual(roleOf(wsPeer), 'connector', 'the connector certificate is read');
  await request(sp, { role: null, method: 'GET', url: '/ws' });
  assert.strictEqual(wsPeer, null, 'a resident app without a certificate still connects, as no one');

  for (const s of [machine, web, wsPort]) s.close();
  console.log('mtls.itest: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
