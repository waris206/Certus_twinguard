/**
 * Head-to-head policy-store benchmark: MongoDB-only vs etcd.
 * Mirrors the real policy operations:
 *   A) write a policy            (admin change)        -> throughput + latency
 *   B) findByUser filtered read  (agent connect/fanout) -> latency at P policies
 *   C) concurrent change-subscribers (change streams vs watchers) ramped until one
 *      backend FAILS (Mongo pool exhaustion) -> scalability + fan-out latency
 *
 * Requires a Mongo replica set (change streams) + etcd, both reachable.
 *   MONGO_URI (default mongodb://127.0.0.1:27017/benchdb?directConnection=true)
 *   ETCD_ENDPOINTS (default http://127.0.0.1:2379)
 *   MONGO_POOL (default 100)  -- the connection ceiling we push past in test C
 *
 *   node tests/bench.cjs
 */
const { MongoClient } = require('mongodb');
const { Etcd3 } = require('etcd3');
const crypto = require('crypto');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/benchdb?directConnection=true';
const ETCD_ENDPOINTS = (process.env.ETCD_ENDPOINTS || 'http://127.0.0.1:2379').split(',');
const MONGO_POOL = parseInt(process.env.MONGO_POOL || '100', 10);
const PREFIX = '/policies/';

const now = () => Number(process.hrtime.bigint()) / 1e6; // ms
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN; };
const f = (n) => (Number.isFinite(n) ? n.toFixed(2) : 'n/a');
const id24 = () => crypto.randomBytes(12).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function mkPolicy(i) {
  return { _id: id24(), name: 'p' + i, description: '', type: i % 3 === 0 ? 'group' : 'user',
    ids: ['user' + (i % 200) + '@x.com'], resourceIds: ['r' + (i % 50), 'r' + ((i + 1) % 50)] };
}
async function runPool(items, worker, concurrency) {
  let idx = 0; const lat = [];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (idx < items.length) { const i = items[idx++]; const t = now(); await worker(i); lat.push(now() - t); }
  }));
  return lat;
}

const R = {}; // results

