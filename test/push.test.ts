// Alerts with the app closed: the encryption matches the standard's own example, only known
// push services are ever contacted, and a device whose sign-in ended gets nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-push-'));
process.env.SB_DATA = dir;
process.env.SB_RUN = path.join(dir, 'run'); // never the live sessions' sockets
process.env.SB_PUBLIC_ORIGIN = 'https://chat.example.com';
const push = await import('../server/push.ts');
const auth = await import('../server/auth.ts');
const { authDb, pushDb } = await import('../server/db.ts');
const { config } = await import('../server/config.ts');
const { Engine, SHIM_VERSION, turnAlert, turnErrorNotice, wasStopped, covered, working } = await import('../server/engine.ts');
const { Registry } = await import('../server/registry.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const b = (s: string) => Buffer.from(s, 'base64url');

test('encryption reproduces the example in RFC 8291, appendix A, byte for byte', () => {
  const out = push.encrypt(
    Buffer.from('When I grow up, I want to be a watermelon'),
    b('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    b('BTBZMqHH6r4Tts7J_aSIgg'),
    { priv: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: b('DGv6ra1nlYgDCS1FRnbzlw') },
  );
  const header = b('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const ciphertext = b('8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ');
  assert.equal(header.length, 86);
  assert.deepEqual(out, Buffer.concat([header, ciphertext]));
});

test('a fresh message uses a new sender key and salt every time', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const one = push.encrypt(Buffer.from('x'), ua.getPublicKey(), crypto.randomBytes(16));
  const two = push.encrypt(Buffer.from('x'), ua.getPublicKey(), crypto.randomBytes(16));
  assert.notDeepEqual(one.subarray(0, 86), two.subarray(0, 86));
});

test('the push service gets a token signed by this instance, for that service only', () => {
  const h = push.vapidHeader('https://fcm.googleapis.com/fcm/send/abc', Date.UTC(2026, 9, 1));
  const [, t, k] = h.match(/^vapid t=([\w.-]+), k=([\w-]+)$/)!;
  assert.equal(k, push.publicKey);
  const [head, body, sig] = t.split('.');
  assert.deepEqual(JSON.parse(b(head).toString()), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(b(body).toString()), { aud: 'https://fcm.googleapis.com', exp: Date.UTC(2026, 9, 1) / 1000 + 12 * 3600, sub: 'https://chat.example.com' });
  const raw = b(k);
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.equal(crypto.verify('sha256', Buffer.from(`${head}.${body}`), { key: pub, dsaEncoding: 'ieee-p1363' }, b(sig)), true);
});

const ua = crypto.createECDH('prime256v1');
ua.generateKeys();
const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };

test('only known push services over https are accepted, with well-formed keys', () => {
  assert.equal(push.checkSub({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }).endpoint, 'https://fcm.googleapis.com/fcm/send/abc');
  assert.ok(push.checkSub({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc', keys }));
  for (const endpoint of [
    'https://evilfcm.googleapis.com.attacker.example/x', 'https://attacker.example/fcm.googleapis.com', 'https://notgoogleapis.com/x',
    'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x',
    'https://127.0.0.1/x', 'https://localhost/x', 'not a url', '',
  ]) assert.throws(() => push.checkSub({ endpoint, keys }), `${endpoint} must be refused`);
  assert.throws(() => push.checkSub({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: 'AAAA' } }));
  assert.throws(() => push.checkSub({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, p256dh: crypto.randomBytes(65).fill(1).toString('base64url') } }));
  assert.throws(() => push.checkSub({ endpoint: 'https://fcm.googleapis.com/x' }));
});

test('one finished turn can answer several messages (as claude 2.1.288 reports it)', () => {
  assert.equal(covered({ user_message_uuids: ['a'] }), 1);
  assert.equal(covered({ user_message_uuids: ['a', 'b'] }), 2, 'a message sent during a tool call is folded into the running turn');
  assert.equal(covered({}), 1, 'older claude: one result per message');
  assert.equal(covered({ user_message_uuids: [] }), 1);
  assert.equal(covered({ autonomous: true }), 0, 'a turn Claude started by itself answers none');
});

test('a task Claude marks ambient is not background work', () => {
  const tasks = [{ task_id: 'shell' }, { task_id: 'watch', ambient: true }, { task_id: 'agent', ambient: false }];
  assert.deepEqual(working(tasks).map((t) => t.task_id), ['shell', 'agent']);
  assert.deepEqual(working([{ task_id: 'watch', ambient: true }]), [], 'a page watch alone leaves nothing running');
  assert.deepEqual(working(undefined), []);
});

test('what the end of a turn is worth an alert for', () => {
  const wrote = { usage: { output_tokens: 120 } };
  assert.equal(turnAlert(wrote, false, 0), 'finished');
  assert.equal(turnAlert(wrote, true, 0), null, 'our own automatic compaction');
  assert.equal(turnAlert(wrote, false, 1), null, 'another message is queued behind it');
  assert.equal(turnAlert({ usage: { output_tokens: 0 } }, false, 0), null, 'a slash command');
  assert.equal(turnAlert({ ...wrote, is_error: true, subtype: 'error_during_execution' }, false, 0), null, 'the owner stopped it');
  assert.equal(turnAlert({ is_error: true, subtype: 'error_max_turns' }, false, 0), 'stopped with an error');
});

test('a turn the owner stopped is told from one that broke, also from a shim that does not say which', () => {
  const failed = 'stopped with an error';
  const cases: [string, Parameters<typeof turnErrorNotice>[0], boolean, string | null, string | null][] = [
    ['broke', { is_error: true, stopped: false, subtype: 'error_during_execution' }, false, failed, 'Turn ended with an error: error_during_execution'],
    ['stopped (Claude)', { is_error: true, stopped: true, subtype: 'error_during_execution' }, true, null, null],
    ['stopped (Codex, Gemini)', { is_error: true, stopped: true, subtype: 'interrupted' }, true, null, null],
    ['older shim', { is_error: true, subtype: 'error_during_execution' }, true, null, null],
    ['older shim, a limit', { is_error: true, subtype: 'error_max_turns' }, false, failed, 'Turn ended with an error: error_max_turns'],
    ['provider failure', { is_error: true, stopped: false, subtype: 'error_provider', result: 'Codex process exited (7).' }, false, failed, 'Turn ended with an error: Codex process exited (7).'],
    ['slash command', { is_error: true, stopped: false, subtype: 'unsupported_command', result: 'Send a normal message.' }, false, failed, 'Turn ended with an error: Send a normal message.'],
    ['Claude\'s own words', { is_error: true, stopped: false, subtype: 'success', result: 'Network throttled' }, false, failed, 'Turn ended with an error: success: Network throttled'],
    ['finished', { is_error: false, stopped: false, subtype: 'success', result: 'Done' }, false, null, null],
  ];
  for (const [name, e, stopped, alert, notice] of cases) {
    assert.equal(wasStopped(e), stopped, name);
    assert.equal(turnAlert(e, false, 0), alert, name);
    assert.equal(turnErrorNotice(e), notice, name);
  }
  assert.equal(turnErrorNotice({ is_error: true, stopped: false, subtype: 'error_provider', result: 'x'.repeat(400) })?.length, 'Turn ended with an error: '.length + 300);
});

test('the hub and its shims: an old one is replaced once idle, and a broken turn is told from a stopped one', async (t) => {
  assert.equal(config.runDir, path.join(dir, 'run'));
  fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
  const waitFor = async (fn: () => unknown) => {
    for (const until = Date.now() + 5000; !fn();) { if (Date.now() > until) throw new Error('Timed out'); await new Promise((r) => setTimeout(r, 10)); }
  };
  /** A shim as the hub sees it: says hello, confirms what it is sent, answers our own requests, and exits on eof. */
  const shim = async (hello: object) => {
    const id = crypto.randomUUID(); const got: any[] = []; let conn: net.Socket; let seq = 0;
    const event = (e: object) => conn.write(`E${++seq} ${JSON.stringify(e)}\n`);
    const server = net.createServer((c) => {
      conn = c; let buf = ''; c.setEncoding('utf8'); c.on('error', () => {});
      c.write(`H${JSON.stringify({ id, pid: null, seq: 0, minSeq: 1, inFlight: 0, turn: false, bgTasks: [], pending: [], ...hello })}\n`);
      c.on('data', (d) => {
        const lines = (buf + d).split('\n'); buf = lines.pop()!;
        for (const m of lines.map((l) => JSON.parse(l))) {
          got.push(m);
          if (m.t === 'eof') { c.write(`X${JSON.stringify({ code: 0, signal: null })}\n`); server.close(); }
          if (m.t !== 'in') continue;
          c.write(`A${JSON.stringify({ cid: m.cid, ok: true })}\n`);
          const line = JSON.parse(m.line);
          if (line.type === 'control_request') event({ type: 'control_response', response: { request_id: line.request_id, subtype: 'success', response: {} } });
        }
      });
    });
    await new Promise<void>((r) => server.listen(path.join(config.runDir, `${id}.g1.sock`), r));
    return { id, event, eof: () => got.some((m) => m.t === 'eof'), messages: () => got.filter((m) => m.user).map((m) => JSON.parse(m.line).uuid) };
  };
  const oldest = await shim({}), idle = await shim({ providerFallback: true }), busy = await shim({ providerFallback: true, turn: true, inFlight: 1 });
  const before = await shim({ providerFallback: true, shimVersion: 2 }); // before handoffs said who wrote what
  const last = await shim({ providerFallback: true, shimVersion: 3 }); // before a restarted shim knew a message it already had
  assert.equal(SHIM_VERSION, 4);
  assert.match(fs.readFileSync(path.resolve(import.meta.dirname, '../shim/shim.mjs'), 'utf8'), /shimVersion: 4,/, 'the shim says the version the hub expects');
  const now = await shim({ providerFallback: true, shimVersion: SHIM_VERSION });
  const engine = new Engine(new Registry());
  t.after(async () => { for (const id of [...engine.runtimes.keys()]) await engine.stop(id); });
  const relaunched: string[] = [];
  engine.start = async (id) => { relaunched.push(id); throw new Error('relaunched'); }; // the real one starts a systemd unit
  await engine.recover();
  assert.deepEqual([oldest, idle, busy, before, last, now].map((s) => engine.runtimes.get(s.id)?.shimVersion), [0, 1, 1, 2, 3, 4]);

  const say = (id: string) => { const uuid = crypto.randomUUID(); return { uuid, sent: engine.send(id, { uuid, text: 'Hello', images: [] }, { resume: true, cwd: dir }) }; };
  await assert.rejects(say(idle.id).sent, /relaunched/);
  assert.deepEqual([idle.eof(), idle.messages(), relaunched], [true, [], [idle.id]], 'the idle old shim is stopped for a new one');
  await assert.rejects(say(last.id).sent, /relaunched/);
  assert.deepEqual([last.eof(), last.messages()], [true, []], 'so is one from the version before');
  for (const s of [busy, now]) {
    const m = say(s.id); await m.sent;
    assert.deepEqual([s.eof(), s.messages()], [false, [m.uuid]], 'a busy old shim, or a current one, gets the message itself');
  }
  assert.equal(relaunched.length, 2);

  const heard: any[] = [];
  for (const name of ['turn', 'notice', 'alert']) engine.on(name, (id, ...rest) => { if (id === now.id) heard.push([name, ...rest]); });
  now.event({ type: 'result', is_error: true, stopped: false, subtype: 'error_during_execution', user_message_uuids: ['u1'], result: 'boom' });
  await waitFor(() => heard.length >= 3);
  assert.deepEqual(heard.splice(0), [
    ['alert', 'stopped with an error'],
    ['turn', { uuids: ['u1'], text: 'boom', error: true, stopped: false, autonomous: false, subtype: 'error_during_execution', apiError: undefined, apiErrorStatus: undefined, errors: undefined, quota: false }],
    ['notice', 'error', 'Turn ended with an error: error_during_execution: boom'],
  ]);
  now.event({ type: 'result', is_error: true, stopped: true, subtype: 'interrupted', user_message_uuids: ['u2'], result: '' });
  now.event({ type: 'system', subtype: 'notice', level: 'info', content: 'after' }); // read after the result: anything it set off is in by now
  await waitFor(() => heard.some((h) => h[2] === 'after'));
  assert.deepEqual(heard, [['turn', { uuids: ['u2'], text: '', error: false, stopped: true, autonomous: false }], ['notice', 'info', 'after']], 'no error notice and no alert');

  // Two messages waiting while Claude ends a turn of its own: that one counts for neither, so only the last answer is an alert.
  const one = say(now.id), two = say(now.id); await Promise.all([one.sent, two.sent]);
  const rt = engine.runtimes.get(now.id)!; await waitFor(() => rt.inFlight === 2); heard.length = 0;
  const ends = async (e: object, mark: string) => {
    now.event({ type: 'result', is_error: false, stopped: false, subtype: 'success', usage: { output_tokens: 5 }, ...e });
    now.event({ type: 'system', subtype: 'notice', level: 'info', content: mark });
    await waitFor(() => heard.some((h) => h[2] === mark));
    return [rt.inFlight, heard.filter((h) => h[0] === 'alert').map((h) => h[1])];
  };
  assert.deepEqual(await ends({ autonomous: true }, 'own'), [2, []]);
  assert.deepEqual(await ends({ user_message_uuids: [one.uuid] }, 'first'), [1, []]);
  assert.deepEqual(await ends({ user_message_uuids: [two.uuid] }, 'second'), [0, ['finished']]);
});

test('alerts go to devices still signed in; a sign-out, a removed device or a dead subscription gets nothing more', async () => {
  const pair = (id: string) => {
    const hash = crypto.createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
    return auth.sessionFrom(`${config.cookieName}=${auth.storePairing(hash, { id, publicKey: new Uint8Array([1]), counter: 0 }, id, { ip: 't', ua: 't' })}`)!;
  };
  const kept = pair('phone'), signedOut = pair('tablet'), removed = pair('laptop');
  const put = (name: string, sessionId: string | null) => pushDb.put(`https://fcm.googleapis.com/fcm/send/${name}`, keys.p256dh, keys.auth, sessionId, 'test');
  put('desk', null); put('phone', kept.id); put('tablet', signedOut.id); put('laptop', removed.id); put('gone', null);
  pushDb.removeForSession(signedOut.id); // what the sign-out route does
  authDb.revokeCredential('laptop');     // what removing a device does

  const sent: { url: string; headers: Record<string, string>; size: number }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    sent.push({ url, headers: init.headers, size: init.body.length });
    return new Response(null, { status: url.endsWith('/gone') ? 410 : 201 });
  }) as typeof fetch;
  try {
    await push.alertAll({ id: '11111111-2222-3333-4444-555555555555', title: 'Client work', body: 'finished' });
    assert.deepEqual(sent.map((s) => s.url.split('/').pop()).sort(), ['desk', 'gone', 'phone']);
    assert.equal(sent[0].headers.Topic, '11111111222233334444555555555555');
    assert.equal(sent[0].headers.TTL, '600');
    assert.ok(sent.every((s) => s.size > 86 && s.size < 4096));
    assert.deepEqual(pushDb.all().map((s) => s.endpoint.split('/').pop()).sort(), ['desk', 'phone'], 'ended sign-ins and dead subscriptions are forgotten');
    await assert.rejects(push.testAlert('https://fcm.googleapis.com/fcm/send/laptop'), /not switched on/);
    assert.equal(await push.testAlert('https://fcm.googleapis.com/fcm/send/desk'), 201);
  } finally { globalThis.fetch = realFetch; }
});
