/**
 * Integration test for the etcd-backed policy store.
 * Requires a real etcd reachable at ETCD_ENDPOINTS (default http://127.0.0.1:2379).
 * Run AFTER `npm run build:server` (compiles TS -> dist/).
 *
 *   node tests/policyStore.itest.cjs
 *
 * Exit code 0 = all checks passed, 1 = a check failed / error.
 */
const path = require('path');

// dist layout from tsconfig.server.json (rootDir inferred at controller/): dist/src/utils/...
let store;
for (const p of ['../dist/src/utils/policyStore.js', '../dist/utils/policyStore.js']) {
  try { store = require(path.join(__dirname, p)); break; } catch (e) { /* try next */ }
}
if (!store) {
  console.error('FATAL: could not load compiled policyStore.js from dist/. Did you run `npm run build:server`?');
  process.exit(1);
}

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(getLen, n, timeoutMs = 4000) {
  const start = Date.now();
  while (getLen() < n && Date.now() - start < timeoutMs) await sleep(50);
}

(async () => {
  console.log(`etcd endpoint: ${process.env.ETCD_ENDPOINTS || 'http://127.0.0.1:2379'}`);
  try {
    await store.clearAll();

    // 1) create -> returns numeric version; key is readable back
    console.log('\n[1] create / get / versioning');
    const p1 = await store.create({ name: 'p1', type: 'user', ids: ['alice@x.com'], resourceIds: ['r1', 'r2'] });
    check('create returns _id', typeof p1._id === 'string' && p1._id.length > 0);
    check('create returns numeric version', Number.isFinite(p1.version), String(p1.version));
    const got = await store.get(p1._id);
    check('get returns the policy', got && got.name === 'p1' && got.ids[0] === 'alice@x.com');
    check('get version matches create version', got && got.version === p1.version, `${got && got.version} vs ${p1.version}`);

    // 2) update -> version strictly increases; stale CAS rejected
    console.log('\n[2] update / CAS versioning');
    const v1 = p1.version;
    const upd = await store.update(p1._id, { resourceIds: ['r1', 'r2', 'r3'] });
    check('update returns higher version', upd.version > v1, `${upd.version} > ${v1}`);
    check('update persisted', (await store.get(p1._id)).resourceIds.length === 3);
    let staleRejected = false;
    try { await store.update(p1._id, { name: 'stale' }, v1); }
    catch (e) { staleRejected = e && e.name === 'StaleRevisionError'; }
    check('stale-revision CAS rejected', staleRejected);
    check('update missing policy returns null', (await store.update('deadbeef'.repeat(3), { name: 'x' })) === null);

    // 3) filters replacing the relational Policy.find queries
    console.log('\n[3] filters');
    const p2 = await store.create({ name: 'p2', type: 'group', ids: ['eng'], resourceIds: ['r2', 'r9'] });
    const p3 = await store.create({ name: 'p3', type: 'user', ids: ['bob@x.com'], resourceIds: ['r9'] });
    check('getAll returns 3', (await store.getAll()).length === 3);
    check('findByUser(alice)', (await store.findByUser('alice@x.com')).map(p => p._id).join() === p1._id);
    check('findByUser(bob)', (await store.findByUser('bob@x.com')).map(p => p._id).join() === p3._id);
    check('findByGroup(eng)', (await store.findByGroup(['eng'])).map(p => p._id).join() === p2._id);
    const byR9 = (await store.findByResourceIds(['r9'])).map(p => p._id).sort();
    check('findByResourceIds(r9) = p2,p3', byR9.join() === [p2._id, p3._id].sort().join());
    check('findByResourceIds(r9, user) = p3', (await store.findByResourceIds(['r9'], 'user')).map(p => p._id).join() === p3._id);
    check('countByType(user) = 2', (await store.countByType('user')) === 2);
    check('countByType(group) = 1', (await store.countByType('group')) === 1);

    // 4) cascade pullValue (user/group/resource deletion)
    console.log('\n[4] pullValue cascade');
    const mod = await store.pullValue('resourceIds', 'r9');
    check('pullValue modified 2 policies', mod === 2, String(mod));
    check('r9 removed from p2', !(await store.get(p2._id)).resourceIds.includes('r9'));
    check('r9 removed from p3', !(await store.get(p3._id)).resourceIds.includes('r9'));
    await store.pullValue('ids', 'eng', 'group');
    check('eng removed from group policy', (await store.get(p2._id)).ids.length === 0);

    // 5) delete -> gone
    console.log('\n[5] delete');
    check('remove returns true', (await store.remove(p3._id)) === true);
    check('get after delete is null', (await store.get(p3._id)) === null);
    check('remove missing returns false', (await store.remove('cafe'.repeat(6)) ) === false);

    // 6) live watch -> ordered events with increasing revisions
    console.log('\n[6] live watch ordering');
    await store.clearAll();
    const liveEvents = [];
    const liveWatcher = await store.watch((e) => liveEvents.push(e));
    await sleep(200); // let watch establish
    const a = await store.create({ name: 'wa', type: 'user', ids: [], resourceIds: [] });
    const b = await store.create({ name: 'wb', type: 'user', ids: [], resourceIds: [] });
    await store.update(a._id, { name: 'wa2' });
    await store.remove(b._id);
    await waitFor(() => liveEvents.length, 4);
    check('received >=4 live events', liveEvents.length >= 4, `got ${liveEvents.length}`);
    const revs = liveEvents.map(e => e.version);
    check('event revisions strictly increasing', revs.every((v, i) => i === 0 || v > revs[i - 1]), revs.join(','));
    const types = liveEvents.map(e => e.type);
    check('saw put events and a delete', types.includes('put') && types.includes('delete'), types.join(','));
    await liveWatcher.cancel();

    // 7) RESUME: a consumer that stored its last revision misses nothing (freshness+consistency)
    console.log('\n[7] resumable watch (no gaps)');
    await store.clearAll();
    const base = await store.currentRevision();
    const c1 = await store.create({ name: 'rc1', type: 'user', ids: [], resourceIds: [] });
    const c2 = await store.create({ name: 'rc2', type: 'user', ids: [], resourceIds: [] });
    const c3 = await store.create({ name: 'rc3', type: 'user', ids: [], resourceIds: [] });
    // New watcher created AFTER the changes, resuming from base+1 -> must replay all 3.
    const replay = [];
    const resumeWatcher = await store.watch((e) => replay.push(e), base + 1);
    await waitFor(() => replay.length, 3);
    check('resume replayed exactly the 3 missed events', replay.length === 3, `got ${replay.length}`);
    const replayIds = replay.map(e => e.id);
    check('resume replayed correct ids in order', replayIds.join() === [c1._id, c2._id, c3._id].join(), replayIds.join());
    const replayRevs = replay.map(e => e.version);
    check('resume revisions all > base and increasing',
      replayRevs.every((v, i) => v > base && (i === 0 || v > replayRevs[i - 1])), `base=${base} revs=${replayRevs.join(',')}`);
    await resumeWatcher.cancel();

    await store.clearAll();
  } catch (err) {
    console.error('\nUNEXPECTED ERROR:', err);
    failed++;
  } finally {
    await store.closeClient();
  }

  console.log(`\n==== RESULT: ${passed} passed, ${failed} failed ====`);
  process.exit(failed === 0 ? 0 : 1);
})();
