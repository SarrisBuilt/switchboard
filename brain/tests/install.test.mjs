// The installer (install.mjs), each time in a home folder of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activate, install } from '../install.mjs';

const BRAIN = resolve(import.meta.dirname, '..');
const RULES = ['ai-providers.md', 'concurrency-locks.md', 'db-tables.md', 'lean-code.md'];
const shipped = (f) => readFileSync(join(BRAIN, 'rules', f), 'utf8');
const sum = (s) => createHash('sha256').update(s).digest('hex');

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = join(dir, '.claude');
  return {
    dir, c, rules: join(c, 'rules'), ledger: join(c, 'switchboard-brain.added'), rule: (f) => join(c, 'rules', f),
    run: (...args) => spawnSync(process.execPath, [join(BRAIN, 'install.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8' }),
  };
}
/** Everything under a folder: name -> contents, or where a symlink points. */
const tree = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).sort().map((f) => { const p = join(dir, f), s = lstatSync(p); return [f, s.isFile() ? readFileSync(p, 'utf8') : s.isSymbolicLink() ? 'symlink' : 'folder']; }));

test('install adds the rules with their checksums and fills in the template; undo takes back exactly that', (t) => {
  const h = home(t);
  const r = h.run('Ada $& Co');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(h.rules).sort(), RULES);
  assert.deepEqual(readFileSync(h.ledger, 'utf8').trim().split('\n').sort(), RULES.map((f) => `${sum(shipped(f))}  ${f}`).sort());
  assert.equal(lstatSync(h.ledger).mode & 0o777, 0o600);
  const text = readFileSync(join(h.c, 'CLAUDE.switchboard-brain.md'), 'utf8');
  assert.ok(text.includes('The operator is Ada $& Co.') && text.split('\n').includes(`@${BRAIN}/fleet/constitution.md`) && !/<BRAIN_ROOT>|<OPERATOR>/.test(text));
  assert.deepEqual(readdirSync(h.c).filter((f) => f.endsWith('.tmp')), []);
  const record = readFileSync(h.ledger, 'utf8');
  assert.equal(h.run().status, 0);
  assert.equal(readFileSync(h.ledger, 'utf8'), record, 'a second install keeps the record');
  assert.equal(h.run('--undo').status, 0);
  assert.deepEqual([readdirSync(h.rules), existsSync(h.ledger)], [[], false]);
  assert.match(h.run('--undo').stdout, /nothing removed/);
});

test('activate makes the written rules the ones in use, and never takes the place of anything', (t) => {
  const noLinks = (code) => () => { throw Object.assign(new Error(code), { code }); };
  for (const link of [undefined, noLinks('EXDEV'), noLinks('EPERM')]) {
    const h = home(t), own = join(h.c, 'CLAUDE.md'), out = join(h.c, 'CLAUDE.switchboard-brain.md');
    install(h.dir, 'Ada');
    const text = readFileSync(out, 'utf8');
    // Something is there by now: a file, or a link, one that leads nowhere included. Both stay as they are.
    for (const put of [() => writeFileSync(own, 'mine'), () => symlinkSync(join(h.dir, 'nowhere'), own), () => { writeFileSync(join(h.dir, 'elsewhere'), 'mine'); symlinkSync(join(h.dir, 'elsewhere'), own); }]) {
      put();
      const before = tree(h.dir);
      assert.throws(() => activate(h.dir, link), { code: 'EEXIST' });
      assert.deepEqual(tree(h.dir), before);
      rmSync(own);
    }
    activate(h.dir, link);
    assert.deepEqual([readFileSync(own, 'utf8'), lstatSync(own).isFile(), existsSync(out)], [text, true, false]);
  }
  const h = home(t); install(h.dir, 'Ada');
  assert.throws(() => activate(h.dir, noLinks('EIO')), { code: 'EIO' }, 'any other fault is not worked around');
  assert.equal(existsSync(join(h.c, 'CLAUDE.md')), false);
});

