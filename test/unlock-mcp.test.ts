// The one tool that asks for the voice passcode (scripts/unlock-mcp.mjs), run as a locked chat runs it, against a stand-in hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { lockedAcpServers } from '../server/locked-gemini.ts';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/unlock-mcp.mjs');

test('one plain reason goes to the hub that started the chat, and its word comes back', async (t) => {
  const asked: { url?: string; body: any }[] = [];
  let answer: [number, string] = [200, JSON.stringify({ armed: true, message: 'Ask them.' })], slow = false;
  const hub = http.createServer((req, res) => { let s = ''; req.on('data', (d) => { s += d; }); req.on('end', () => { asked.push({ url: req.url, body: JSON.parse(s) }); if (slow) return; res.writeHead(answer[0]); res.end(answer[1]); }); });
  await new Promise<void>((done) => hub.listen(0, '127.0.0.1', done));
  const env = { SB_LOCKED_URL: `http://127.0.0.1:${(hub.address() as any).port}`, SB_LOCKED_SID: 'chat', SB_LOCKED_TOKEN: 'proof' };
  const start = (e: object) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...e }, stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => { child.kill(); });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const say = (m: object) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); };
    const ask = async (method: string, params: object = {}) => { say({ id: 1, method, params }); return JSON.parse((await lines.next()).value!).result; };
    const call = async (args: object) => { const r = await ask('tools/call', { name: 'request_unlock', arguments: args }); return [!!r.isError, r.content[0].text]; };
    return { say, ask, call };
  };
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const p = start(env);
  assert.deepEqual((await p.ask('tools/list')).tools.map((x: any) => x.name), ['request_unlock']);
  assert.deepEqual(await p.call({ reason: ' Read the mail ' }), [false, 'Ask them.']);
  assert.deepEqual(asked, [{ url: '/api/locked/request-unlock', body: { sid: 'chat', token: 'proof', reason: 'Read the mail' } }]);
  for (const reason of ['', ' ', 'x'.repeat(161), 'a\nb', 7, undefined]) assert.match((await p.call({ reason }))[1], /^NOT ASKED: give a reason/);
  assert.equal(asked.length, 1);
  answer = [403, JSON.stringify({ error: 'Not you.' })];
  assert.deepEqual(await p.call({ reason: 'x' }), [true, 'NOT ASKED: Not you. Tell the owner to unlock the phone and ask again.']);
  // Called off on its way: the request is dropped, nobody is answered, and the next call works.
  slow = true;
  const n = asked.length, dropped = new Promise<void>((done) => hub.once('request', (_q, res) => res.on('close', () => done())));
  p.say({ id: 'late', method: 'tools/call', params: { name: 'request_unlock', arguments: { reason: 'x' } } });
  while (asked.length === n) await new Promise((r) => setTimeout(r, 5));
  p.say({ method: 'notifications/cancelled', params: { requestId: 'late' } });
  await dropped;
  slow = false; answer = [200, JSON.stringify({ message: 'Ask them.' })];
  assert.deepEqual(await p.call({ reason: 'x' }), [false, 'Ask them.']);
  for (const gone of Object.keys(env)) assert.match((await start({ ...env, [gone]: '' }).call({ reason: 'x' }))[1], /^NOT ASKED: this chat cannot ask/);
  assert.match((await start({ ...env, SB_LOCKED_URL: 'http://127.0.0.1:1' }).call({ reason: 'x' }))[1], /^NOT ASKED: the hub did not answer/);
});

test('Gemini hands what the unlock is asked with to the server named phone alone', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-unlock-')), f = path.join(dir, 'mcp.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { home: { command: 'home' }, phone: { command: 'phone', env: { A: 'b' } } } }));
  const envOf = (env: Record<string, string>) => lockedAcpServers(f, env).servers.map((s) => s.env);
  assert.deepEqual(envOf({ SB_LOCKED_URL: 'u', SB_LOCKED_SID: 's', SB_LOCKED_TOKEN: 't', OTHER: 'x' }), [[], [{ name: 'A', value: 'b' }, { name: 'SB_LOCKED_URL', value: 'u' }, { name: 'SB_LOCKED_SID', value: 's' }, { name: 'SB_LOCKED_TOKEN', value: 't' }]]);
  assert.deepEqual(envOf({}), [[], [{ name: 'A', value: 'b' }]]);
});
