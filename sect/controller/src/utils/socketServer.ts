import { Server as SocketIOServer, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { ObjectId } from 'mongodb';
import { Resource } from '../models/resource';
import { Connector } from '../models/connector';
import { User } from '../models/user';
import * as policyStore from './policyStore';
import { Group } from '../models/group';
import { randomInt } from 'crypto';

// PUBLIC_KEY may be provided as PEM or base64-encoded PEM
function resolvePublicKey(): string {
  const raw = process.env.PUBLIC_KEY || '';
  if (!raw) return '';
  if (raw.includes('BEGIN PUBLIC KEY') || raw.includes('BEGIN RSA PUBLIC KEY')) return raw;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('ascii');
    if (decoded.includes('BEGIN PUBLIC KEY') || decoded.includes('BEGIN RSA PUBLIC KEY')) return decoded;
  } catch {}
  return raw;
}
const PUBLIC_KEY = resolvePublicKey();

// In-memory mappings
const connectorsToSockets: Record<string, string> = {};
const socketsToConnectors: Record<string, string> = {};
const networksToConnectors: Record<string, string[]> = {};
const connectorsToNetworks: Record<string, string> = {};
const clientsToSockets: Record<string, string> = {};
const socketsToClients: Record<string, string> = {};

// Helper to convert array to keyed object
function arrayToKeyed<T extends { _id: any }>(arr: T[]): Record<string, T> {
  const obj: Record<string, T> = {};
  for (const item of arr) {
    obj[item._id.toString()] = item;
  }
  return obj;
}

