// server/lockfile.ts, against real processes: one holder at a time, a dead one's lock taken, a live one's never.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { LockBusy, runForLock, withFileLock, withFlock } from '../server/lockfile.ts';
import { findOnPath, isAlive, procStart } from '../server/platform.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lock-'));
const children: ChildProcess[] = [];
after(() => { for (const c of children) c.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
const LOCK = JSON.stringify(path.resolve(import.meta.dirname, '../server/lockfile.ts'));
/** A process of its own running `body`, with withFileLock in reach. */
const node = (body: string) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs'; import { spawn } from 'node:child_process'; import { withFileLock } from ${LOCK}; ${body}`], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  let out = ''; child.stdout!.on('data', (d) => { out += d; });
  const code = new Promise<number | null>((r) => child.once('close', r));
  return { child, code, said: async (re: RegExp) => { for (const until = Date.now() + 10_000; ;) { const m = out.match(re); if (m) return m; if (Date.now() > until) throw new Error(`never said ${re}`); await new Promise((r) => setTimeout(r, 10)); } } };
};
const sleeper = () => { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); children.push(c); return c; };
const kill = (c: ChildProcess) => new Promise((r) => { c.once('exit', r); c.kill('SIGKILL'); });
const lockOf = (over: object) => JSON.stringify({ token: randomUUID(), pid: process.pid, start: procStart(process.pid), at: 1, ...over });
const left = (name: string) => fs.readdirSync(dir).filter((f) => f.startsWith(name) && f !== `${name}.guard`);

test('processes racing for one lock, a dead holder\'s in the way: never two inside at once', async () => {
  const lock = path.join(dir, 'race'), inside = path.join(dir, 'inside'), log = path.join(dir, 'log');
  const gone = sleeper(), start = procStart(gone.pid!); await kill(gone);
  const N = 4, ROUNDS = 25, go = Date.now() + 1000;
  const body = `
    while (Date.now() < ${go});
    for (let i = 0; i < ${ROUNDS}; i++) {
      await withFileLock(${JSON.stringify(lock)}, 60000, async () => {
        fs.writeFileSync(${JSON.stringify(inside)}, String(process.pid), { flag: 'wx' }); // throws when another is inside
        await new Promise((r) => setTimeout(r, Math.random() * 3));
        fs.unlinkSync(${JSON.stringify(inside)}); fs.appendFileSync(${JSON.stringify(log)}, 'x');
      });
      // Now and then a dead holder's lock turns up, as after a crash: every waiter goes for it at once.
      if (i % 5 === 0) try { const t = ${JSON.stringify(lock)} + '.crash' + process.pid; fs.writeFileSync(t, JSON.stringify({ token: 'dead' + process.pid + i, pid: ${gone.pid}, start: ${JSON.stringify(start)}, at: 1 })); try { fs.linkSync(t, ${JSON.stringify(lock)}); } finally { fs.unlinkSync(t); } } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }`;
  assert.deepEqual(await Promise.all(Array.from({ length: N }, () => node(body).code)), Array(N).fill(0));
  assert.equal(fs.readFileSync(log, 'utf8').length, N * ROUNDS);
  await withFileLock(lock, 5000, async () => {}); // clears a crash left by the last round
  assert.deepEqual(left('race'), [], 'no lock, temporary or stale file is left');
});

test('a dead holder\'s lock is taken, whether its pid is free or another\'s by now', async () => {
  const lock = path.join(dir, 'stale'), gone = sleeper(), start = procStart(gone.pid!);
  await kill(gone);
  for (const over of [{ pid: gone.pid, start }, { pid: process.pid, start: process.platform === 'linux' ? '1' : 'Mon Dec 7 09:05:01 2020' }]) {
    fs.writeFileSync(lock, lockOf(over));
    assert.equal(await withFileLock(lock, 2000, async () => { assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid); return 'ran'; }), 'ran');
    assert.deepEqual(left('stale'), []);
  }
});

test('a live holder keeps its lock however old it looks, and so does a file that is no lock of ours', async () => {
  const lock = path.join(dir, 'live'), alive = sleeper(), text = lockOf({ pid: alive.pid, start: procStart(alive.pid!) });
  let ran = false;
  for (const held of [text, '', 'something else']) {
    fs.writeFileSync(lock, held);
    fs.utimesSync(lock, 1, 1); // 1970
    await assert.rejects(withFileLock(lock, 300, async () => { ran = true; }), LockBusy);
    assert.deepEqual([ran, fs.readFileSync(lock, 'utf8'), left('live')], [false, held, ['live']]);
  }
});