async function main() {
  console.log(`MONGO_URI=${MONGO_URI}\nETCD=${ETCD_ENDPOINTS}\nMONGO_POOL=${MONGO_POOL}\n`);
  const mongo = new MongoClient(MONGO_URI, {
    maxPoolSize: MONGO_POOL, minPoolSize: 0,
    serverSelectionTimeoutMS: 5000, waitQueueTimeoutMS: 5000, connectTimeoutMS: 5000,
  });
  await mongo.connect();
  const coll = mongo.db().collection('policies');
  await coll.deleteMany({});
  await coll.createIndex({ ids: 1, type: 1 });
  const etcd = new Etcd3({ hosts: ETCD_ENDPOINTS });
  await etcd.delete().prefix(PREFIX).exec();

  // ---------------- Test A: write throughput + latency (concurrency 50) -------------
  const WN = 2000, WC = 50;
  console.log(`[A] write ${WN} policies @concurrency ${WC}`);
  {
    const items = Array.from({ length: WN }, (_, i) => mkPolicy(i));
    let t = now();
    const ml = await runPool(items, (p) => coll.insertOne({ ...p }), WC);
    const mongoSec = (now() - t) / 1000;
    t = now();
    const el = await runPool(items, (p) => etcd.put(PREFIX + p._id).value(JSON.stringify(p)), WC);
    const etcdSec = (now() - t) / 1000;
    R.write = {
      mongo: { ops: (WN / mongoSec), p50: pct(ml, 50), p95: pct(ml, 95), p99: pct(ml, 99) },
      etcd: { ops: (WN / etcdSec), p50: pct(el, 50), p95: pct(el, 95), p99: pct(el, 99) },
    };
  }

  // ---------------- Test B: findByUser filtered read latency at P policies ----------
  // (Mongo: indexed find; etcd: getAll prefix + filter in JS = what policyStore does)
  const RN = 1000;
  const P = await coll.countDocuments();
  console.log(`[B] ${RN} filtered reads over ${P} policies`);
  {
    const users = Array.from({ length: RN }, () => 'user' + Math.floor(Math.random() * 200) + '@x.com');
    let l = [];
    for (const u of users) { const t = now(); await coll.find({ ids: u, type: 'user' }).toArray(); l.push(now() - t); }
    const mongoRead = { p50: pct(l, 50), p95: pct(l, 95), p99: pct(l, 99) };
    l = [];
    for (const u of users) {
      const t = now();
      const all = await etcd.getAll().prefix(PREFIX).exec();
      (all.kvs || []).map(kv => JSON.parse(kv.value.toString())).filter(p => p.type === 'user' && p.ids.includes(u));
      l.push(now() - t);
    }
    const etcdRead = { p50: pct(l, 50), p95: pct(l, 95), p99: pct(l, 99) };
    R.read = { P, mongo: mongoRead, etcd: etcdRead };
  }

  // ---------------- Test C: concurrent subscribers -> fan-out + FAILURE point -------
  const STEPS = [25, 50, 100, 200, 400, 800];
  const FANOUT_TIMEOUT = 12000;
  console.log(`[C] ramp concurrent subscribers ${STEPS.join(',')} (Mongo pool=${MONGO_POOL})`);
  R.scale = { steps: [], mongoFailAt: null, etcdFailAt: null };

  for (const count of STEPS) {
    const row = { count, mongo: null, etcd: null };

    // ----- Mongo change streams -----
    if (R.scale.mongoFailAt === null) {
      const streams = []; let opened = 0;
      try {
        for (let i = 0; i < count; i++) { const cs = coll.watch([], { fullDocument: 'updateLookup' }); streams.push(cs); opened++; }
        let received = 0; const lat = []; const t0 = { v: 0 };
        const done = new Promise((resolve) => {
          for (const cs of streams) {
            cs.on('change', () => { lat.push(now() - t0.v); if (++received >= count) resolve('ok'); });
            cs.on('error', () => { /* count as miss */ });
          }
          setTimeout(() => resolve('timeout'), FANOUT_TIMEOUT);
        });
        await sleep(800); // let cursors establish
        t0.v = now();
        await coll.insertOne(mkPolicy(900000 + count));
        const res = await done;
        row.mongo = res === 'ok'
          ? { ok: true, opened, fanoutP95: pct(lat, 95), fanoutMax: pct(lat, 100), received }
          : { ok: false, opened, received, reason: `timeout (${received}/${count} got the change in ${FANOUT_TIMEOUT}ms)` };
        if (!row.mongo.ok) R.scale.mongoFailAt = count;
      } catch (e) {
        row.mongo = { ok: false, opened, reason: (e.message || String(e)).slice(0, 90) };
        R.scale.mongoFailAt = count;
      } finally {
        await Promise.allSettled(streams.map(s => s.close()));
      }
    }

    // ----- etcd watchers -----
    if (R.scale.etcdFailAt === null) {
      const watchers = []; let opened = 0;
      try {
        for (let i = 0; i < count; i++) { watchers.push(await etcd.watch().prefix(PREFIX).create()); opened++; }
        let received = 0; const lat = []; const t0 = { v: 0 };
        const done = new Promise((resolve) => {
          for (const w of watchers) {
            w.on('put', () => { lat.push(now() - t0.v); if (++received >= count) resolve('ok'); });
          }
          setTimeout(() => resolve('timeout'), FANOUT_TIMEOUT);
        });
        await sleep(300);
        t0.v = now();
        await etcd.put(PREFIX + id24()).value(JSON.stringify(mkPolicy(800000 + count)));
        const res = await done;
        row.etcd = res === 'ok'
          ? { ok: true, opened, fanoutP95: pct(lat, 95), fanoutMax: pct(lat, 100), received }
          : { ok: false, opened, received, reason: `timeout (${received}/${count})` };
        if (!row.etcd.ok) R.scale.etcdFailAt = count;
      } catch (e) {
        row.etcd = { ok: false, opened, reason: (e.message || String(e)).slice(0, 90) };
        R.scale.etcdFailAt = count;
      } finally {
        await Promise.allSettled(watchers.map(w => w.cancel()));
      }
    }

    const ms = row.mongo, es = row.etcd;
    console.log(`  count=${count}  mongo=${ms ? (ms.ok ? 'OK p95=' + f(ms.fanoutP95) + 'ms' : 'FAIL ' + ms.reason) : 'skipped'}` +
      `  |  etcd=${es ? (es.ok ? 'OK p95=' + f(es.fanoutP95) + 'ms' : 'FAIL ' + es.reason) : 'skipped'}`);
    R.scale.steps.push(row);
    if (R.scale.mongoFailAt && R.scale.etcdFailAt) break;
  }

  // ---------------- Report --------------------------------------------------------
  console.log('\n================ RESULTS ================');
  console.log('\n[A] WRITE  (2000 ops, concurrency 50)');
  console.log(`  Mongo : ${f(R.write.mongo.ops)} ops/s | p50 ${f(R.write.mongo.p50)}ms p95 ${f(R.write.mongo.p95)}ms p99 ${f(R.write.mongo.p99)}ms`);
  console.log(`  etcd  : ${f(R.write.etcd.ops)} ops/s | p50 ${f(R.write.etcd.p50)}ms p95 ${f(R.write.etcd.p95)}ms p99 ${f(R.write.etcd.p99)}ms`);
  console.log(`\n[B] FILTERED READ findByUser (1000 reads over ${R.read.P} policies)`);
  console.log(`  Mongo (indexed) : p50 ${f(R.read.mongo.p50)}ms p95 ${f(R.read.mongo.p95)}ms p99 ${f(R.read.mongo.p99)}ms`);
  console.log(`  etcd (getAll+filter) : p50 ${f(R.read.etcd.p50)}ms p95 ${f(R.read.etcd.p95)}ms p99 ${f(R.read.etcd.p99)}ms`);
  console.log(`\n[C] SUBSCRIBER SCALABILITY (Mongo pool=${MONGO_POOL})`);
  console.log(`  Mongo first FAILURE at: ${R.scale.mongoFailAt ?? '> ' + STEPS[STEPS.length - 1] + ' (no failure in range)'}`);
  console.log(`  etcd  first FAILURE at: ${R.scale.etcdFailAt ?? '> ' + STEPS[STEPS.length - 1] + ' (no failure in range)'}`);
  console.log('\nJSON:' + JSON.stringify(R));

  await mongo.close();
  etcd.close();
  process.exit(0);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
