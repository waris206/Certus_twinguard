/**
 * policyStore — etcd-backed authoritative store for POLICIES.
 *
 * Design (security + scale):
 *  - Primary key  /policies/{id}                 -> policy JSON   (source of truth + watch + getAll)
 *  - Secondary indexes (denormalized copies), written ATOMICALLY with the primary in ONE etcd txn:
 *        /pidx/user/{email}/{id}       (type=user policies, one per email in ids)
 *        /pidx/group/{group}/{id}      (type=group policies, one per group in ids)
 *        /pidx/resource/{rid}/{id}     (one per resourceId)
 *
 *  Reads (findByUser/Group/ResourceIds) are now etcd PREFIX scans over the index — they return
 *  only the matching policies (O(result), not O(all)) instead of getAll()+filter.
 *
 *  SECURITY-CRITICAL: the primary and ALL its index entries are mutated in ONE etcd transaction,
 *  so they can never diverge (no "split-brain inside etcd"). Since every put in a txn shares the
 *  same revision, an index copy's mod_revision == the policy's version.
 */
import { Etcd3, Watcher } from 'etcd3';
import { randomBytes } from 'crypto';

export interface Policy {
  _id: string;
  name: string;
  description?: string;
  type: string; // "user" | "group"
  ids: string[];
  resourceIds: string[];
  /** etcd mod_revision of this policy key — the policy version. Not persisted in the value. */
  version?: number;
}

export type PolicyEventType = 'put' | 'delete';
export interface PolicyEvent {
  type: PolicyEventType;
  id: string;
  policy?: Policy;
  version: number;
}

const PREFIX = '/policies/';
const IDX = '/pidx/';
const keyFor = (id: string) => `${PREFIX}${id}`;
const idFromKey = (key: string) => (key.startsWith(PREFIX) ? key.slice(PREFIX.length) : key);
/** Protect a dynamic key segment so a stray '/' can't break prefix boundaries. */
const enc = (s: string) => encodeURIComponent(String(s));

function newId(): string {
  return randomBytes(12).toString('hex');
}

let client: Etcd3 | null = null;
export function getClient(): Etcd3 {
  if (!client) {
    const hosts = (process.env.ETCD_ENDPOINTS || 'http://127.0.0.1:2379')
      .split(',').map((h) => h.trim()).filter(Boolean);
    client = new Etcd3({ hosts });
  }
  return client;
}

function kvToPolicy(value: Buffer | string, modRevision: string | number): Policy | null {
  try {
    const raw = typeof value === 'string' ? value : value.toString('utf8');
    if (!raw) return null;
    const obj = JSON.parse(raw) as Policy;
    obj.version = Number(modRevision);
    return obj;
  } catch {
    return null;
  }
}

/** Persisted JSON for a policy (version is derived from etcd, never stored in the value). */
function serialize(p: Policy): string {
  const { version, ...rest } = p;
  return JSON.stringify(rest);
}

/** All secondary-index keys that should exist for a policy, given its type/ids/resourceIds. */
function indexKeysFor(p: Policy): string[] {
  const ks: string[] = [];
  if (p.type === 'user') for (const u of p.ids || []) ks.push(`${IDX}user/${enc(u)}/${p._id}`);
  else if (p.type === 'group') for (const g of p.ids || []) ks.push(`${IDX}group/${enc(g)}/${p._id}`);
  for (const r of p.resourceIds || []) ks.push(`${IDX}resource/${enc(r)}/${p._id}`);
  return ks;
}

export class StaleRevisionError extends Error {
  constructor() { super('policy was modified concurrently (stale revision)'); this.name = 'StaleRevisionError'; }
}

/** Create a policy + its index entries atomically (one txn). */
export async function create(input: Omit<Policy, '_id' | 'version'> & { _id?: string }): Promise<Policy> {
  const _id = input._id || newId();
  const policy: Policy = {
    _id,
    name: input.name,
    description: input.description || '',
    type: input.type,
    ids: input.ids || [],
    resourceIds: input.resourceIds || [],
  };
  const val = serialize(policy);
  const c = getClient();
  const ops = [c.put(keyFor(_id)).value(val), ...indexKeysFor(policy).map((k) => c.put(k).value(val))];
  const txn = await c.if(keyFor(_id), 'Create', '==', '0').then(...ops).commit();
  if (!txn.succeeded) throw new Error('policy id collision');
  policy.version = Number(txn.header.revision);
  return policy;
}

export async function get(id: string): Promise<Policy | null> {
  const res = await getClient().get(keyFor(id)).exec();
  const kv = res.kvs?.[0];
  if (!kv) return null;
  return kvToPolicy(kv.value as unknown as Buffer, kv.mod_revision);
}

export async function getAll(): Promise<Policy[]> {
  const res = await getClient().getAll().prefix(PREFIX).exec();
  const out: Policy[] = [];
  for (const kv of res.kvs || []) {
    const p = kvToPolicy(kv.value as unknown as Buffer, kv.mod_revision);
    if (p) out.push(p);
  }
  return out;
}

/**
 * Update via compare-and-swap on the current revision. Rewrites the primary AND reconciles the
 * index entries (re-puts current ones, deletes stale ones) — all in ONE atomic txn.
 */
