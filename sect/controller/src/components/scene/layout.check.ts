// Self-check for layout.ts. Run from anywhere with:
//   npx esbuild layout.check.ts --bundle --platform=node --outfile=check.cjs && node check.cjs
import assert from 'node:assert';
import { layout } from './layout';
import type { SceneEdge, SceneNode } from './types';

const nodes: SceneNode[] = [{ id: 'con', kind: 'console', label: 'c' }];
const edges: SceneEdge[] = [];
for (let n = 0; n < 3; n++) {
  nodes.push({ id: `n${n}`, kind: 'network', label: 'n' });
  nodes.push({ id: `g${n}`, kind: 'connector', label: 'g', enabled: n !== 2 });
  edges.push({ from: `n${n}`, to: `g${n}`, live: true }, { from: 'con', to: `g${n}`, live: true });
  for (let r = 0; r < 4 + n * 2; r++) {
    nodes.push({ id: `r${n}.${r}`, kind: 'resource', label: 'r' });
    edges.push({ from: `g${n}`, to: `r${n}.${r}`, live: r % 3 !== 0 });
  }
}

const a = layout(nodes, edges);
assert.deepStrictEqual(a, layout(nodes, edges), 'same data, same picture');

const houses = [...a.districts.flatMap((d) => d.clusters.flatMap((c) => c.houses)), ...a.decor];
assert.strictEqual(houses.filter((h) => h.node).length, 4 + 6 + 8, 'every resource placed');
for (let i = 0; i < houses.length; i++)
  for (let j = i + 1; j < houses.length; j++)
    assert(Math.hypot(houses[i].x - houses[j].x, houses[i].z - houses[j].z) > 1.9, `houses ${i},${j} overlap`);
for (let i = 0; i < a.districts.length; i++)
  for (let j = i + 1; j < a.districts.length; j++) {
    const p = a.districts[i], q = a.districts[j];
    assert(Math.hypot(p.x - q.x, p.z - q.z) > p.r + q.r, 'districts overlap');
  }
assert(a.districts[2].clusters[0].houses.every((h) => !h.live), 'disabled gateway: nothing live');

const empty = layout([], []);
assert.strictEqual(empty.districts.length, 0);
const one = layout(
  [{ id: 'g', kind: 'connector', label: 'g' }, { id: 'r', kind: 'resource', label: 'r' }],
  [{ from: 'g', to: 'r', live: true }],
);
assert.strictEqual(one.districts.length, 1);
assert(one.districts[0].clusters[0].houses.some((h) => h.node?.id === 'r' && h.live));
console.log('layout ok', houses.length, 'houses', a.trees.length, 'trees');
