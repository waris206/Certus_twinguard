import { IncomingMessage } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { createHash, createPublicKey, verify as cryptoVerify } from 'crypto';
import { Resource } from '../models/resource';
import { Connector } from '../models/connector';
import { User } from '../models/user';
import * as policyStore from './policyStore';
import { Group } from '../models/group';
import Device from '../models/device';
import { randomInt } from 'crypto';
import { getIP } from './ipPool';
import { logAudit } from './auditLog';
import { mtlsEnabled, peerName, roleOf } from './mtls';

function validateCodeVerifier(codeVerifier: string, signedChallenge: string): boolean {
  if (!codeVerifier || !signedChallenge) return false;
  const hash = createHash('sha256').update(codeVerifier, 'utf8').digest();
  const codeChallenge = hash.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return codeChallenge === signedChallenge;
}

/**
 * T1b/T10 (Phase 1): verify an Ed25519 signature from a device's long-term identity key.
 * `pubKeyHex`/`sigHex` are raw 32/64-byte values hex-encoded by the Rust side
 * (ed25519-dalek). No new npm dependency needed — Node's own `crypto` module has
 * supported Ed25519 verification via JWK/OKP import since Node 12. Fail-closed:
 * any malformed input returns false rather than throwing.
 */
function verifyEd25519(pubKeyHex: string, message: string, sigHex: string): boolean {
  try {
    if (!/^[0-9a-fA-F]{64}$/.test(pubKeyHex) || !/^[0-9a-fA-F]{128}$/.test(sigHex)) {
      return false;
    }
    const rawPub = Buffer.from(pubKeyHex, 'hex');
    const keyObject = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: rawPub.toString('base64url') },
      format: 'jwk',
    });
    return cryptoVerify(null, Uint8Array.from(Buffer.from(message, 'utf8')), keyObject, Uint8Array.from(Buffer.from(sigHex, 'hex')));
  } catch (e) {
    console.error('[WS] verifyEd25519 error (treated as invalid):', e);
    return false;
  }
}

// WebSocket message format (matching Rust client)
interface WsMessage {
  event: string;
  data: any;
}

// PUBLIC_KEY resolution
function resolvePublicKey(): string {
  const raw = process.env.PUBLIC_KEY || '';
  if (!raw) return '';
  if (raw.includes('BEGIN PUBLIC KEY') || raw.includes('BEGIN RSA PUBLIC KEY')) return raw;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('ascii');
    if (decoded.includes('BEGIN PUBLIC KEY') || decoded.includes('BEGIN RSA PUBLIC KEY')) return decoded;
  } catch { }
  return raw;
}
const PUBLIC_KEY = resolvePublicKey();

// In-memory mappings (shared with Socket.IO).
//
// connectorsToWs specifically lives on globalThis, not a plain module-scoped const. Next.js
// compiles API routes through its own webpack graph, separate from the custom server's
// ts-node-loaded instance — so the SAME source file loaded from an API route (e.g.
// api/ai-decision, which needs to broadcast a live revocation) is a SECOND, independent module
// instance with its own empty copy of any module-scoped state. globalThis is the one thing both
// instances actually share within the same Node process. Found live while wiring CTE REVOKE
// enforcement: the broadcast silently reached zero connectors before this fix, because the route
// was writing into a map nothing ever read from.
const __sectGlobal = globalThis as unknown as { __sectConnectorsToWs?: Record<string, WebSocket> };
if (!__sectGlobal.__sectConnectorsToWs) __sectGlobal.__sectConnectorsToWs = {};
const connectorsToWs: Record<string, WebSocket> = __sectGlobal.__sectConnectorsToWs;
const wsToConnectors: WeakMap<WebSocket, string> = new WeakMap();
const clientsToWs: Record<string, WebSocket> = {};
const wsToClients: WeakMap<WebSocket, string> = new WeakMap();
const networksToConnectors: Record<string, string[]> = {};
const connectorsToNetworks: Record<string, string> = {};
/** Connector userId (string) -> deviceId; set on register_device so enrichment finds device without DB userId lookup. */
const connectorUserIdToDeviceId: Record<string, string> = {};

// Helper to convert array to keyed object
function arrayToKeyed<T extends { _id: any }>(arr: T[]): Record<string, T> {
  const obj: Record<string, T> = {};
  for (const item of arr) {
    obj[item._id.toString()] = item;
  }
  return obj;
}

/** The resources a user may reach: from their own policies and their groups' policies. */
async function resourcesForUser(user: any): Promise<any[]> {
  const ids = new Set<string>();
  for (const p of await policyStore.findByUser(String(user._id))) for (const r of p.resourceIds || []) ids.add(String(r));
  for (const p of await policyStore.findByGroup(user.groups || [])) for (const r of p.resourceIds || []) ids.add(String(r));
  const resources = ids.size ? await Resource.find({ _id: { $in: [...ids] } }) : [];
  return enrichResourcesWithConnectorDeviceId(resources);
}

/**
 * Enrich resources with connectorDeviceId (existing, routes the E2E handshake to the
 * right connector) and connectorIdentityPubKey (T1b/T10 Phase 2: the client needs this
 * to verify a signed E2E_RESPONSE against the connector's *registered* identity key,
 * never a key the connector merely asserts inline at handshake time).
 */
async function enrichResourcesWithConnectorDeviceId(resources: any[]): Promise<any[]> {
  if (resources.length === 0) return resources;
  const networkIds = Array.from(new Set(resources.map((r: any) => r.networkId?.toString?.() || r.networkId).filter(Boolean)));
  const networkToDeviceId: Record<string, string> = {};
  const networkToIdentityPubKey: Record<string, string> = {};
  // Fetch all active connectors and match by networkId (string or ObjectId in DB)
  const connectors = await Connector.find({ status: true });
  for (const nid of networkIds) {
    const nidStr = String(nid);
    const connector = connectors.find((c: any) => (c.networkId?.toString?.() || c.networkId) === nidStr);
    if (connector) {
      const connectorIdStr = connector._id.toString();
      // Prefer in-memory cache (set when connector's register_device was processed)
      let deviceId = connectorUserIdToDeviceId[connectorIdStr];
      let device: any = null;
      if (!deviceId) {
        device = await Device.findOne({
          userId: { $in: [connectorIdStr, connector._id] },
          deviceType: 'connector',
          isActive: true,
          isRevoked: false
        });
        if (device) deviceId = device.deviceId;
      } else {
        // Cache only holds the deviceId string; fetch the record for its identityPubKey.
        device = await Device.findOne({ deviceId });
      }
      if (deviceId) {
        networkToDeviceId[nidStr] = deviceId;
        if (device?.identityPubKey) networkToIdentityPubKey[nidStr] = device.identityPubKey;
        console.log(`[WS] DEBUG: Enrichment: network ${nidStr} -> connectorDeviceId ${deviceId}`);
      } else {
        console.log(`[WS] DEBUG: Enrichment: no active device for connector ${connector._id}`);
      }
    } else {
      console.log(`[WS] DEBUG: Enrichment: no connector for network ${nidStr}`);
    }
  }
  const enriched = resources.map((r: any) => {
    const obj = r.toObject ? r.toObject() : { ...r };
    const nid = obj.networkId?.toString?.() || obj.networkId;
    if (nid && networkToDeviceId[nid]) {
      obj.connectorDeviceId = networkToDeviceId[nid];
      if (networkToIdentityPubKey[nid]) obj.connectorIdentityPubKey = networkToIdentityPubKey[nid];
    }
    return obj;
  });
  console.log(`[WS] DEBUG: Enriched ${resources.length} resources with connectorDeviceId`);
  return enriched;
}

