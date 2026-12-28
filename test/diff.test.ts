// The rules inspector's line comparison (web/src/diff.ts): what counts as changed, what is folded away, and when it gives up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, type DiffLine } from '../web/src/diff.ts';

/** One line of text per line of the diff: " a", "+a", "-a", "~3" for a fold. */
const show = (lines: DiffLine[]) => lines.map((l) => (l.kind === 'fold' ? `~${l.count}` : `${{ same: ' ', ins: '+', del: '-' }[l.kind]}${l.text}`));
const rows = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `l${from + i}`);

test('the same text twice: nothing added or removed, folded once it is long', () => {
  assert.deepEqual(diffLines('', ''), { lines: [], added: 0, removed: 0, fallback: false });
  assert.deepEqual(diffLines('a\nb', 'a\nb'), { lines: [{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }], added: 0, removed: 0, fallback: false });
  const seven = rows(7).join('\n'), eight = rows(8).join('\n');
  assert.equal(diffLines(seven, seven).lines.length, 7, 'twice the context and one still shows whole');
  assert.deepEqual(diffLines(eight, eight), { lines: [{ kind: 'fold', count: 8 }], added: 0, removed: 0, fallback: false });
});

test('only added, and only removed', () => {
  assert.deepEqual(diffLines('', 'a\nb\n'), { lines: [{ kind: 'ins', text: 'a' }, { kind: 'ins', text: 'b' }], added: 2, removed: 0, fallback: false });
  assert.deepEqual(diffLines('a\nb\n', ''), { lines: [{ kind: 'del', text: 'a' }, { kind: 'del', text: 'b' }], added: 0, removed: 2, fallback: false });
  assert.deepEqual(show(diffLines('a\nc', 'a\nb\nc').lines), [' a', '+b', ' c']);
  assert.deepEqual(show(diffLines('a\na', 'a\na\na').lines), [' a', ' a', '+a'], 'the shared start and end never count a line twice');
  assert.deepEqual(show(diffLines('a\n\nb', 'a\nb').lines), [' a', '-', ' b'], 'an empty line is a line');
});

test('a change in the middle keeps its context, and the rest is folded with its count', () => {
  const before = rows(30), after = [...before]; after[9] = 'new'; after.splice(20, 1);
  const d = diffLines(before.join('\n'), after.join('\n'));
  assert.deepEqual(show(d.lines), ['~6', ' l7', ' l8', ' l9', '-l10', '+new', ' l11', ' l12', ' l13', '~4', ' l18', ' l19', ' l20', '-l21', ' l22', ' l23', ' l24', '~6']);
  assert.deepEqual([d.added, d.removed, d.fallback], [1, 2, false]);
  assert.deepEqual(show(diffLines(before.join('\n'), after.join('\n'), { context: 1 }).lines), ['~8', ' l9', '-l10', '+new', ' l11', '~8', ' l20', '-l21', ' l22', '~8']);
  assert.deepEqual(show(diffLines('a\nb\nc\nd', 'a\nx\nc\nd', { context: 0 }).lines), [' a', '-b', '+x', '~2']);
});

test('it finds the shortest way, and both texts can be read back from it', () => {
  const back = (lines: DiffLine[], drop: string) => lines.flatMap((l) => (l.kind === 'fold' || l.kind === drop ? [] : [l.text]));
  let seed = 7; const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  for (let round = 0; round < 200; round++) {
    const [a, b] = [0, 1].map(() => Array.from({ length: pick(12) }, () => 'abcd'[pick(4)]));
    const d = diffLines(a.join('\n'), b.join('\n'), { context: 99 });
    assert.deepEqual([back(d.lines, 'ins'), back(d.lines, 'del')], [a, b]);
    // The longest common subsequence, the plain way.
    const lcs = (i: number, j: number): number => (i === a.length || j === b.length ? 0 : a[i] === b[j] ? 1 + lcs(i + 1, j + 1) : Math.max(lcs(i + 1, j), lcs(i, j + 1)));
    const kept = lcs(0, 0);
    assert.deepEqual([d.removed, d.added], [a.length - kept, b.length - kept], `${a} / ${b}`);
  }
});

test('Windows line endings are no change, and nothing else of a line is touched', () => {
  assert.deepEqual(diffLines('a\r\nb\r\n', 'a\nb\n'), { lines: [{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }], added: 0, removed: 0, fallback: false });
  assert.deepEqual(show(diffLines('a\r\nb \r\n', 'a\n\tb\r\n').lines), [' a', '-b ', '+\tb']);
});

test('a small edit in a huge file is found exactly, whatever the limits say of the whole', () => {
  const before = rows(10_000), after = [...before]; after[4999] = 'x'; after[5000] = 'y';
  const d = diffLines(before.join('\n'), after.join('\n'));
  assert.deepEqual([d.added, d.removed, d.fallback], [2, 2, false]);
  assert.deepEqual(show(d.lines), ['~4996', ' l4997', ' l4998', ' l4999', '-l5000', '-l5001', '+x', '+y', ' l5002', ' l5003', ' l5004', '~4996']);
});

test('texts too different to line up are given back as counts, without the work', () => {
  const at = performance.now();
  assert.deepEqual(diffLines(rows(1000).join('\n'), rows(1000, 5000).join('\n')), { lines: [], added: 1000, removed: 1000, fallback: true }, 'too many cells');
  assert.deepEqual(diffLines('', rows(4001).join('\n')), { lines: [], added: 4001, removed: 0, fallback: true }, 'too many lines');
  assert.deepEqual(diffLines(rows(200_000).join('\n'), rows(200_000, 500_000).join('\n')).fallback, true);
  assert.ok(performance.now() - at < 2000, 'a table for the last one would be 160 GB');
  assert.deepEqual(diffLines('same\na\nb', 'same\nc', { maxCells: 1 }), { lines: [], added: 1, removed: 2, fallback: true }, 'only what differs is counted');
  assert.equal(diffLines('a\nb', 'c', { maxCells: 2, maxLines: 3 }).fallback, false, 'at the limit it still works');
});
