// The pairing code, the passkey and its first session are stored together or not at all.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pair-'));
process.env.SB_DATA = dir;
process.env.SB_PUBLIC_ORIGIN = 'https://chat.example.com';
const auth = await import('../server/auth.ts');
const { authDb } = await import('../server/db.ts');
const { config } = await import('../server/config.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const newCode = () => crypto.createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
const cred = (id: string) => ({ id, publicKey: new Uint8Array([1, 2, 3]), counter: 0 });
const client = { ip: 'test', ua: 'test' };

test('a pairing code is spent only when the passkey is stored', () => {
  const first = newCode();
  const token = auth.storePairing(first, cred('c1'), 'Phone', client);
  assert.ok(auth.sessionFrom(`${config.cookieName}=${token}`), 'the new device is signed in');
  assert.throws(() => auth.storePairing(first, cred('c2'), 'Again', client), /used up/);

  // The store fails (credential id already taken): the code must still work afterwards.
  const second = newCode();
  assert.throws(() => auth.storePairing(second, cred('c1'), 'Duplicate', client));
  assert.equal(authDb.pairingUsable(second), true);
  assert.ok(auth.storePairing(second, cred('c3'), 'Tablet', client));
  assert.deepEqual(authDb.credentials().map((c) => c.id).sort(), ['c1', 'c3']);

  // The session insert fails after the passkey insert: neither the passkey nor the spent code stays.
  const third = newCode();
  const addSession = authDb.addSession;
  authDb.addSession = () => { throw new Error('disk full'); };
  assert.throws(() => auth.storePairing(third, cred('c4'), 'Laptop', client), /disk full/);
  authDb.addSession = addSession;
  assert.equal(authDb.credential('c4'), undefined);
  assert.equal(authDb.pairingUsable(third), true);
});
