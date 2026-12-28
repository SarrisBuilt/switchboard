// Pins how branches sit in the session list (web/src/tree.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tree } from '../web/src/tree.ts';

const s = (id: string, over: Partial<{ branchOf: string | null; pinned: boolean; lastAt: number }> = {}) => ({ id, branchOf: null, pinned: false, lastAt: 0, ...over });
const shape = (xs: ReturnType<typeof s>[]) => tree(xs).map((x) => `${x.depth}:${x.s.id}`);

test('a branch sits under its parent, families go by their newest member, pinned first', () => {
  const xs = [s('old', { lastAt: 10 }), s('b', { branchOf: 'old', lastAt: 50 }), s('mid', { lastAt: 30 }), s('pin', { pinned: true, lastAt: 1 }), s('bb', { branchOf: 'b', lastAt: 40 }), s('b2', { branchOf: 'old', lastAt: 20 })];
  assert.deepEqual(shape(xs), ['0:pin', '0:old', '1:b', '2:bb', '1:b2', '0:mid']);
});

test('a branch whose parent is not in the list stands on its own', () => {
  assert.deepEqual(shape([s('b', { branchOf: 'gone' }), s('a', { lastAt: 5 })]), ['0:a', '0:b']);
});

test('a loop in the data shows every member once and ends', () => {
  const out = shape([s('x', { branchOf: 'y' }), s('y', { branchOf: 'x' }), s('self', { branchOf: 'self' })]);
  assert.deepEqual(out.map((x) => x.slice(2)).sort(), ['self', 'x', 'y']);
  assert.equal(out.find((x) => x.endsWith('self')), '0:self');
});