/**
 * T1b/T10 Phase 2, the mirror direction: attach each user's paired client devices
 * (deviceId + identityPubKey) so a connector receiving a signed E2E_INIT can verify it
 * against the *registered* key for that sender_device_id, looked up without a separate
 * round trip. Only active, non-revoked, key-bound client devices are included — a
 * connector's own devices are distributed via enrichResourcesWithConnectorDeviceId above.
 */
async function attachClientIdentityDevices(users: any[]): Promise<any[]> {
  if (users.length === 0) return users;
  const userIds = users.map((u: any) => String(u._id));
  const devices = await Device.find(
    { userId: { $in: userIds }, deviceType: 'client', isActive: true, isRevoked: false, identityPubKey: { $ne: '' } },
    { userId: 1, deviceId: 1, identityPubKey: 1 }
  );
  const byUser: Record<string, { deviceId: string; identityPubKey: string }[]> = {};
  for (const d of devices as any[]) {
    const uid = String(d.userId);
    if (!byUser[uid]) byUser[uid] = [];
    byUser[uid].push({ deviceId: d.deviceId, identityPubKey: d.identityPubKey });
  }
  return users.map((u: any) => {
    const obj = u.toObject ? u.toObject() : { ...u };
    obj.identityDevices = byUser[String(u._id)] || [];
    return obj;
  });
}

/** After a connector registers, push updated init_resources (with connectorDeviceId) to all clients that have resources in this network. */
async function pushInitResourcesToClientsInNetwork(networkId: string): Promise<void> {
  try {
    const resourcesInNetwork = await Resource.find({ networkId });
    if (resourcesInNetwork.length === 0) return;
    const resourceIds = resourcesInNetwork.map((r: any) => r._id.toString());
    const policies = await policyStore.findByResourceIds(resourceIds, 'user');
    const userIds = new Set<string>();
    for (const p of policies) {
      for (const uid of p.ids || []) userIds.add(String(uid));
    }
    for (const clientId of userIds) {
      const clientWs = clientsToWs[clientId];
      if (!clientWs || clientWs.readyState !== WebSocket.OPEN) continue;
      const userPolicies = await policyStore.findByUser(clientId);
      const rids: string[] = [];
      for (const policy of userPolicies) rids.push(...(policy.resourceIds || []));
      let resources = rids.length > 0 ? await Resource.find({ _id: { $in: rids } }) : [];
      resources = await enrichResourcesWithConnectorDeviceId(resources);
      sendWsMessage(clientWs, 'init_resources', { resources });
      console.log(`[WS] ✓ Pushed init_resources to client ${clientId} (network ${networkId})`);
    }
  } catch (e) {
    console.error('[WS] ✗ pushInitResourcesToClientsInNetwork:', e);
  }
}

// Send WebSocket message
function sendWsMessage(ws: WebSocket, event: string, data: any) {
  if (ws.readyState === WebSocket.OPEN) {
    const msg: WsMessage = { event, data };
    console.log(`[WS_SEND] ✓ Sending event '${event}' to client`);
    console.log('[WS_SEND] DEBUG: Data:', JSON.stringify(data).substring(0, 200));
    ws.send(JSON.stringify(msg));
  } else {
    console.log(`[WS_SEND] ✗ Cannot send '${event}', WebSocket not open (state: ${ws.readyState})`);
  }
}

// Broadcast to all connectors in a network
function broadcastToNetworkConnectors(networkId: string, event: string, data: any) {
  const connectorIds = networksToConnectors[networkId] || [];
  for (const connectorId of connectorIds) {
    const ws = connectorsToWs[connectorId];
    if (ws) {
      sendWsMessage(ws, event, data);
    }
  }
}

// Broadcast to all connectors
function broadcastToAllConnectors(event: string, data: any) {
  for (const connectorId in connectorsToWs) {
    const ws = connectorsToWs[connectorId];
    if (ws) {
      sendWsMessage(ws, event, data);
    }
  }
}

/**
 * CTE enforcement: push a live device revocation to every connected connector. A revoked
 * device_id might be reachable through more than one connector, and the relay/data-plane side
 * (Phase 4, T1b/T10) has no per-connector routing table this endpoint can consult — broadcasting
 * is the same fail-closed-by-default choice already used for policy pushes elsewhere here.
 * Each connector adds device_id to its local deny-list and checks it before processing ANY
 * frame from that sender (see connector/src/main.rs, handle_binary_relay_message).
 */
export function pushDeviceRevocation(deviceId: string) {
  console.log(`[WS] ✗ CTE enforcement: broadcasting revoke_device for ${deviceId}`);
  broadcastToAllConnectors('revoke_device', { deviceId });
}

/**
 * CTE enforcement (STEP_UP): broadcast to every connector so the one holding this device's
 * live E2E session evicts it. The device stays trusted/active in Mongo — this is transient,
 * not a revocation — and regains access the moment it completes a fresh signed E2E_INIT
 * handshake (see connector/src/main.rs, ControllerEvent::StepUpDevice).
 */
export function pushDeviceStepUp(deviceId: string) {
  console.log(`[WS] ⚠ CTE enforcement: broadcasting step_up_device for ${deviceId}`);
  broadcastToAllConnectors('step_up_device', { deviceId });
}

/**
 * Admin "Restore Access" action: clears the connector's in-memory deny-list
 * entry for this device_id, live. The Mongo isRevoked/isActive write alone
 * would not do this — the connector never re-reads Mongo once REVOKE has
 * added a device to DENIED_DEVICES, so without this push a restored device
 * would stay blocked at the connector until it happened to restart.
 * The device still has no live E2E session (REVOKE evicts on the way in,
 * and even without that a revoked device never got to keep one) so it must
 * complete a fresh signed E2E_INIT handshake to actually resume sending —
 * that's expected, not a bug: the same identity key is still valid, no
 * re-pairing needed.
 */
