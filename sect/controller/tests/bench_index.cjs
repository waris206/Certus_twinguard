// Proves the etcd-only + atomic-secondary-index design:
//  - read latency: NEW prefix-scan index vs OLD getAll()+filter
//  - write cost (primary + index entries in one atomic txn)
//  - correctness (index results == getAll+filter results)
//  - consistency (an update atomically reconciles the indexes)
// Run after `npm run build:server`, against a live etcd (ETCD_ENDPOINTS).
const path = require('path');
let store;
for (const p of ['../dist/src/utils/policyStore.js', '../dist/utils/policyStore.js']) {
  try { store = require(path.join(__dirname, p)); break; } catch (e) {}
}
if (!store) { console.error('FATAL: build:server first (dist/.../policyStore.js missing)'); process.exit(1); }

const now = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))] : NaN; };
const f = (n) => Number.isFinite(n) ? n.toFixed(2) : 'n/a';

(async () => {
  const P = 2000, USERS = 200, R = 500;
  console.log(`etcd: ${process.env.ETCD_ENDPOINTS || 'http://127.0.0.1:2379'}`);
  console.log(`Seeding ${P} policies (etcd-only; primary + atomic secondary indexes)...`);
  await store.clearAll();

  async function pool(items, worker, c) {
    let idx = 0;
    await Promise.all(Array.from({ length: c }, async () => {
      while (idx < items.length) { const i = items[idx++]; await worker(i); }
    }));
  }
  const items = Array.from({ length: P }, (_, i) => i);
  // SEQUENTIAL (worst case: one write at a time)
  let t = now();
  for (let i = 0; i < 300; i++) {
    const user = 'user' + (i % USERS) + '@x.com';
    await store.create({ _id: undefined, name: 'pseq' + i, type: 'user', ids: [user], resourceIds: ['r' + (i % 50)] });
  }
  const seqOps = 300 / ((now() - t) / 1000);
  await store.clearAll();
  // CONCURRENT (realistic: many writers in flight, concurrency 50) — etcd batches commits
  t = now();
  await pool(items, async (i) => {
    const user = 'user' + (i % USERS) + '@x.com';
    await store.create({ name: 'p' + i, type: 'user', ids: [user], resourceIds: ['r' + (i % 50), 'r' + ((i + 1) % 50)] });
  }, 50);
  const wsec = (now() - t) / 1000;
  const writeOps = P / wsec;

  const sampleUsers = Array.from({ length: R }, () => 'user' + Math.floor(Math.random() * USERS) + '@x.com');

  // NEW: prefix-scan over /pidx/user/{email}/
  let lat = [];
  for (const u of sampleUsers) { const s = now(); await store.findByUser(u); lat.push(now() - s); }
  const nw = { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99) };

  // OLD: getAll + JS filter
  lat = [];
  for (const u of sampleUsers) { const s = now(); const all = await store.getAll(); all.filter(p => p.type === 'user' && p.ids.includes(u)); lat.push(now() - s); }
  const old = { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99) };

  // CORRECTNESS: index result set == getAll+filter set
  let ok = 0, bad = 0;
  for (const u of sampleUsers.slice(0, 50)) {
    const a = (await store.findByUser(u)).map(p => p._id).sort().join();
    const b = (await store.getAll()).filter(p => p.type === 'user' && p.ids.includes(u)).map(p => p._id).sort().join();
    if (a === b) ok++; else { bad++; if (bad <= 3) console.log('  MISMATCH for', u); }
  }

  // CONSISTENCY: update a policy's user, confirm index reconciled atomically
  const before = (await store.findByUser('user5@x.com')).length;
  const target = (await store.findByUser('user5@x.com'))[0];
  await store.update(target._id, { ids: ['userMOVED@x.com'] });
  const afterOldUser = (await store.findByUser('user5@x.com')).length;
  const afterNewUser = (await store.findByUser('userMOVED@x.com')).length;
  const consistent = afterOldUser === before - 1 && afterNewUser >= 1;

  console.log('\n================ RESULTS — etcd-only, ' + P + ' policies ================');
  console.log('[WRITE]  sequential (1 writer):        ' + f(seqOps) + ' ops/s  (worst case)');
  console.log('[WRITE]  concurrent (50 writers):      ' + f(writeOps) + ' ops/s  <- realistic; etcd batches commits');
  console.log('[READ]   findByUser  NEW prefix-scan index : p50 ' + f(nw.p50) + '  p95 ' + f(nw.p95) + '  p99 ' + f(nw.p99) + ' ms');
  console.log('[READ]   findByUser  OLD getAll()+filter   : p50 ' + f(old.p50) + '  p95 ' + f(old.p95) + '  p99 ' + f(old.p99) + ' ms');
  console.log('[READ]   speedup (p50): ' + f(old.p50 / nw.p50) + 'x faster, (p95): ' + f(old.p95 / nw.p95) + 'x faster');
  console.log('[CORRECT] index == getAll+filter for ' + ok + '/50 sampled users' + (bad ? '  (' + bad + ' MISMATCH!)' : ' ✓'));
  console.log('[CONSIST] atomic update reconciled indexes: ' + (consistent ? 'OK ✓' : 'FAIL'));

  await store.clearAll();
  await store.closeClient();
  process.exit((bad === 0 && consistent) ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