function watchDbChanges(io: SocketIOServer) {
  console.log('[SOCKET_DB_WATCH] Setting up database change streams...');
  const watchOpts = { fullDocumentBeforeChange: 'whenAvailable' as const };
  const resourceStream = mongoose.connection.collection('resources').watch([], watchOpts);
  const userStream = mongoose.connection.collection('users').watch([], watchOpts);
  const groupStream = mongoose.connection.collection('groups').watch([], watchOpts);
  // Policies are no longer in Mongo — they live in etcd and are watched separately below.

  // Admin-console live updates: browser dashboards join the 'dashboard' room
  // (see register_dashboard below) and get a lightweight ping per change so
  // pages can refetch. Separate from connector/client channels.
  const notifyDashboard = (collection: string) => {
    io.to('dashboard').emit('db_change', { collection });
  };

  // Also stream new audit-log entries to the dashboard (monitoring page).
  const auditLogStream = mongoose.connection.collection('auditlogs').watch([]);
  auditLogStream.on('change', (event: any) => {
    if (event.operationType === 'insert') {
      io.to('dashboard').emit('audit_log', event.fullDocument);
    }
  });
  // Connectors have no Mongo change stream handler here (CRUD is API-driven),
  // but the dashboard still wants pings for them.
  const connectorStream = mongoose.connection.collection('connectors').watch([]);
  connectorStream.on('change', () => notifyDashboard('connectors'));
  const networkStream = mongoose.connection.collection('networks').watch([]);
  networkStream.on('change', () => notifyDashboard('networks'));

  resourceStream.on('change', async (event: any) => {
    console.log('[SOCKETSERVER] Resource change event:', event.operationType);
    notifyDashboard('resources');
    if (event.operationType === 'update' || event.operationType === 'replace') {
      const updatedResource = await Resource.findById(event.documentKey._id);
      if (!updatedResource || !updatedResource._id) return;
      const connectorIds = networksToConnectors[updatedResource.networkId] || [];
      for (const connectorId of connectorIds) {
        const socketId = connectorsToSockets[connectorId];
        if (socketId) {
          io.to(socketId).emit('update_resource', { resource: arrayToKeyed([updatedResource]) });
        }
      }
      // Notify affected clients (users/groups with access to this resource)
      const policies = await policyStore.findByResourceIds([String(updatedResource._id)]);
      const userIds = new Set<string>();
      for (const p of policies) {
        if (p.type === 'user') p.ids.forEach((id: string) => userIds.add(id));
        else if (p.type === 'group') {
          const usersInGroup = await User.find({ groups: { $in: p.ids } }, { _id: 1 });
          usersInGroup.forEach(u => userIds.add(u._id.toString()));
        }
      }
      const resourceKeyed = arrayToKeyed([updatedResource]);
      for (const uid of userIds) {
        const sid = clientsToSockets[uid];
        if (sid) io.to(sid).emit('update_resource', { resource: resourceKeyed });
      }
    } else if (event.operationType === 'insert') {
      const insertedResource = event.fullDocument as any;
      if (!insertedResource || !insertedResource._id) return;
      const connectorIds = networksToConnectors[insertedResource.networkId] || [];
      for (const connectorId of connectorIds) {
        const socketId = connectorsToSockets[connectorId];
        if (socketId) {
          io.to(socketId).emit('insert_resource', { resource: arrayToKeyed([insertedResource]) });
        }
      }
    } else if (event.operationType === 'delete') {
      const resourceIdStr = String(event.documentKey._id);
      const deletedResource = event.fullDocumentBeforeChange as any;
      const networkId = deletedResource?.networkId ? String(deletedResource.networkId) : null;
      // Notify only connectors in this resource's network (legacy behavior)
      if (networkId) {
        const connectorIds = networksToConnectors[networkId] || [];
        for (const connectorId of connectorIds) {
          const socketId = connectorsToSockets[connectorId];
          if (socketId) {
            io.to(socketId).emit('delete_resource', { resource: resourceIdStr });
          }
        }
      }
      // Notify affected clients with delete_resources as array (legacy format)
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
        const sid = clientsToSockets[uid];
        if (sid) io.to(sid).emit('delete_resources', { resources: [resourceIdStr] });
      }
    }
  });

  userStream.on('change', async (event: any) => {
    console.log('[SOCKETSERVER] User change event:', event.operationType);
    notifyDashboard('users');
    if (event.operationType === 'insert' || event.operationType === 'update' || event.operationType === 'replace') {
      const user = event.fullDocument || await User.findById(event.documentKey._id);
      if (!user || typeof user !== 'object' || !('_id' in user)) return;
      const userIdStr = user._id.toString();
      // Notify only connectors that have this user in their policies (by resources in their network)
      const userPolicies = await policyStore.findByUser(userIdStr);
      const groupPolicies = await policyStore.findByGroup(user.groups || []);
      const allResourceIds = [...(userPolicies.flatMap(p => p.resourceIds || [])), ...(groupPolicies.flatMap(p => p.resourceIds || []))];
      const resources = await Resource.find({ _id: { $in: allResourceIds } }, { networkId: 1 });
      const networkIds = new Set(resources.map(r => String(r.networkId)));
      for (const nid of networkIds) {
        const connectorIds = networksToConnectors[nid] || [];
        for (const cid of connectorIds) {
          const sid = connectorsToSockets[cid];
          if (sid) io.to(sid).emit('update_user', { user: arrayToKeyed([user as { _id: any }]) });
        }
      }
      // Notify the specific client: update_status and on group change insert_resources/delete_resources
      const clientSocketId = clientsToSockets[userIdStr];
      if (clientSocketId) {
        const updatedFields = event.updateDescription?.updatedFields || {};
        if (updatedFields.status !== undefined) {
          io.to(clientSocketId).emit('update_status', { id: userIdStr, status: user.status });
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
          if (removed.length) io.to(clientSocketId).emit('delete_resources', { resources: removed });
          if (added.length) {
            const addedResources = await Resource.find({ _id: { $in: added } });
            const connectors = await Connector.find({ status: true });
            const connectorIps = connectors.map(c => c.ip);
            const resourcesWithIp = addedResources.map(r => {
              const obj = r.toObject();
              if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
              return obj;
            });
            io.to(clientSocketId).emit('insert_resources', { resources: resourcesWithIp });
          }
        }
      }
    } else if (event.operationType === 'delete') {
      const idStr = String(event.documentKey._id);
      // Notify affected network connectors (delete_user for connector to drop user from local state)
      const userPolicies = await policyStore.findByUser(idStr);
      const prevUser = event.fullDocumentBeforeChange as any;
      const groupPolicies = prevUser?.groups
        ? await policyStore.findByGroup(prevUser.groups)
        : [];
      const allResourceIds = [...(userPolicies.flatMap(p => p.resourceIds || [])), ...(groupPolicies.flatMap(p => p.resourceIds || []))];
      const resources = await Resource.find({ _id: { $in: allResourceIds } }, { networkId: 1 });
      const networkIds = new Set(resources.map(r => String(r.networkId)));
      for (const nid of networkIds) {
        const connectorIds = networksToConnectors[nid] || [];
        for (const cid of connectorIds) {
          const sid = connectorsToSockets[cid];
          if (sid) io.to(sid).emit('delete_user', { user: idStr });
        }
      }
      // Notify the client with legacy key 'id'
      const clientSocketId = clientsToSockets[idStr];
      if (clientSocketId) io.to(clientSocketId).emit('delete_user', { id: idStr });
    }
  });

  // ---- Policies live in etcd (authoritative + versioned). Watch the etcd policy keyspace
  //      instead of a Mongo change stream; a before-image cache reproduces the per-client
  //      resource deltas this legacy Socket.IO plane used to derive from the change stream.
  const policyCache = new Map<string, policyStore.Policy>();

  const getConnectorIdsForPolicy = async (resourceIds: any[]) => {
    const resources = await Resource.find({ _id: { $in: resourceIds } }, { networkId: 1 });
    const nids = new Set(resources.map(r => String(r.networkId)));
    const cids: string[] = [];
    for (const nid of nids) cids.push(...(networksToConnectors[nid] || []));
    return cids;
  };

  const handlePolicyPut = async (newPolicy: policyStore.Policy) => {
    const prevPolicy = policyCache.get(newPolicy._id);
    policyCache.set(newPolicy._id, newPolicy);

    if (!prevPolicy) {
      // INSERT
      const connectorIds = await getConnectorIdsForPolicy(newPolicy.resourceIds || []);
      for (const cid of [...new Set(connectorIds)]) {
        const sid = connectorsToSockets[cid];
        if (sid) io.to(sid).emit('insert_policy', { policy: arrayToKeyed([newPolicy]) });
      }
      let userIds: string[] = newPolicy.ids || [];
      if (newPolicy.type === 'group') {
        const usersInGroups = await User.find({ groups: { $in: newPolicy.ids || [] } }, { _id: 1 });
        userIds = [...userIds, ...usersInGroups.map(u => u._id.toString())];
      }
      const resources = await Resource.find({ _id: { $in: newPolicy.resourceIds || [] } });
      const connectors = await Connector.find({ status: true });
      const connectorIps = connectors.map(c => c.ip);
      const resourcesWithIp = resources.map(r => {
        const obj = r.toObject();
        if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
        return obj;
      });
      for (const uid of [...new Set(userIds)]) {
        const sid = clientsToSockets[uid];
        if (sid) io.to(sid).emit('insert_resources', { resources: resourcesWithIp });
      }
      return;
    }

    // UPDATE
    const resourceIds = [...(newPolicy.resourceIds || []), ...(prevPolicy.resourceIds || [])];
    const connectorIds = await getConnectorIdsForPolicy(resourceIds);
    for (const cid of [...new Set(connectorIds)]) {
      const sid = connectorsToSockets[cid];
      if (sid) io.to(sid).emit('update_policy', { policy: arrayToKeyed([newPolicy]) });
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
    for (const uid of userIds) {
      const sid = clientsToSockets[uid];
      if (!sid) continue;
      const userPolicies = await policyStore.findByUser(uid);
      const userGroups = (await User.findById(uid, { groups: 1 }))?.groups || [];
      const groupPolicies = await policyStore.findByGroup(userGroups);
      const currentResIds = new Set([
        ...userPolicies.flatMap(p => (p.resourceIds || []).map(String)),
        ...groupPolicies.flatMap(p => (p.resourceIds || []).map(String))
      ]);
      const toInsert = added.filter(id => currentResIds.has(id));
      const toDelete = removed.filter(id => !currentResIds.has(id));
      if (toDelete.length) io.to(sid).emit('delete_resources', { resources: toDelete });
      if (toInsert.length) {
        const addedResources = await Resource.find({ _id: { $in: toInsert } });
        const connectors = await Connector.find({ status: true });
        const connectorIps = connectors.map(c => c.ip);
        const resourcesWithIp = addedResources.map(r => {
          const obj = r.toObject();
          if (connectorIps.length) obj.connectorIp = connectorIps[randomInt(connectorIps.length)];
          return obj;
        });
        io.to(sid).emit('insert_resources', { resources: resourcesWithIp });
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
      const sid = connectorsToSockets[cid];
      if (sid) io.to(sid).emit('delete_policy', { policy: id });
    }
    const resourceIdsStr = resourceIds.map(String);
    let userIds: string[] = deletedPolicy.ids || [];
    if (deletedPolicy.type === 'group') {
      const usersInGroups = await User.find({ groups: { $in: deletedPolicy.ids || [] } }, { _id: 1 });
      userIds = [...userIds, ...usersInGroups.map(u => u._id.toString())];
    }
    for (const uid of [...new Set(userIds)]) {
      const sid = clientsToSockets[uid];
      if (!sid) continue;
      const userPolicies = await policyStore.findByUser(uid);
      const userGroups = (await User.findById(uid, { groups: 1 }))?.groups || [];
      const groupPolicies = await policyStore.findByGroup(userGroups);
      const stillHas = new Set([
        ...userPolicies.flatMap(p => (p.resourceIds || []).map(String)),
        ...groupPolicies.flatMap(p => (p.resourceIds || []).map(String))
      ]);
      const removed = resourceIdsStr.filter((rid: string) => !stillHas.has(rid));
      if (removed.length) io.to(sid).emit('delete_resources', { resources: removed });
    }
  };

  (async () => {
    try {
      for (const p of await policyStore.getAll()) policyCache.set(p._id, p);
      console.log(`[SOCKET_DB_WATCH] Seeded policy cache from etcd: ${policyCache.size} policies`);
    } catch (e) {
      console.error('[SOCKET_DB_WATCH] Failed to seed policy cache from etcd:', e);
    }
    try {
      await policyStore.watch((e) => {
        if (e.type === 'put' && e.policy) {
          handlePolicyPut(e.policy).catch(err => console.error('[SOCKETSERVER] policy put handler error:', err));
        } else if (e.type === 'delete') {
          handlePolicyDelete(e.id).catch(err => console.error('[SOCKETSERVER] policy delete handler error:', err));
        }
      });
      console.log('[SOCKET_DB_WATCH] etcd policy watch active');
    } catch (e) {
      console.error('[SOCKET_DB_WATCH] Failed to start etcd policy watch:', e);
    }
  })();

  groupStream.on('change', async (event) => {
    console.log('[SOCKETSERVER] Group change event:', event);
    notifyDashboard('groups');
    if (event.operationType === 'insert') {
      const insertedGroup = event.fullDocument as { _id: any };
      if (!insertedGroup || !insertedGroup._id) return;
      for (const clientId in clientsToSockets) {
        const socketId = clientsToSockets[clientId];
        if (socketId) {
          io.to(socketId).emit('insert_group', { group: arrayToKeyed([insertedGroup]) });
        }
      }
    } else if (event.operationType === 'update' || event.operationType === 'replace') {
      const updatedGroup = await Group.findById(event.documentKey._id);
      if (!updatedGroup || !updatedGroup._id) return;
      for (const clientId in clientsToSockets) {
        const socketId = clientsToSockets[clientId];
        if (socketId) {
          io.to(socketId).emit('update_group', { group: arrayToKeyed([updatedGroup]) });
        }
      }
    } else if (event.operationType === 'delete') {
      for (const clientId in clientsToSockets) {
        const socketId = clientsToSockets[clientId];
        if (socketId) {
          io.to(socketId).emit('delete_group', { groupId: event.documentKey._id });
        }
      }
    }
  });
  console.log('[SOCKET_DB_WATCH] Database change streams are now active.');
}

export function init(io: SocketIOServer) {
  console.log('[SOCKET_INIT] Initializing main socket connection handler.');
  io.on('connection', (socket: Socket) => {
    console.log('Socket.IO client connected:', socket.id);

    // Admin-console dashboard registration (read-only live updates).
    // Verifies a short-lived RS256 token minted by /api/socket-token for
    // authenticated console users, then joins the 'dashboard' room. Additive:
    // does not touch connector/client registration or their events.
    socket.on('register_dashboard', (data: any) => {
      try {
        const token = data?.token;
        if (!token) return;
        const claims = jwt.verify(token, PUBLIC_KEY, { algorithms: ['RS256'] }) as any;
        if (claims?.scope !== 'dashboard') return;
        socket.join('dashboard');
        socket.emit('dashboard_registered', {});
        console.log(`[SOCKETSERVER] Dashboard socket ${socket.id} joined (role ${claims.role})`);
      } catch (e) {
        console.error('[SOCKETSERVER] Dashboard registration failed:', e);
      }
    });

    // T1b/T10 hardening: register_connector/register_client/get_resources_client/get_users/
    // get_groups used to let a real connector or client register over this legacy Socket.IO
    // plane instead of the WS server on :3001. That path never checked an Ed25519 identity
    // key (no register_device-equivalent) and never received a live revoke_device/
    // step_up_device push from api/ai-decision — a device using it would completely bypass
    // T1b/T10 pairing and CTE enforcement. Neither the real Rust connector nor client has
    // ever spoken Socket.IO (both use ws://.../3001/ws), so removing these handlers changes
    // no real traffic; it just closes a bypass surface that was live code. Only
    // register_dashboard (browser admin console, read-only) remains on this plane.
    //
    // connectorsToSockets/clientsToSockets (and the maps derived from them) are left in place
    // for watchDbChanges below: with no handler ever populating them now, every lookup against
    // them is a permanent no-op — harmless, not a second bypass.

    socket.on('disconnect', () => {
      console.log('Socket.IO client disconnected:', socket.id);
    });
  });

  console.log('[SOCKET_INIT] Checking Mongoose connection state...');
  // Only start watching DB changes after mongoose connection is open
  if (mongoose.connection.readyState === 1) {
    console.log('[SOCKET_INIT] Mongoose connection is already open. Starting DB watch.');
    watchDbChanges(io);
  } else {
    console.log('[SOCKET_INIT] Mongoose connection not open yet. Setting up "open" event listener.');
    mongoose.connection.once('open', () => {
      console.log('[SOCKET_INIT] Mongoose "open" event received. Starting DB watch.');
      watchDbChanges(io);
    });
  }
} 