export function pushDeviceRestore(deviceId: string) {
  console.log(`[WS] ✓ Admin action: broadcasting restore_device for ${deviceId}`);
  broadcastToAllConnectors('restore_device', { deviceId });
}

/**
 * P-10: authorisation-token validity windows, device_id -> {iat, exp}.
 *
 * The Controller ISSUES these tokens, so it is the only component that knows when one
 * was minted and when it expires. The client presents its token to the RELAY at
 * handshake and never to a connector, and the connector authenticates a peer by
 * signature over a registered Ed25519 key rather than by a bearer token — so there is
 * nothing at the connector to decode, and the window has to be pushed down the same
 * control-plane channel that already carries policies, users and revocations.
 *
 * Kept in memory as well as broadcast so a connector that registers later can be given
 * the windows that were pushed before it connected; otherwise a connector restart would
 * blind the freshness signal until every client happened to re-register.
 */
const deviceTokenWindows: Record<string, { iat: number; exp: number }> = {};

export function pushDeviceTokenWindow(deviceId: string, iat: number, exp: number) {
  // Drop windows that have already expired rather than carrying them forever and
  // replaying dead ones to every newly registered connector.
  const now = Math.floor(Date.now() / 1000);
  for (const [id, w] of Object.entries(deviceTokenWindows)) {
    if (w.exp <= now) delete deviceTokenWindows[id];
  }
  deviceTokenWindows[deviceId] = { iat, exp };
  console.log(`[WS] ✓ Broadcasting session_window for ${deviceId} (iat=${iat} exp=${exp})`);
  broadcastToAllConnectors('session_window', { deviceId, iat, exp });
}

/**
 * Live-push a user's identity/device record (including identityDevices, via
 * attachClientIdentityDevices) to every connector whose network can reach a
 * resource this user is policy-entitled to. This is the same push the
 * `users` change-stream watcher below does on every user document change —
 * pulled out here so register_device can call it too. A device's Ed25519
 * identityPubKey lives on the separate `devices` collection, so pairing a
 * brand-new device never touches the `users` document and never fires that
 * change stream on its own; without this explicit call a Connector already
 * running at pairing time would only pick up the new identity key on its
 * next restart (its one-time init_users snapshot), rejecting that device's
 * E2E handshake with "No registered identity key" in the meantime.
 */
async function pushUserIdentityToConnectors(user: { _id: any; groups?: any[] }): Promise<void> {
  const userIdStr = user._id.toString();
  const userPolicies = await policyStore.findByUser(userIdStr);
  const groupPolicies = await policyStore.findByGroup(user.groups || []);
  const allResourceIds = [...(userPolicies.flatMap(p => p.resourceIds || [])), ...(groupPolicies.flatMap(p => p.resourceIds || []))];
  const resources = await Resource.find({ _id: { $in: allResourceIds } }, { networkId: 1 });
  const networkIds = new Set(resources.map(r => String(r.networkId)));
  const [userWithIdentity] = await attachClientIdentityDevices([user as { _id: any }]);
  for (const nid of networkIds) {
    const connectorIds = networksToConnectors[nid] || [];
    for (const cid of connectorIds) {
      const ws = connectorsToWs[cid];
      if (ws) sendWsMessage(ws, 'update_user', { user: arrayToKeyed([userWithIdentity]) });
    }
  }
}