test('only our own lock is let go of, also when the work fails', async () => {
  const lock = path.join(dir, 'token'), other = lockOf({});
  await withFileLock(lock, 0, async () => {
    const l = JSON.parse(fs.readFileSync(lock, 'utf8'));
    assert.deepEqual([l.pid, l.start, fs.statSync(lock).mode & 0o777], [process.pid, procStart(process.pid), 0o600]);
    fs.writeFileSync(lock, other);
  });
  assert.equal(fs.readFileSync(lock, 'utf8'), other, 'a replacement stays');
  fs.unlinkSync(lock);
  await assert.rejects(withFileLock(lock, 0, async () => { throw new Error('the work failed'); }), /the work failed/);
  assert.deepEqual(left('token'), []);
});

test('the holder dies, the child it started runs on: the lock stands until that child is done', async () => {
  const lock = path.join(dir, 'child');
  const holder = node(`await withFileLock(${JSON.stringify(lock)}, 0, async (alsoFor) => {
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true }); alsoFor(c.pid); console.log('child ' + c.pid + '.'); await new Promise(() => setInterval(() => {}, 1000)); });`);
  const child = Number((await holder.said(/child (\d+)\./))[1]);
  try {
    holder.child.kill('SIGKILL'); await holder.code;
    await assert.rejects(withFileLock(lock, 300, async () => {}), LockBusy);
  } finally { process.kill(child, 'SIGKILL'); }
  assert.equal(await withFileLock(lock, 5000, async () => 'ran'), 'ran');
});

test('a child the lock cannot be put in the name of gets nothing, and the lock is held until it is gone', async () => {
  const lock = path.join(dir, 'register'), got = path.join(dir, 'got'), up = path.join(dir, 'up');
  // It says when it is up, would write down what it is given, and does not go at the first asking.
  const body = `const fs = require('node:fs'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdin.on('data', (d) => fs.appendFileSync(${JSON.stringify(got)}, d)); fs.writeFileSync(${JSON.stringify(up)}, '');`;
  let pid = 0;
  const run = (alsoFor: (pid: number) => void, killMs: number, timeoutMs = 60_000) => runForLock(alsoFor, process.execPath, ['-e', body], { cwd: dir, env: {}, input: 'the message', timeoutMs, killMs });
  const upFirst = (p: number) => { pid = p; for (const until = Date.now() + 10_000; !fs.existsSync(up) && Date.now() < until;); };
  const work = withFileLock(lock, 0, async () => {
    const r = await run((p) => { upFirst(p); throw new Error('disk full'); }, 600);
    assert.deepEqual([r.given, isAlive(pid), fs.existsSync(lock)], [false, false, true], 'gone before the lock is let go of');
    return r;
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(isAlive(pid), 'it sat out the SIGTERM');
  await assert.rejects(withFileLock(lock, 100, async () => {}), LockBusy, 'and nobody else gets in meanwhile');
  assert.match((await work).why!, /disk full/);
  assert.deepEqual([fs.existsSync(got), left('register')], [false, []], 'the message was never handed over');
  // The same child, registered: it gets the message, and is stopped when its time is up.
  const r = await run(upFirst, 100, 500);
  assert.deepEqual([r.given, r.timedOut, isAlive(pid), fs.readFileSync(got, 'utf8')], [true, true, false, 'the message']);
  const none = await runForLock(() => assert.fail('there is no process to name'), path.join(dir, 'no-such-program'), [], { cwd: dir, env: {}, input: 'x', timeoutMs: 1000 });
  assert.deepEqual([none.given, /ENOENT/.test(none.why!)], [false, true]);
});

test('withFlock and the flock program keep each other out; a child given the file keeps the lock', { skip: !findOnPath('flock') && 'no flock here' }, async () => {
  const file = path.join(dir, 'flock'), free = () => spawnSync('flock', ['-n', file, 'true']).status === 0;
  fs.writeFileSync(file, ''); // as the program leaves it
  const holder = spawn('flock', [file, 'sh', '-c', 'echo held; exec cat'], { stdio: ['pipe', 'pipe', 'inherit'] }); children.push(holder);
  await new Promise((r) => holder.stdout.once('data', r));
  await assert.rejects(withFlock(file, 300, async () => assert.fail('it is taken')), LockBusy);
  const waiting = withFlock(file, 10_000, async (fd) => { assert.equal(free(), false); const c = spawn('sleep', ['60'], { stdio: ['ignore', 'ignore', 'ignore', fd!] }); children.push(c); return c; });
  holder.stdin.end();
  const child = await waiting;
  assert.equal(free(), false, 'the child has it now');
  await kill(child);
  assert.equal(free(), true);
  assert.equal(await withFlock(path.join(dir, 'none'), 0, async (fd) => fd, null), null, 'without the program, only our own lock');
  assert.equal(fs.existsSync(path.join(dir, 'none')), false);
});
