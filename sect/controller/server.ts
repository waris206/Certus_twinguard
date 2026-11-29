import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

const { createServer: createHttpServer } = require('http');
const { createServer: createHttpsServer } = require('https');
const fs = require('fs');
const next = require('next');
const { Server: SocketIOServer } = require('socket.io');
const { init: initSocketServer } = require('./src/utils/socketServer');
const { initWebSocketServer } = require('./src/utils/webSocketServer');
const mongoose = require('mongoose');

// T1.2: HTTPS/WSS support — set HTTPS_CERT_PATH and HTTPS_KEY_PATH in .env.local.
// If both are present the server upgrades to TLS; if absent it falls back to HTTP/WS
// so existing non-TLS deployments keep working without changes.
const httpsCertPath = process.env.HTTPS_CERT_PATH;
const httpsKeyPath  = process.env.HTTPS_KEY_PATH;
const tlsEnabled = !!(httpsCertPath && httpsKeyPath);
let tlsOptions: { cert: Buffer; key: Buffer } | undefined;
if (tlsEnabled) {
  tlsOptions = {
    cert: fs.readFileSync(httpsCertPath as string),
    key:  fs.readFileSync(httpsKeyPath  as string),
  };
  console.log('[SERVER] TLS enabled — HTTPS + WSS mode');
} else {
  console.warn(
    '[SERVER] HTTPS_CERT_PATH / HTTPS_KEY_PATH not set — running in plain HTTP/WS mode. ' +
    'Set both env vars in .env.local to enable TLS (T1.2).'
  );
}

function createServer(handler?: (...args: any[]) => void, extraTls: object = {}, useTls: boolean = tlsEnabled) {
  return useTls
    ? createHttpsServer({ ...tlsOptions, ...extraTls }, handler)
    : createHttpServer(handler);
}

// CONSOLE_PLAIN_HTTP=1 keeps the web console on plain HTTP while the machine ports (3001, the
// mutual-TLS decision port) use TLS: the console's sign-in address is fixed to http://localhost:3000
// and it is bound to this machine. Secure mode (infra/secure/) sets it.
const consoleTls = tlsEnabled && process.env.CONSOLE_PLAIN_HTTP !== '1';

// Mutual TLS on the machine links (src/utils/mtls.ts). Needs the server's own TLS as well.
const { mtlsCa, mtlsEnabled, webPortGuard, machinePortGuard } = require('./src/utils/mtls');
const mtls = mtlsEnabled();
if (mtls && !tlsEnabled) {
  console.error('[SERVER] CONTROLLER_MTLS_CA is set but HTTPS_CERT_PATH / HTTPS_KEY_PATH are not: mutual TLS needs TLS.');
  process.exit(1);
}
const homeCa = mtls ? mtlsCa() : undefined;
const mtlsPort = parseInt(process.env.CONTROLLER_MTLS_PORT || '3443', 10);

const dev = process.env.NODE_ENV !== 'production';
const app = next({
  dev,
  customServer: true,
});
const handle = app.getRequestHandler();

const port = parseInt(process.env.PORT || '3000', 10);
const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error(
    '[SERVER] MONGO_URI is not set. Copy .env.example to .env.local and set MONGO_URI ' +
    '(must be a replica set — change streams are required).'
  );
  process.exit(1);
}

mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB Connected');

    app.prepare().then(() => {
      console.log('[SERVER] Next.js app prepared.');

      // Create separate HTTP servers to avoid Next.js DevServer interference
      // Main server for Next.js (port 3000)
      const nextServer = createServer((req: any, res: any) => {
        // Only the mTLS port may vouch for a peer; a client cannot set that header itself.
        if (!webPortGuard(req, res, mtls, mtlsPort)) return;
        // Handle CORS preflight (OPTIONS) at server level so Next.js never returns 405 for OPTIONS
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '86400',
          });
          res.end();
          return;
        }
        handle(req, res);
      }, {}, consoleTls);
      console.log('[SERVER] Next.js HTTP server created.');

      // Separate server for WebSocket (port 3001) - isolated from Next.js. With mutual TLS it asks
      // every peer for a certificate but admits one without (a resident's app signs in with its
      // token); registering as a connector then needs the connector certificate.
      const wsServer = createServer(undefined, mtls ? { ca: homeCa, requestCert: true, rejectUnauthorized: false } : {});
      console.log('[SERVER] WebSocket HTTP server created (separate from Next.js).');

      // Initialize WebSocket on separate server
      console.log('[SERVER] Initializing WebSocket server on port 3001...');
      initWebSocketServer(wsServer);
      console.log('[SERVER] WebSocket server initialized on ws://localhost:3001/ws');

      // Initialize Socket.IO on main Next.js server
      console.log('[SERVER] Initializing Socket.IO server...');
      const io = new SocketIOServer(nextServer, {
        cors: {
          origin: '*',
          methods: ['GET', 'POST'],
        },
      });
      console.log('[SERVER] Socket.IO server initialized.');

      console.log('[SERVER] Initializing socket server logic...');
      initSocketServer(io);
      console.log('[SERVER] Socket server logic initialized.');

      // Start both servers
      wsServer.listen(3001, '0.0.0.0', () => {
        const proto = tlsEnabled ? 'wss' : 'ws';
        console.log(`> WebSocket server ready on ${proto}://0.0.0.0:3001/ws`);
      });

      // The machine port: trust decisions from the engine, and nothing else. A client without a
      // home certificate does not get past the handshake (rejectUnauthorized), and the route
      // accepts only the "cte" certificate.
      if (mtls) {
        const machineServer = createServer((req: any, res: any) => {
          if (machinePortGuard(req, res)) handle(req, res);
        }, { ca: homeCa, requestCert: true, rejectUnauthorized: true });
        machineServer.listen(mtlsPort, '0.0.0.0', () => {
          console.log(`> Mutual-TLS decision port ready on https://0.0.0.0:${mtlsPort}/api/ai-decision`);
        });
      }

      nextServer.listen(port, '0.0.0.0', (err: any) => {
        if (err) {
          console.error('Server error:', err);
          throw err;
        }
        const proto = consoleTls ? 'https' : 'http';
        console.log(`> Next.js server ready on ${proto}://0.0.0.0:${port}`);
      });
    });
  })
  .catch((err: any) => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });