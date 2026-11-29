// Mutual TLS on the machine links (infra/pki/make_home_ca.sh issues the certificates).
//
// Off unless CONTROLLER_MTLS_CA names the home CA. Then:
//   - the WebSocket port (3001) asks every peer for a certificate; a connector must present one
//     whose common name is "connector" (or "connector:<id>") before it is registered, while
//     resident apps, which hold no certificate, still sign in with their token over TLS;
//   - trust decisions arrive only on a separate port (CONTROLLER_MTLS_PORT, default 3443) that
//     refuses any client without a home certificate, and only from the "cte" certificate. They no
//     longer use the shared bearer secret, and the web port refuses /api/ai-decision.
//
// The verified common name travels from server.ts to the route in PEER_HEADER. server.ts deletes
// that header from every request on every other port, so no client can set it itself.
import fs from 'fs';

export const PEER_HEADER = 'x-certus-peer';

export function mtlsCaPath(): string | undefined {
  return process.env.CONTROLLER_MTLS_CA || undefined;
}

export function mtlsEnabled(): boolean {
  return mtlsCaPath() !== undefined;
}

export function mtlsCa(): Buffer | undefined {
  const path = mtlsCaPath();
  return path ? fs.readFileSync(path) : undefined;
}

/** The verified client certificate's common name, or null when there is none or it did not verify. */
export function peerName(socket: any): string | null {
  if (!socket || socket.authorized !== true || typeof socket.getPeerCertificate !== 'function') return null;
  const cn = socket.getPeerCertificate()?.subject?.CN;
  return typeof cn === 'string' && cn ? cn : null;
}

/** "connector" and "connector:<id>" are both the connector role. */
export function roleOf(name: string | null | undefined): string | null {
  return name ? name.split(':', 1)[0] : null;
}

function refuse(req: any, res: any, error: string): false {
  // Read the body before answering: closing on unread data makes the peer see a reset instead
  // of the 403.
  req.resume();
  req.on('end', () => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error }));
  });
  return false;
}

/** The web port (console, APIs): no request may carry PEER_HEADER, and with mutual TLS on, trust
 *  decisions are refused here. Returns false when it has answered the request itself. */
export function webPortGuard(req: any, res: any, mtlsOn: boolean, machinePort: number): boolean {
  delete req.headers[PEER_HEADER];
  if (mtlsOn && (req.url || '').startsWith('/api/ai-decision')) {
    return refuse(req, res, `trust decisions are accepted only on the mutual-TLS port ${machinePort}`);
  }
  return true;
}

/** The machine port: only POST /api/ai-decision from the "cte" certificate. On success the verified
 *  name is put in PEER_HEADER for the route. Returns false when it has answered the request itself. */
export function machinePortGuard(req: any, res: any): boolean {
  delete req.headers[PEER_HEADER];
  const peer = peerName(req.socket);
  if (req.method !== 'POST' || !(req.url || '').startsWith('/api/ai-decision') || roleOf(peer) !== 'cte') {
    return refuse(req, res, 'this port accepts only trust decisions from the engine certificate');
  }
  req.headers[PEER_HEADER] = peer;
  return true;
}
