// Rules text and a phone that locks (web/src/lock-guard.ts): what was asked for before a lock never lands after it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLockGuard, nextLockState, phoneLockFrom, reconcileServerLock, shouldShutOnLock } from '../web/src/lock-guard.ts';

/** A phone as the store keeps it: each lock or unlock is a new generation, and a lock calls off what is under way. */
function phone(locked = false) {
  const state = { locked, gen: 0 };
  const guard = createLockGuard(() => ({ ...state }));
  const turn = (on: boolean) => { state.locked = on; state.gen++; if (on) guard.abortAll(); };
  return { guard, lock: () => turn(true), unlock: () => turn(false) };
}
/** A fetch answered by hand. `deaf`: it does not hear that it was called off. */
function slow(deaf = false) {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const seen: { signal?: AbortSignal } = {};
  const fn = (signal: AbortSignal) => { seen.signal = signal; if (!deaf) signal.addEventListener('abort', () => reject(signal.reason)); return promise; };
  return { fn, seen, resolve, reject };
}

test('locked: nothing is asked for, and the answer is null', async () => {
  let asked = 0;
  assert.equal(await phone(true).guard.run(async () => { asked++; return 'rules'; }), null);
  assert.equal(asked, 0);
});

test('unlocked: the answer comes through, and a real failure is thrown on', async () => {
  const p = phone();
  assert.equal(await p.guard.run(async () => 'rules'), 'rules');
  await assert.rejects(p.guard.run(async () => { throw new Error('offline'); }), /offline/);
  await assert.rejects(p.guard.run(() => { throw new Error('at once'); }), /at once/);
});

test('a lock while it is under way calls it off, and what still comes is dropped, also a failure', async () => {
  const p = phone(), hears = slow(), late = slow(true), fails = slow(true);
  const all = [hears, late, fails].map((s) => p.guard.run(s.fn));
  p.lock();
  assert.ok([hears, late, fails].every((s) => s.seen.signal!.aborted));
  late.resolve('rules'); fails.reject(new Error('offline'));
  assert.deepEqual(await Promise.all(all), [null, null, null]);
});

test('a slow answer from before a lock is dropped after the unlock too; one asked for since is not', async () => {
  const p = phone(true);
  p.unlock(); // generation 1
  const old = slow(true), first = p.guard.run(old.fn);
  p.lock(); p.unlock(); // generation 3
  const fresh = slow(true), second = p.guard.run(fresh.fn);
  old.resolve('old rules'); fresh.resolve('new rules');
  assert.deepEqual([await first, await second], [null, 'new rules']);
  assert.equal(fresh.seen.signal!.aborted, false);
});

test('the generation alone is enough, with nobody calling anything off', async () => {
  const state = { locked: false, gen: 1 }, s = slow(true);
  const got = createLockGuard(() => state).run(s.fn);
  state.gen = 3; s.resolve('old rules');
  assert.equal(await got, null);
});

test('one that is over is not called off later', async () => {
  const p = phone(), s = slow(), got = p.guard.run(s.fn);
  s.resolve('rules');
  assert.equal(await got, 'rules');
  p.lock();
  assert.equal(s.seen.signal!.aborted, false);
});

test('batched lock and unlock advances generation only on changes and still shuts an earlier panel', () => {
  let st = { locked: false, gen: 0 };
  const openedGen = st.gen;
  // Repeated unlock leaves generation untouched and keeps the panel open.
  st = nextLockState(st, false);
  assert.deepEqual([st.gen, shouldShutOnLock(st.locked, st.gen, openedGen)], [0, false]);
  // Lock then unlock batched before a render: phoneLocked is false again, yet openedGen is stale so the panel shuts.
  st = nextLockState(st, true);
  assert.deepEqual([st.gen, shouldShutOnLock(st.locked, st.gen, openedGen)], [1, true]);
  st = nextLockState(st, true);
  assert.equal(st.gen, 1, 'repeated lock does not bump generation');
  st = nextLockState(st, false);
  assert.deepEqual([st.locked, st.gen, shouldShutOnLock(st.locked, st.gen, openedGen)], [false, 2, true]);
});

test('disconnect-lock-reconnect and delayed policy restoration shut panels and drop stale previews', async () => {
  // Disconnect -> sibling locks -> reconnect hello carries locked=true: pending preview from gen 0 is dropped and open inspector shuts.
  let st = { locked: false, gen: 0 };
  const guard = createLockGuard(() => ({ ...st }));
  const openedGen = st.gen;
  const pending = slow(true), inFlight = guard.run(pending.fn);
  // Reconnect hello reconciles authoritative locked=true.
  st = nextLockState(st, true); guard.abortAll();
  assert.equal(shouldShutOnLock(st.locked, st.gen, openedGen), true);
  pending.resolve('secret rules');
  assert.equal(await inFlight, null);
  // Delayed policy arrival after batched lock/unlock: openedGen from gen 0 stays invalid at gen 2 even after policy returns.
  st = nextLockState(st, false);
  const policyArrived = { version: 1, tools: ['Read'], mcpServers: 0 };
  const stillOpen = policyArrived !== null && openedGen !== null && !shouldShutOnLock(st.locked, st.gen, openedGen);
  assert.equal(stillOpen, false);
});

test('native phone bridge beats delayed server unlock echo, policy and health', () => {
  // Native bridge starts locked -> unlocks -> locks again before server unlock echo arrives.
  let st = { locked: true, gen: 0 };
  st = nextLockState(st, false); // native unlock (gen 1)
  st = nextLockState(st, true); // native lock (gen 2)
  // Delayed server { t: 'lock', on: false } echo arrives: native bridge ignores it so phone stays locked.
  const afterEcho = reconcileServerLock(true, st, false);
  assert.deepEqual(afterEcho, { locked: true, gen: 2, changed: false });
  // Because phoneLocked remains true, delayed policy and health are dropped to null.
  const policy = afterEcho.locked ? null : { version: 1, tools: ['Read'], mcpServers: 0 };
  const health = afterEcho.locked ? null : { state: 'ready' };
  assert.deepEqual([policy, health], [null, null]);
  // By contrast, a sibling browser tab without the native bridge reconciles server lock/unlock pushes normally.
  const sibling = reconcileServerLock(false, { locked: false, gen: 0 }, true);
  assert.deepEqual(sibling, { locked: true, gen: 1, changed: true });
});

test('in the app the server opens a locked phone only for the spoken passcode, and never on word from before the phone last reported', () => {
  const until = 1_800_000_000_000;
  assert.deepEqual(phoneLockFrom(true, false, { on: false, voiceUntil: until }), { locked: false, voiceUntil: until });
  assert.deepEqual(phoneLockFrom(true, false, { on: true, voiceUntil: null }), { locked: true, voiceUntil: null });
  assert.equal(phoneLockFrom(true, false, { on: false, voiceUntil: null }), null, 'a late echo of an unlock');
  for (const on of [true, false]) for (const voiceUntil of [null, until]) {
    assert.equal(phoneLockFrom(true, true, { on, voiceUntil }), null, 'it has just locked, and the server has not heard yet');
    assert.equal(phoneLockFrom(false, false, { on, voiceUntil }), null, 'it is unlocked: the app says so, not the server');
  }
});