export async function update(
  id: string,
  patch: Partial<Omit<Policy, '_id' | 'version'>>,
  expectedVersion?: number,
): Promise<Policy | null> {
  const current = await get(id);
  if (!current) return null;
  const expected = expectedVersion ?? current.version!;
  const merged: Policy = {
    _id: id,
    name: patch.name ?? current.name,
    description: patch.description ?? current.description ?? '',
    type: patch.type ?? current.type,
    ids: patch.ids ?? current.ids,
    resourceIds: patch.resourceIds ?? current.resourceIds,
  };
  const val = serialize(merged);
  const c = getClient();
  const oldIdx = new Set(indexKeysFor(current));
  const newIdx = indexKeysFor(merged);
  const newIdxSet = new Set(newIdx);
  const toDelete = [...oldIdx].filter((k) => !newIdxSet.has(k));
  const ops = [
    c.put(keyFor(id)).value(val),
    ...newIdx.map((k) => c.put(k).value(val)),
    ...toDelete.map((k) => c.delete().key(k)),
  ];
  const txn = await c.if(keyFor(id), 'Mod', '==', String(expected)).then(...ops).commit();
  if (!txn.succeeded) throw new StaleRevisionError();
  merged.version = Number(txn.header.revision);
  return merged;
}

/** Delete a policy + all its index entries atomically. */
export async function remove(id: string): Promise<boolean> {
  const current = await get(id);
  if (!current) return false;
  const c = getClient();
  const ops = [c.delete().key(keyFor(id)), ...indexKeysFor(current).map((k) => c.delete().key(k))];
  await c.if(keyFor(id), 'Version', '>', '0').then(...ops).commit();
  return true;
}

// ---- Prefix-scan reads (replace getAll()+filter) ---------------------------------------

async function scanIndex(prefix: string): Promise<Policy[]> {
  const res = await getClient().getAll().prefix(prefix).exec();
  const out: Policy[] = [];
  for (const kv of res.kvs || []) {
    const p = kvToPolicy(kv.value as unknown as Buffer, kv.mod_revision);
    if (p) out.push(p);
  }
  return out;
}

export async function findByUser(userId: string): Promise<Policy[]> {
  return scanIndex(`${IDX}user/${enc(userId)}/`);
}

export async function findByGroup(groupIds: string[]): Promise<Policy[]> {
  const out: Policy[] = [];
  const seen = new Set<string>();
  for (const g of groupIds) {
    for (const p of await scanIndex(`${IDX}group/${enc(g)}/`)) {
      if (!seen.has(p._id)) { seen.add(p._id); out.push(p); }
    }
  }
  return out;
}

export async function findByResourceIds(resourceIds: string[], type?: string): Promise<Policy[]> {
  const out: Policy[] = [];
  const seen = new Set<string>();
  for (const r of resourceIds) {
    for (const p of await scanIndex(`${IDX}resource/${enc(r)}/`)) {
      if (!seen.has(p._id) && (!type || p.type === type)) { seen.add(p._id); out.push(p); }
    }
  }
  return out;
}

export async function countByType(type: string): Promise<number> {
  return (await getAll()).filter((p) => p.type === type).length;
}

/**
 * Cascade: remove `value` from the array field of every policy referencing it (mirrors Mongo
 * updateMany($pull)). Finds affected policies via the index, then updates each (which reconciles
 * indexes atomically). Best-effort under concurrency.
 */
export async function pullValue(
  field: 'ids' | 'resourceIds',
  value: string,
  type?: string,
): Promise<number> {
  let affected: Policy[];
  if (field === 'resourceIds') {
    affected = await scanIndex(`${IDX}resource/${enc(value)}/`);
  } else {
    affected = [
      ...(type !== 'group' ? await scanIndex(`${IDX}user/${enc(value)}/`) : []),
      ...(type !== 'user' ? await scanIndex(`${IDX}group/${enc(value)}/`) : []),
    ];
  }
  let modified = 0;
  for (const p of affected) {
    if (type && p.type !== type) continue;
    const arr = ((p[field] as string[]) || []).map(String);
    if (!arr.includes(String(value))) continue;
    const next = arr.filter((v) => v !== String(value));
    try { await update(p._id, { [field]: next } as any); modified++; }
    catch (e) { if (!(e instanceof StaleRevisionError)) throw e; }
  }
  return modified;
}

// ---- Watch (on the PRIMARY keyspace only; index keys are internal) ----------------------

export async function watch(onEvent: (e: PolicyEvent) => void, fromRevision?: number): Promise<Watcher> {
  let builder = getClient().watch().prefix(PREFIX);
  if (fromRevision !== undefined) builder = builder.startRevision(String(fromRevision));
  const watcher = await builder.create();
  watcher.on('put', (kv: any) => {
    const id = idFromKey((kv.key as Buffer).toString('utf8'));
    const policy = kvToPolicy(kv.value as Buffer, kv.mod_revision);
    onEvent({ type: 'put', id, policy: policy || undefined, version: Number(kv.mod_revision) });
  });
  watcher.on('delete', (kv: any) => {
    const id = idFromKey((kv.key as Buffer).toString('utf8'));
    onEvent({ type: 'delete', id, version: Number(kv.mod_revision) });
  });
  return watcher;
}

export async function currentRevision(): Promise<number> {
  const res = await getClient().getAll().prefix(PREFIX).limit(1).exec();
  return Number(res.header.revision);
}

/** Test helper: delete every policy + index key. */
export async function clearAll(): Promise<void> {
  await getClient().delete().prefix(PREFIX).exec();
  await getClient().delete().prefix(IDX).exec();
}

export async function closeClient(): Promise<void> {
  if (client) { client.close(); client = null; }
}