// Watch database changes for WebSocket (aligned with socketServer logic)
export function watchDbChangesForWebSocket() {
  console.log('[WS_DB_WATCH] Setting up database change streams for WebSocket clients...');
  const watchOpts = { fullDocumentBeforeChange: 'whenAvailable' as const };
  const resourceStream = mongoose.connection.collection('resources').watch([], watchOpts);
  const userStream = mongoose.connection.collection('users').watch([], watchOpts);
  const groupStream = mongoose.connection.collection('groups').watch([], watchOpts);
  // Policies are no longer in Mongo — they live in etcd and are watched separately below.

  resourceStream.on('change', async (event: any) => {
    if (event.operationType === 'update' || event.operationType === 'replace') {
      const updatedResource = await Resource.findById(event.documentKey._id);
      if (!updatedResource || !updatedResource._id) return;
      broadcastToNetworkConnectors(updatedResource.networkId, 'update_resource', {
        resource: arrayToKeyed([updatedResource])
      });
    } else if (event.operationType === 'insert') {
      const insertedResource = event.fullDocument as any;
      if (!insertedResource || !insertedResource._id) return;
      broadcastToNetworkConnectors(insertedResource.networkId, 'insert_resource', {
        resource: arrayToKeyed([insertedResource])
      });
    } else if (event.operationType === 'delete') {
      const resourceIdStr = String(event.documentKey._id);
      const deletedResource = event.fullDocumentBeforeChange as any;
      const networkId = deletedResource?.networkId ? String(deletedResource.networkId) : null;
      if (networkId) {
        broadcastToNetworkConnectors(networkId, 'delete_resource', { resource: resourceIdStr });
      }
      const policies = await policyStore.findByResourceIds([String(event.documentKey._id)]);
      const userIds = new Set<string>();
      for (const p of policies) {
        if (p.type === 'user') p.ids.forEach((id: string) => userIds.add(id));
        else if (p.type === 'group') {
          const usersInGroup = await User.find({ groups: { $in: p.ids } }, { _id: 1 });
          usersInGroup.forEach(u => userIds.add(u._id.toString()));
        }
      }
      for (const uid of userIds) {
        const ws = clientsToWs[uid];
        if (ws) sendWsMessage(ws, 'delete_resources', { resources: [resourceIdStr] });
      }
    }
  });

  userStream.on('change', async (event: any) => {
    if (event.operationType === 'insert' || event.operationType === 'update' || event.operationType === 'replace') {
      const user = event.fullDocument || await User.findById(event.documentKey._id);
      if (!user || typeof user !== 'object' || !('_id' in user)) return;
      const userIdStr = user._id.toString();
      await pushUserIdentityToConnectors(user as { _id: any; groups?: any[] });
      const clientWs = clientsToWs[userIdStr];
      if (clientWs) {
        const updatedFields = event.updateDescription?.updatedFields || {};
        if (updatedFields.status !== undefined) {
          sendWsMessage(clientWs, 'update_status', { id: userIdStr, status: user.status });
          // Re-enabled: the client dropped all its routes when it was disabled, so send them again.
          if (user.status) sendWsMessage(clientWs, 'init_resources', { resources: arrayToKeyed(await resourcesForUser(user)) });
        }
        if (updatedFields.groups !== undefined && event.fullDocumentBeforeChange) {
          const prevGroups = event.fullDocumentBeforeChange.groups || [];
          const newGroups = user.groups || [];
          const prevPolicyResources = await policyStore.findByGroup(prevGroups);
          const newPolicyResources = await policyStore.findByGroup(newGroups);
          const prevResIds = new Set(prevPolicyResources.flatMap(p => (p.resourceIds || []).map(String)));
          const newResIds = new Set(newPolicyResources.flatMap(p => (p.resourceIds || []).map(String)));
          const removed = [...prevResIds].filter(id => !newResIds.has(id));
          const added = [...newResIds].filter(id => !prevResIds.has(id));
          if (removed.length) sendWsMessage(clientWs, 'delete_resources', { resources: removed });
          if (added.length) {
            const addedResources = await Resource.find({ _id: { $in: added } });
            const connectors = await Connector.find({ status: true });
            const connectorIps = connectors.map(c => c.ip);
            const resourcesWithIp = addedResources.map(r => {
              const obj = r.toObject();
              if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
              return obj;
            });
            sendWsMessage(clientWs, 'insert_resources', { resources: await enrichResourcesWithConnectorDeviceId(resourcesWithIp) });
          }
        }
      }
    } else if (event.operationType === 'delete') {
      const idStr = String(event.documentKey._id);
      const prevUser = event.fullDocumentBeforeChange as any;
      const userPolicies = await policyStore.findByUser(idStr);
      const groupPolicies = prevUser?.groups
        ? await policyStore.findByGroup(prevUser.groups)
        : [];
      const allResourceIds = [...(userPolicies.flatMap(p => p.resourceIds || [])), ...(groupPolicies.flatMap(p => p.resourceIds || []))];
      const resources = await Resource.find({ _id: { $in: allResourceIds } }, { networkId: 1 });
      const networkIds = new Set(resources.map(r => String(r.networkId)));
      for (const nid of networkIds) {
        const connectorIds = networksToConnectors[nid] || [];
        for (const cid of connectorIds) {
          const ws = connectorsToWs[cid];
          if (ws) sendWsMessage(ws, 'delete_user', { user: idStr });
        }
      }
      const clientWs = clientsToWs[idStr];
      if (clientWs) sendWsMessage(clientWs, 'delete_user', { id: idStr });
    }
  });

  // ---- Policies live in etcd (authoritative + versioned). Watch the etcd policy keyspace
  //      instead of a Mongo change stream. A before-image cache lets us compute the same
  //      per-client resource deltas the change stream used to derive from fullDocumentBeforeChange.
  const policyCache = new Map<string, policyStore.Policy>();

  const getConnectorIdsForPolicy = async (resourceIds: any[]) => {
    const resources = await Resource.find({ _id: { $in: resourceIds } }, { networkId: 1 });
    const nids = new Set(resources.map(r => String(r.networkId)));
    const cids: string[] = [];
    for (const nid of nids) cids.push(...(networksToConnectors[nid] || []));
    return cids;
  };

  // A device's identity key is pushed only to gateways where its user already has a policy. A user
  // who signed in a new device before this policy existed is still known to the gateway with the
  // older keys, so it would drop the new device's handshake: send the current keys with the policy.
  const pushIdentitiesOf = async (userIds: string[]) => {
    for (const uid of new Set(userIds)) {
      const user = await User.findById(uid);
      if (user) await pushUserIdentityToConnectors(user as { _id: any; groups?: any[] });
    }
  };

  const handlePolicyPut = async (newPolicy: policyStore.Policy) => {
    const prevPolicy = policyCache.get(newPolicy._id);
    policyCache.set(newPolicy._id, newPolicy);

    if (!prevPolicy) {
      // INSERT
      const connectorIds = await getConnectorIdsForPolicy(newPolicy.resourceIds || []);
      for (const cid of [...new Set(connectorIds)]) {
        const ws = connectorsToWs[cid];
        if (ws) sendWsMessage(ws, 'insert_policy', { policy: arrayToKeyed([newPolicy]) });
      }
      let userIds: string[] = newPolicy.ids || [];
      if (newPolicy.type === 'group') {
        const usersInGroups = await User.find({ groups: { $in: newPolicy.ids || [] } }, { _id: 1 });
        userIds = [...userIds, ...usersInGroups.map(u => u._id.toString())];
      }
      await pushIdentitiesOf(userIds);
      const resources = await Resource.find({ _id: { $in: newPolicy.resourceIds || [] } });
      const connectors = await Connector.find({ status: true });
      const connectorIps = connectors.map(c => c.ip);
      const resourcesWithIp = resources.map(r => {
        const obj = r.toObject();
        if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
        return obj;
      });
      for (const uid of [...new Set(userIds)]) {
        const ws = clientsToWs[uid];
        if (ws) sendWsMessage(ws, 'insert_resources', { resources: await enrichResourcesWithConnectorDeviceId(resourcesWithIp) });
      }
      return;
    }

    // UPDATE
    const resourceIds = [...(newPolicy.resourceIds || []), ...(prevPolicy.resourceIds || [])];
    const connectorIds = await getConnectorIdsForPolicy(resourceIds);
    for (const cid of [...new Set(connectorIds)]) {
      const ws = connectorsToWs[cid];
      if (ws) sendWsMessage(ws, 'update_policy', { policy: arrayToKeyed([newPolicy]) });
    }
    const prevResIds = new Set((prevPolicy.resourceIds || []).map(String));
    const newResIds = new Set((newPolicy.resourceIds || []).map(String));
    const removed = [...prevResIds].filter(id => !newResIds.has(id));
    const added = [...newResIds].filter(id => !prevResIds.has(id));
    const userIds = new Set<string>([...(newPolicy.ids || []), ...(prevPolicy.ids || [])]);
    if (newPolicy.type === 'group' || prevPolicy.type === 'group') {
      const usersInGroups = await User.find({ groups: { $in: [...(newPolicy.ids || []), ...(prevPolicy.ids || [])] } }, { _id: 1 });
      usersInGroups.forEach(u => userIds.add(u._id.toString()));
    }
    await pushIdentitiesOf([...userIds]);
    for (const uid of userIds) {
      const ws = clientsToWs[uid];
      if (!ws) continue;
      const userPolicies = await policyStore.findByUser(uid);
      const userGroups = (await User.findById(uid, { groups: 1 }))?.groups || [];
      const groupPolicies = await policyStore.findByGroup(userGroups);
      const currentResIds = new Set([
        ...userPolicies.flatMap(p => (p.resourceIds || []).map(String)),
        ...groupPolicies.flatMap(p => (p.resourceIds || []).map(String))
      ]);
      const toInsert = added.filter(id => currentResIds.has(id));
      const toDelete = removed.filter(id => !currentResIds.has(id));
      if (toDelete.length) sendWsMessage(ws, 'delete_resources', { resources: toDelete });
      if (toInsert.length) {
        const addedResources = await Resource.find({ _id: { $in: toInsert } });
        const connectors = await Connector.find({ status: true });
        const connectorIps = connectors.map(c => c.ip);
        const resourcesWithIp = addedResources.map(r => {
          const obj = r.toObject();
          if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
          return obj;
        });
        sendWsMessage(ws, 'insert_resources', { resources: await enrichResourcesWithConnectorDeviceId(resourcesWithIp) });
      }
    }
  };

  const handlePolicyDelete = async (id: string) => {
    const deletedPolicy = policyCache.get(id);
    policyCache.delete(id);
    if (!deletedPolicy) return;
    const resourceIds = deletedPolicy.resourceIds || [];
    const connectorIds = await getConnectorIdsForPolicy(resourceIds);
    for (const cid of [...new Set(connectorIds)]) {
      const ws = connectorsToWs[cid];
      if (ws) sendWsMessage(ws, 'delete_policy', { policy: id });
    }
    const resourceIdsStr = resourceIds.map(String);
    let userIds: string[] = deletedPolicy.ids || [];
    if (deletedPolicy.type === 'group') {
      const usersInGroups = await User.find({ groups: { $in: deletedPolicy.ids || [] } }, { _id: 1 });
      userIds = [...userIds, ...usersInGroups.map(u => u._id.toString())];
    }
    for (const uid of [...new Set(userIds)]) {
      const ws = clientsToWs[uid];
      if (!ws) continue;
      const userPolicies = await policyStore.findByUser(uid);
      const userGroups = (await User.findById(uid, { groups: 1 }))?.groups || [];
      const groupPolicies = await policyStore.findByGroup(userGroups);
      const stillHas = new Set([
        ...userPolicies.flatMap(p => (p.resourceIds || []).map(String)),
        ...groupPolicies.flatMap(p => (p.resourceIds || []).map(String))
      ]);
      const removed = resourceIdsStr.filter((rid: string) => !stillHas.has(rid));
      if (removed.length) sendWsMessage(ws, 'delete_resources', { resources: removed });
    }
  };

  (async () => {
    try {
      for (const p of await policyStore.getAll()) policyCache.set(p._id, p);
      console.log(`[WS_DB_WATCH] Seeded policy cache from etcd: ${policyCache.size} policies`);
    } catch (e) {
      console.error('[WS_DB_WATCH] Failed to seed policy cache from etcd:', e);
    }
    try {
      await policyStore.watch((e) => {
        if (e.type === 'put' && e.policy) {
          handlePolicyPut(e.policy).catch(err => console.error('[WS_DB_WATCH] policy put handler error:', err));
        } else if (e.type === 'delete') {
          handlePolicyDelete(e.id).catch(err => console.error('[WS_DB_WATCH] policy delete handler error:', err));
        }
      });
      console.log('[WS_DB_WATCH] etcd policy watch active');
    } catch (e) {
      console.error('[WS_DB_WATCH] Failed to start etcd policy watch:', e);
    }
  })();

  groupStream.on('change', async (event) => {
    if (event.operationType === 'insert') {
      const insertedGroup = event.fullDocument as { _id: any };
      if (!insertedGroup || !insertedGroup._id) return;
      for (const clientId in clientsToWs) {
        sendWsMessage(clientsToWs[clientId], 'insert_group', {
          group: arrayToKeyed([insertedGroup])
        });
      }
    } else if (event.operationType === 'update' || event.operationType === 'replace') {
      const updatedGroup = await Group.findById(event.documentKey._id);
      if (!updatedGroup || !updatedGroup._id) return;
      for (const clientId in clientsToWs) {
        sendWsMessage(clientsToWs[clientId], 'update_group', {
          group: arrayToKeyed([updatedGroup])
        });
      }
    } else if (event.operationType === 'delete') {
      for (const clientId in clientsToWs) {
        sendWsMessage(clientsToWs[clientId], 'delete_group', {
          groupId: event.documentKey._id
        });
      }
    }
  });

  console.log('[WS_DB_WATCH] WebSocket database change streams active');
}

