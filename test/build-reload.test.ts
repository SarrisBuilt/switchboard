// Which web build is on disk, and when an open page may reload into a new one without losing anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readBuild } from '../server/build.ts';
import { shouldAutoReload, hasPendingUpdate, autoReloadBlockReason, manualReloadBlockReason, updateBuildFor, type ReloadSnap } from '../web/src/reload.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-build-'));

test('readBuild reads build.json and sees it change', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'build.json'), JSON.stringify({ build: 'one' }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
  assert.equal(readBuild(dir), 'one');
  fs.writeFileSync(path.join(dir, 'build.json'), JSON.stringify({ build: 'two' }));
  assert.equal(readBuild(dir), 'two');
});

test('readBuild falls back to a hash of index.html, and null when neither is there', () => {
  const dir = tmp();
  assert.equal(readBuild(dir), null);
  const html = '<html>old build</html>';
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  assert.equal(readBuild(dir), crypto.createHash('sha256').update(html).digest('hex').slice(0, 16));
  fs.writeFileSync(path.join(dir, 'build.json'), JSON.stringify({ build: '' })); // empty token: still the hash
  assert.equal(readBuild(dir), crypto.createHash('sha256').update(html).digest('hex').slice(0, 16));
});

const idle: ReloadSnap = {
  pageBuild: 'old', targetBuild: 'new', hasDraftText: false, hasDraftAttachments: false, hasInFlightOutbox: false,
  hasOutboxImages: false, voiceActive: false, inputFocused: false, dialogOpen: false, alreadyReloadedBuild: null, canPersistGuard: true,
};
const snap = (over: Partial<ReloadSnap>) => ({ ...idle, ...over });

test('an old page told of a new build on its first hello reloads', () => {
  assert.equal(shouldAutoReload(idle), true);
  assert.equal(hasPendingUpdate(idle), true);
});

test('the dev server and an up-to-date page never reload', () => {
  assert.equal(shouldAutoReload(snap({ pageBuild: 'dev' })), false);
  assert.equal(hasPendingUpdate(snap({ pageBuild: 'dev' })), false);
  assert.equal(shouldAutoReload(snap({ targetBuild: 'old' })), false);
  assert.equal(hasPendingUpdate(snap({ targetBuild: 'old' })), false);
  assert.equal(shouldAutoReload(snap({ targetBuild: null })), false);
});

test('anything that would be lost or interrupted holds the reload back', () => {
  const blocks: [Partial<ReloadSnap>, string][] = [
    [{ hasDraftText: true }, 'Finish or clear your draft'],
    [{ hasDraftAttachments: true }, 'Attached pictures or files would be cleared'],
    [{ hasInFlightOutbox: true }, 'Waiting for a message to finish sending'],
    [{ hasOutboxImages: true }, 'Unsent pictures would be cleared'],
    [{ voiceActive: true }, 'Finish voice recording or playback first'],
    [{ inputFocused: true }, 'Finish typing'],
    [{ dialogOpen: true }, 'Close the open dialog'],
  ];
  for (const [over, why] of blocks) {
    assert.equal(autoReloadBlockReason(snap(over)), why);
    assert.equal(shouldAutoReload(snap(over)), false);
    assert.equal(hasPendingUpdate(snap(over)), true);
    assert.ok(!why.includes('\u2014'));
  }
  assert.equal(autoReloadBlockReason(idle), null);
});

test('a tap on Reload is allowed past a text draft, a focused field or a dialog, never past lost work', () => {
  assert.equal(manualReloadBlockReason(snap({ hasDraftText: true, inputFocused: true, dialogOpen: true })), null);
  assert.equal(manualReloadBlockReason(snap({ hasDraftAttachments: true })), 'Attached pictures or files would be cleared');
  assert.equal(manualReloadBlockReason(snap({ hasInFlightOutbox: true })), 'Waiting for a message to finish sending');
  assert.equal(manualReloadBlockReason(snap({ hasOutboxImages: true })), 'Unsent pictures would be cleared');
  assert.equal(manualReloadBlockReason(snap({ voiceActive: true })), 'Finish voice recording or playback first');
});

test('a build already reloaded for once is not reloaded again by itself, but the bar stays', () => {
  const s = snap({ alreadyReloadedBuild: 'new' });
  assert.equal(shouldAutoReload(s), false);
  assert.equal(hasPendingUpdate(s), true);
  assert.equal(shouldAutoReload(snap({ alreadyReloadedBuild: 'older' })), true);
});

test('a failed or uncertain send still holding its pictures blocks both reloads', () => {
  const s = snap({ hasOutboxImages: true });
  assert.equal(shouldAutoReload(s), false);
  assert.equal(manualReloadBlockReason(s), 'Unsent pictures would be cleared');
  assert.equal(hasPendingUpdate(s), true);
});

test('with storage refusing the loop guard, the page never reloads by itself but the bar stays for a tap', () => {
  const s = snap({ canPersistGuard: false });
  assert.equal(shouldAutoReload(s), false);
  assert.equal(hasPendingUpdate(s), true);
  assert.equal(manualReloadBlockReason(s), null);
});

test('the build named by the server sets, clears or leaves the pending update', () => {
  assert.equal(updateBuildFor('old', 'new'), 'new');
  assert.equal(updateBuildFor('new', 'new'), null); // back in step: a stale update is cleared
  assert.equal(updateBuildFor('dev', 'new'), undefined);
  assert.equal(updateBuildFor('old', ''), undefined);
  assert.equal(updateBuildFor('old', undefined), undefined);
  assert.equal(updateBuildFor(null, 'new'), undefined);
});
