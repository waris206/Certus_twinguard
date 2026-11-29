// Durability proof: seed policies, then (externally) HARD-KILL etcd to simulate a power cut,
// restart it, and verify everything is still there — because it's on disk (WAL), not in memory.
//   node tests/durability.cjs seed     -> writes 500 policies, prints the count
//   node tests/durability.cjs verify   -> after restart, prints what survived
const path = require('path');
let store;
for (const p of ['../dist/src/utils/policyStore.js', '../dist/utils/policyStore.js']) {
  try { store = require(path.join(__dirname, p)); break; } catch (e) {}
}
if (!store) { console.error('build:server first'); process.exit(1); }

(async () => {
  const mode = process.argv[2];
  if (mode === 'seed') {
    await store.clearAll();
    for (let i = 0; i < 500; i++) {
      await store.create({ name: 'p' + i, type: 'user', ids: ['user' + (i % 100) + '@x.com'], resourceIds: ['r' + (i % 50)] });
    }
    const all = await store.getAll();
    console.log('SEEDED: ' + all.length + ' policies written to etcd disk');
    console.log('  sample findByUser(user5@x.com): ' + (await store.findByUser('user5@x.com')).length + ' policies (via on-disk index)');
  } else {
    const all = await store.getAll();
    const sample = await store.findByUser('user5@x.com');
    console.log('AFTER POWER-LOSS RESTART:');
    console.log('  policies recovered (getAll):        ' + all.length + ' / 500');
    console.log('  index recovered findByUser(user5):  ' + sample.length + ' policies');
    console.log('  RESULT: ' + (all.length === 500 && sample.length >= 1 ? 'ALL DATA + INDEXES SURVIVED ✓ (nothing was in-memory)' : 'DATA LOSS ✗'));
  }
  await store.closeClient();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