// Initialize WebSocket server
export function initWebSocketServer(server: any) {
  console.log('[WS] ======== initWebSocketServer called ========');

  // Use noServer mode to manually handle upgrades
  const wss = new WebSocketServer({ noServer: true });
  console.log('[WS] WebSocket server initialized in noServer mode');

  // Use prependListener to handle /ws upgrades BEFORE Next.js DevServer sees them
  // This ensures we consume the event before Next.js can interfere
  server.prependListener('upgrade', (request: any, socket: any, head: any) => {
    const pathname = request.url;

    if (pathname === '/ws') {
      console.log('[WS] Intercepting /ws upgrade BEFORE Next.js DevServer');

      // Prevent Next.js from seeing this upgrade by marking socket as handled
      socket._websocketHandled = true;

      wss.handleUpgrade(request, socket, head, (ws: any) => {
        console.log('[WS] WebSocket upgrade successful, readyState:', ws.readyState);
        wss.emit('connection', ws, request);
      });

      // CRITICAL: Return early and don't call any other listeners
      // This prevents Next.js DevServer from processing this socket
      return;
    }
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage) => {
    // Mutual TLS: the verified client certificate of this connection, if any (src/utils/mtls.ts).
    const peer = peerName((_req as any).socket);
    console.log('========================================');
    console.log('[WS] ✓ New WebSocket connection established');
    console.log('[WS] DEBUG: WebSocket readyState:', ws.readyState);
    console.log('[WS] DEBUG: Total active connections:', wss.clients.size);
    console.log('========================================');

    ws.on('message', async (data: Buffer) => {
      console.log('[WS] DEBUG: Received raw message, length:', data.length);
      try {
        const msg: WsMessage = JSON.parse(data.toString());
        console.log('========================================');
        console.log(`[WS] ✓ Received event: '${msg.event}'`);
        console.log('[WS] DEBUG: Event data:', JSON.stringify(msg.data).substring(0, 200));
        console.log('========================================');

        // Handle register_connector
        if (msg.event === 'register_connector') {
          const accessToken = msg.data?.access_token;
          console.log('[WS] DEBUG: Processing register_connector request');
          if (!accessToken) {
            console.log('[WS] ✗ No access token provided');
            return;
          }
          // With mutual TLS a connector token alone is not enough: the channel that will carry
          // this home's policies and revocations must also present the connector certificate.
          if (mtlsEnabled() && roleOf(peer) !== 'connector') {
            logAudit('warn', 'unknown', 'connector.mtls_failed',
              `Connector registration rejected: no connector certificate on this connection (peer=${peer ?? 'none'})`);
            sendWsMessage(ws, 'error', { message: 'connector certificate required' });
            ws.close();
            return;
          }
          try {
            const claims = jwt.verify(accessToken, PUBLIC_KEY, { algorithms: ['RS256'] }) as any;
            const id = claims.id;
            console.log(`[WS] ✓ Token verified, connector ID: ${id}`);
            if (!id) {
              console.log('[WS] ✗ No ID in token claims');
              sendWsMessage(ws, 'error', { message: 'Invalid token claims' });
              return;
            }
            const connector = await Connector.findById(id);
            if (!connector) {
              console.log(`[WS] ✗ Connector ${id} not found in database`);
              sendWsMessage(ws, 'error', { message: 'Connector not found' });
              return;
            }
            const networkId = String((connector as any).networkId);
            console.log(`[WS] ✓ Registering connector ${id} for network ${networkId}`);

            // Add to mappings
            connectorsToWs[id] = ws;
            wsToConnectors.set(ws, id);
            connectorsToNetworks[id] = networkId;
            if (!networksToConnectors[networkId]) networksToConnectors[networkId] = [];
            if (!networksToConnectors[networkId].includes(id)) networksToConnectors[networkId].push(id);
            console.log(`[WS] ✓ Connector ${id} added to mappings`);

            // Send immediate acknowledgment
            sendWsMessage(ws, 'registration_ack', { connector_id: id, network_id: networkId });

            // Fetch and send initial data asynchronously
            console.log('[WS] DEBUG: Fetching initial resources...');
            setTimeout(async () => {
              try {
                const resources = await Resource.find({ networkId });
                console.log(`[WS] DEBUG: Found ${resources.length} resources`);
                sendWsMessage(ws, 'init_resources', { resources });

                console.log('[WS] DEBUG: Fetching initial policies...');
                const resourceIds = resources.map((r: any) => r._id.toString());
                const policies = await policyStore.findByResourceIds(resourceIds);
                console.log(`[WS] DEBUG: Found ${policies.length} policies`);
                sendWsMessage(ws, 'init_policies', { policies });

                console.log('[WS] DEBUG: Fetching initial users...');
                let userIds: string[] = [];
                let groupIds: string[] = [];
                for (const policy of policies) {
                  if (policy.type === 'user') userIds.push(...policy.ids);
                  if (policy.type === 'group') groupIds.push(...policy.ids);
                }
                const users = await User.find({ _id: { $in: userIds } });
                const groupUsers = await User.find({ groups: { $in: groupIds } });
                const allUsers = [...users, ...groupUsers.filter((u: any) => !users.some((us: any) => us._id.equals(u._id)))];
                console.log(`[WS] DEBUG: Found ${allUsers.length} total users`);
                sendWsMessage(ws, 'init_users', { users: arrayToKeyed(await attachClientIdentityDevices(allUsers)) });

                // P-10: replay the token windows pushed before this connector connected,
                // so a connector restart does not blind the freshness signal until every
                // client happens to re-register. Same event the live push uses.
                const nowSec = Math.floor(Date.now() / 1000);
                for (const [deviceId, w] of Object.entries(deviceTokenWindows)) {
                  if (w.exp > nowSec) sendWsMessage(ws, 'session_window', { deviceId, iat: w.iat, exp: w.exp });
                }

                console.log(`[WS] ✓ Connector ${id} initial data sent successfully`);

                // Push updated init_resources (with connectorDeviceId) to clients that have resources in this network
                await pushInitResourcesToClientsInNetwork(networkId);
              } catch (err) {
                console.error(`[WS] ✗ Error fetching connector ${id} initial data:`, err);
              }
            }, 0);

            console.log(`[WS] ✓ Connector ${id} registered successfully`);
            logAudit('info', `connector:${id}`, 'connector.connect', `Connector ${connector.name || id} connected (network ${networkId})`);
          } catch (e) {
            console.error('[WS] ✗ Connector registration failed:', e);
            logAudit('warn', 'unknown', 'connector.auth_failed', 'Connector registration rejected: invalid or expired token');
            sendWsMessage(ws, 'token_expired', {});
          }
        }

        // Handle register_client
        else if (msg.event === 'register_client') {
          const accessToken = msg.data?.access_token;
          const codeVerifier = msg.data?.code_verifier;
          console.log('[WS] DEBUG: Processing register_client request');
          if (!accessToken || !codeVerifier) {
            console.log('[WS] ✗ Missing access token or code verifier');
            return;
          }
          try {
            const claims = jwt.verify(accessToken, PUBLIC_KEY, { algorithms: ['RS256'] }) as any;
            const id = claims.id;
            console.log(`[WS] ✓ Token verified, client ID: ${id}`);
            if (!id) {
              console.log('[WS] ✗ No ID in token claims');
              sendWsMessage(ws, 'error', { message: 'Invalid token claims' });
              return;
            }
            // Validate code_verifier against JWT challenge (PKCE, legacy behavior)
            const signedChallenge = claims.challenge;
            if (!validateCodeVerifier(codeVerifier, signedChallenge)) {
              console.log('[WS] ✗ Invalid code verifier');
              logAudit('warn', `client:${id}`, 'client.auth_failed', 'Client registration rejected: invalid PKCE code verifier');
              sendWsMessage(ws, 'error', { message: 'Invalid code verifier' });
              return;
            }
            // If User exists by _id, check status (legacy: refuse when status is false)
            const userById = await User.findById(id);
            if (userById && userById.status === false) {
              console.log('[WS] ✗ User status is false, refusing registration');
              sendWsMessage(ws, 'error', { message: 'User disabled' });
              return;
            }

            // Assign IP: use user.ip if User doc exists and has ip, else from pool
            let clientIp: string;
            if (userById?.ip) {
              clientIp = userById.ip;
            } else {
              const poolIp = await getIP();
              clientIp = poolIp ?? '';
              if (!clientIp) console.warn('[WS] getIP() returned no IP; client may need manual IP');
            }
            console.log(`[WS] ✓ Assigned IP ${clientIp} to client ${id}`);

            clientsToWs[id] = ws;
            wsToClients.set(ws, id);
            console.log(`[WS] ✓ Client ${id} added to mappings`);

            sendWsMessage(ws, 'registration_ack_client', { client_id: id });
            sendWsMessage(ws, 'set_client_ip', { ip: clientIp });
            console.log(`[WS] ✓ Client ${id} registered successfully with IP ${clientIp}`);
            logAudit('info', `client:${id}`, 'client.connect', `Client ${id} connected (ip ${clientIp})`);

            // Fetch and send resources that this client has access to
            console.log('[WS] DEBUG: Fetching resources for client...');
            setTimeout(async () => {
              try {
                // Find policies where this user is granted access
                const userPolicies = await policyStore.findByUser(id);
                console.log(`[WS] DEBUG: Found ${userPolicies.length} user policies for ${id}`);

                // Get all resource IDs from these policies
                const resourceIds: string[] = [];
                for (const policy of userPolicies) {
                  resourceIds.push(...policy.resourceIds);
                }
                console.log(`[WS] DEBUG: Resource IDs from policies: ${resourceIds.length}`);

                // Fetch those resources
                let resources = resourceIds.length > 0
                  ? await Resource.find({ _id: { $in: resourceIds } })
                  : [];
                console.log(`[WS] DEBUG: Found ${resources.length} resources for client ${id}`);

                // Enrich with connectorDeviceId so client can route E2E handshake to the correct connector
                resources = await enrichResourcesWithConnectorDeviceId(resources);

                // Send init_resources
                sendWsMessage(ws, 'init_resources', { resources });
                console.log(`[WS] ✓ Sent init_resources to client ${id}`);
              } catch (error) {
                console.error('[WS] ✗ Error fetching client resources:', error);
              }
            }, 100);
          } catch (e) {
            console.error('[WS] ✗ Client registration failed:', e);
            logAudit('warn', 'unknown', 'client.auth_failed', 'Client registration rejected: invalid or expired token');
            sendWsMessage(ws, 'token_expired', {});
          }
        }

        // Handle register_device (for both clients and connectors)
        else if (msg.event === 'register_device') {
          const { deviceId, deviceType, deviceName, platform, version, identityPubKey, identitySig } = msg.data || {};
          const accessToken = msg.data?.access_token;

          console.log('[WS] DEBUG: Processing register_device request');
          console.log(`[WS] DEBUG: DeviceID: ${deviceId}, Type: ${deviceType}`);

          if (!deviceId || !deviceType || !accessToken) {
            console.log('[WS] ✗ Missing deviceId, deviceType, or access_token');
            sendWsMessage(ws, 'device_registration_failed', { error: 'Missing required fields' });
            return;
          }

          // T1b/T10 (Phase 1): every device must prove possession of its long-term
          // Ed25519 identity key by signing its own device_id. Required from every
          // build going forward — fail-closed, no unauthenticated-legacy fallback,
          // matching this project's existing stance elsewhere in the data plane.
          if (!identityPubKey || !identitySig) {
            console.log('[WS] ✗ Missing identityPubKey/identitySig');
            logAudit('warn', `device:${deviceId}`, 'device.identity_missing', 'Device registration rejected: no identity key/signature presented');
            sendWsMessage(ws, 'device_registration_failed', { error: 'Missing device identity key/signature' });
            return;
          }

          if (!['client', 'connector'].includes(deviceType)) {
            console.log('[WS] ✗ Invalid deviceType:', deviceType);
            sendWsMessage(ws, 'device_registration_failed', { error: 'Invalid deviceType' });
            return;
          }

          try {
            // Verify JWT and extract user/connector ID
            const claims = jwt.verify(accessToken, PUBLIC_KEY, { algorithms: ['RS256'] }) as any;
            const userId = claims.id;
            console.log(`[WS] ✓ Token verified for device registration, user/connector ID: ${userId}`);

            if (!userId) {
              console.log('[WS] ✗ No ID in token claims');
              sendWsMessage(ws, 'device_registration_failed', { error: 'Invalid token claims' });
              return;
            }

            // For connector type, verify connector exists
            if (deviceType === 'connector') {
              const connector = await Connector.findById(userId);
              if (!connector) {
                console.log(`[WS] ✗ Connector ${userId} not found in database`);
                sendWsMessage(ws, 'device_registration_failed', { error: 'Connector not found' });
                return;
              }
            }

            // For client type, find or create user. User identity is email (string). For connector, userId is connector _id (string).
            let userIdStr: string;
            let clientUser: any = null;
            if (deviceType === 'client') {
              let user = await User.findOne({ email: userId });
              if (!user) {
                // Auto-create user if doesn't exist (GitHub OAuth scenario)
                console.log(`[WS] Creating new user for email: ${userId}`);
                user = await User.create({
                  _id: userId,
                  email: userId,
                  name: userId.split('@')[0], // Use email prefix as default name
                  role: 'user',
                  status: true,
                  groups: [],
                  ip: '' // Will be assigned later
                });
              }
              userIdStr = String(user._id);
              clientUser = user;
            } else {
              userIdStr = String(userId);
            }

            // Check if device already exists
            let device = await Device.findOne({ deviceId });

            // T1b/T10 (Phase 1): identity gate. A device with no bound key yet is
            // trust-on-first-use — the signature must verify against the key it is
            // asserting right now, which is the only thing "first pairing" can check.
            // A device that already has a bound key must re-prove possession of THAT
            // exact key; the key asserted in this message is never trusted on its own,
            // it only has to match what's already on file. This is what stops a stolen
            // JWT + a squatted device_id from completing registration as someone else's
            // already-paired device.
            const boundKey = device?.identityPubKey;
            if (boundKey) {
              if (identityPubKey !== boundKey || !verifyEd25519(boundKey, deviceId, identitySig)) {
                console.log(`[WS] ✗ Device ${deviceId} failed identity re-verification against bound key`);
                logAudit('warn', `device:${deviceId}`, 'device.identity_mismatch', 'Device registration rejected: identity key/signature does not match the previously bound key');
                sendWsMessage(ws, 'device_registration_failed', { error: 'Identity key mismatch' });
                return;
              }
            } else {
              if (!verifyEd25519(identityPubKey, deviceId, identitySig)) {
                console.log(`[WS] ✗ Device ${deviceId} identity signature does not verify at pairing`);
                logAudit('warn', `device:${deviceId}`, 'device.identity_invalid', 'Device registration rejected: identity signature does not verify against the asserted key');
                sendWsMessage(ws, 'device_registration_failed', { error: 'Identity signature invalid' });
                return;
              }
            }

            if (device) {
              // Device exists - verify ownership
              console.log(`[WS] Device ${deviceId} already exists, verifying ownership`);

              if (String(device.userId) !== userIdStr) {
                console.log('[WS] ✗ Device belongs to another user');
                sendWsMessage(ws, 'device_registration_failed', { error: 'Device belongs to another user' });
                return;
              }

              // Check if revoked
              if (device.isRevoked) {
                console.log('[WS] ✗ Device has been revoked');
                sendWsMessage(ws, 'device_registration_failed', { error: 'Device has been revoked' });
                return;
              }

              // Update existing device (normalize userId to string for enrichment lookups)
              device.lastSeen = new Date();
              device.isActive = true;
              device.userId = userIdStr;
              if (platform) device.platform = platform;
              if (version) device.version = version;
              if (deviceName) device.deviceName = deviceName;
              if (!boundKey) device.identityPubKey = identityPubKey; // first binding only
              await device.save();

              console.log(`[WS] ✓ Device ${deviceId} updated`);
              if (deviceType === 'connector') connectorUserIdToDeviceId[userIdStr] = device.deviceId;
            } else {
              // Create new device (userId is string: email for client, connector _id for connector)
              console.log(`[WS] Creating new device: ${deviceId}`);
              device = await Device.create({
                deviceId,
                userId: userIdStr,
                deviceType,
                deviceName: deviceName || `${deviceType}-${deviceId.substring(0, 8)}`,
                platform: platform || '',
                version: version || '',
                isActive: true,
                isRevoked: false,
                identityPubKey
              });

              console.log(`[WS] ✓ New device registered: ${deviceId} for user ${userId}`);
              logAudit('info', `device:${deviceId}`, 'device.identity_paired', `Device ${deviceId} bound to identity key on first pairing`);
              if (deviceType === 'connector') connectorUserIdToDeviceId[userIdStr] = device.deviceId;
            }

            // Send success response
            sendWsMessage(ws, 'device_registered', {
              deviceId: device.deviceId,
              deviceName: device.deviceName,
              deviceType: device.deviceType,
              createdAt: device.createdAt
            });

            console.log(`[WS] ✓ Device registration successful: ${deviceId}`);

            // P-10: this is the one place that holds both halves at once — a verified
            // token (so iat/exp are trustworthy, not claimed) and the device_id it was
            // presented for. Clients only; a connector's own token is its control-plane
            // credential and is never the subject of a telemetry record.
            if (deviceType === 'client' && typeof claims.iat === 'number' && typeof claims.exp === 'number') {
              pushDeviceTokenWindow(device.deviceId, claims.iat, claims.exp);
            }

            // Live-push (T1b/T10 real-time gap fix): a device's Ed25519 identity key
            // only just landed on `devices`, which the userStream watcher never sees.
            // On first-ever binding of this key, push the user's identity record to
            // every connector right now instead of waiting for their next restart —
            // mirrors the existing live-push pattern used for policies/resources.
            if (deviceType === 'client' && !boundKey && clientUser) {
              try {
                await pushUserIdentityToConnectors(clientUser);
                console.log(`[WS] ✓ Live-pushed identity for ${deviceId} (user ${clientUser._id}) to connectors`);
              } catch (pushErr) {
                console.error('[WS] ✗ Failed to live-push identity to connectors:', pushErr);
              }
            }

          } catch (e) {
            console.error('[WS] ✗ Device registration failed:', e);
            sendWsMessage(ws, 'device_registration_failed', { error: 'Registration failed' });
          }
        }

        // Handle get_resources_client
        else if (msg.event === 'get_resources_client') {
          console.log('[WS] DEBUG: Processing get_resources_client request');
          const id = msg.data?.id;
          if (!id || !clientsToWs[id]) {
            console.log('[WS] ✗ Invalid client ID or not connected');
            return;
          }
          const user = await User.findById(id);
          if (!user) {
            console.log(`[WS] ✗ User ${id} not found`);
            return;
          }
          const resources = await resourcesForUser(user);
          console.log(`[WS] DEBUG: Found ${resources.length} resources for get_resources_client`);
          sendWsMessage(ws, 'init_resources', { resources: arrayToKeyed(resources) });
        }

        // Handle get_users
        else if (msg.event === 'get_users') {
          let users;
          if (msg.data?.ids) {
            users = await User.find({ _id: { $in: msg.data.ids } });
          } else {
            users = await User.find();
          }
          sendWsMessage(ws, 'recieve_users', { users: arrayToKeyed(await attachClientIdentityDevices(users)) });
        }

        // Handle get_groups (legacy: when ids provided, also emit recieve_users with users in those groups)
        else if (msg.event === 'get_groups') {
          let groups;
          if (msg.data?.ids) {
            groups = await Group.find({ _id: { $in: msg.data.ids } });
            const usersInGroups = await User.find({ groups: { $in: msg.data.ids } });
            sendWsMessage(ws, 'recieve_users', { users: arrayToKeyed(await attachClientIdentityDevices(usersInGroups)) });
          } else {
            groups = await Group.find();
          }
          sendWsMessage(ws, 'recieve_groups', { groups: arrayToKeyed(groups) });
        }

      } catch (e) {
        console.error('[WS] Message handling error:', e);
      }
    });

    ws.on('error', (error: any) => {
      console.error('[WS] WebSocket error:', error);
      console.error('[WS] ERROR Stack:', error.stack);
    });

    ws.on('close', (code: number, reason: Buffer) => {
      console.log('[WS] DEBUG: Connection closing - code:', code, 'reason:', reason.toString());
      const connectorId = wsToConnectors.get(ws);
      if (connectorId) {
        console.log(`[WS] Connector disconnected: ${connectorId}`);
        logAudit('info', `connector:${connectorId}`, 'connector.disconnect', `Connector ${connectorId} disconnected`);
        delete connectorsToWs[connectorId];
        const networkId = connectorsToNetworks[connectorId];
        if (networkId && networksToConnectors[networkId]) {
          networksToConnectors[networkId] = networksToConnectors[networkId].filter(id => id !== connectorId);
        }
        delete connectorsToNetworks[connectorId];
      }
      const clientId = wsToClients.get(ws);
      if (clientId) {
        console.log(`[WS] Client disconnected: ${clientId}`);
        logAudit('info', `client:${clientId}`, 'client.disconnect', `Client ${clientId} disconnected`);
        delete clientsToWs[clientId];
      }
      console.log('[WS] DEBUG: Connection closed, total active connections:', wss.clients.size);
    });
  });

  // Start DB watches if mongoose is ready
  if (mongoose.connection.readyState === 1) {
    watchDbChangesForWebSocket();
  } else {
    mongoose.connection.once('open', () => {
      watchDbChangesForWebSocket();
    });
  }

  return wss;
}