test('files that were there before stay as they are, through install and undo, and CLAUDE.md is backed up', (t) => {
  const h = home(t);
  mkdirSync(h.rules, { recursive: true });
  writeFileSync(join(h.c, 'CLAUDE.md'), 'mine'); writeFileSync(h.rule('lean-code.md'), shipped('lean-code.md')); // the very same text, but not ours
  assert.equal(h.run().status, 0);
  assert.equal(readFileSync(join(h.c, 'CLAUDE.md'), 'utf8'), 'mine');
  assert.deepEqual(readdirSync(h.c).filter((f) => f.startsWith('CLAUDE.md.bak-')).map((f) => readFileSync(join(h.c, f), 'utf8')), ['mine']);
  assert.doesNotMatch(readFileSync(h.ledger, 'utf8'), /lean-code/);
  assert.equal(h.run('--undo').status, 0);
  assert.deepEqual(readdirSync(h.rules), ['lean-code.md']);
});

test('undo keeps and names a rule that was edited or replaced, and a record that was tampered with reaches nothing else', (t) => {
  const h = home(t), elsewhere = join(h.dir, 'elsewhere.md');
  assert.equal(h.run().status, 0);
  writeFileSync(h.rule('lean-code.md'), `${shipped('lean-code.md')}My own line.\n`);
  writeFileSync(elsewhere, shipped('db-tables.md')); rmSync(h.rule('db-tables.md')); symlinkSync(elsewhere, h.rule('db-tables.md')); // the same bytes behind a symlink
  writeFileSync(join(h.c, 'keep.md'), 'x'); writeFileSync(h.rule('mine.md'), 'x');
  writeFileSync(h.ledger, `${readFileSync(h.ledger, 'utf8')}${sum('x')}  ../keep.md\n${sum('x')}  mine.md\nmine.md\n`);
  const r = h.run('--undo');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Kept .*lean-code\.md: it was changed/m); assert.match(r.stdout, /^Kept .*db-tables\.md: it was replaced/m); assert.match(r.stdout, /^Removed .*concurrency-locks\.md$/m); assert.match(r.stdout, /^Removed .*ai-providers\.md$/m);
  assert.deepEqual(readdirSync(h.rules).sort(), ['db-tables.md', 'lean-code.md', 'mine.md']);
  assert.ok(readFileSync(h.rule('lean-code.md'), 'utf8').endsWith('My own line.\n') && existsSync(elsewhere) && existsSync(join(h.c, 'keep.md')));
});

test('a symlink where a folder or file belongs is refused before anything changes, dangling or not', (t) => {
  const paths = { 'the .claude folder': '.claude', 'the rules folder': '.claude/rules', 'CLAUDE.md': '.claude/CLAUDE.md', 'the record': '.claude/switchboard-brain.added', 'the new rules': '.claude/CLAUDE.switchboard-brain.md', 'a rule': '.claude/rules/db-tables.md' };
  for (const [what, path] of Object.entries(paths)) {
    for (const dangling of [false, true]) {
      const h = home(t), real = join(h.dir, 'real'), link = join(h.dir, path);
      mkdirSync(join(link, '..'), { recursive: true });
      if (!dangling) { if (/claude$|rules$/.test(path)) mkdirSync(real); else writeFileSync(real, 'theirs'); }
      symlinkSync(real, link);
      const before = tree(h.dir);
      // Undo does not touch the new rules, and keeps a rule that became a symlink (above).
      for (const args of [[], ...(/new rules|a rule/.test(what) ? [] : [['--undo']])]) {
        const r = h.run(...args);
        assert.equal(r.status, 1, `${what}, ${args}`); assert.match(r.stderr, /is a symlink\. Nothing was changed/);
        assert.deepEqual(tree(h.dir), before, `${what}, ${args}`);
      }
    }
  }
});

test('a record that cannot be written takes the new rule files back, and leaves what was there', (t) => {
  const h = home(t), full = () => { throw new Error('disk full'); };
  assert.throws(() => install(h.dir, 'Ada', undefined, full), /none were: disk full/);
  assert.deepEqual(tree(h.c), { rules: 'folder' });
  // One of them is missing after an earlier install: only that one is new.
  assert.equal(h.run().status, 0);
  rmSync(h.rule('db-tables.md'));
  const before = tree(h.c);
  assert.throws(() => install(h.dir, 'Ada', undefined, full), /disk full/);
  assert.deepEqual(tree(h.c), before);
  assert.equal(h.run().status, 0);
  assert.deepEqual([h.run('--undo').status, readdirSync(h.rules)], [0, []]);
});

test('anything but a name or --undo is refused', (t) => {
  const h = home(t);
  for (const args of [['--undu'], ['--undo', 'x'], ['Ada', 'Lovelace']]) assert.equal(h.run(...args).status, 1, `${args}`);
  assert.equal(existsSync(h.c), false);
});
