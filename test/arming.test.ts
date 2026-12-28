// Mute then Unmute while the mic is still opening: the first attempt's cleanup must not clear the guard its replacement
// set. Drives web/src/arming.ts with a stand-in for startRecording that keeps voice.ts's order (guard, mark, wait for
// the mic, cancelled: release then resume, else record then release).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arming } from '../web/src/arming.ts';

const deferred = () => { let open!: () => void; const p = new Promise<void>((f) => { open = f; }); return { p, open }; };

function mic() {
  const opening = arming();
  let armGen = 0, recording = 0, resumeSid: string | null = null;
  const mics: ReturnType<typeof deferred>[] = [];
  const started: number[] = [];
  const resume = () => { const sid = resumeSid; resumeSid = null; if (sid && !opening.active()) void start(); };
  function start(): Promise<boolean> {
    if (recording || opening.active()) return Promise.resolve(false);
    const myArm = ++armGen;
    started.push(myArm);
    const gum = deferred();
    mics.push(gum);
    return opening.run(myArm, async (release) => {
      await gum.p; // getUserMedia and ctx.resume()
      if (myArm !== armGen) { release(); resume(); return false; } // muted while it opened
      recording++;
      release();
      return true;
    });
  }
  const mute = () => { armGen++; resumeSid = null; };
  const unmute = (sid: string) => { if (recording || opening.active()) resumeSid = sid; else void start(); };
  return { opening, start, mute, unmute, mics, started, get recording() { return recording; } };
}

test('Mute then Unmute while the mic opens: the replacement starts and arming never drops in between', async () => {
  const m = mic();
  const first = m.start();
  assert.equal(m.opening.active(), true);
  m.mute();
  m.unmute('chat');
  assert.equal(m.started.length, 1, 'the replacement waits for the first attempt');
  m.mics[0].open();
  assert.equal(await first, false); // the first attempt's finally has run by now
  assert.equal(m.started.length, 2, 'resume() started the replacement');
  assert.equal(m.opening.active(), true, 'still arming: the replacement mic is opening');
  assert.equal(await m.start(), false, 'no third attempt slips in');
  m.mics[1].open();
  await new Promise((f) => setImmediate(f));
  assert.equal(m.recording, 1);
  assert.equal(m.opening.active(), false);
});

test('an attempt that throws still clears its own mark, and only its own', async () => {
  const opening = arming();
  const hold = deferred();
  const other = opening.run(2, () => hold.p);
  await assert.rejects(opening.run(1, async () => { throw new Error('no mic'); }));
  assert.equal(opening.active(), true, 'attempt 2 is still marked');
  hold.open();
  await other;
  assert.equal(opening.active(), false);
});

test('the change callback fires on mark and on release, once each', async () => {
  let n = 0;
  const opening = arming(() => { n++; });
  await opening.run(1, async (release) => { assert.equal(n, 1); release(); release(); assert.equal(n, 2); });
  assert.equal(n, 2, 'the finally after an early release is a no-op');
});
