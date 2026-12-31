// Which boss a message is for, by the name it opens with (web/src/called.ts), and that the server knows the owner's own names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { DEFAULT_NAMES, called, fullNameOf, nameOf, setNames } from '../web/src/called.ts';

const names = (t: { after(fn: () => void): void }, claude: string, gemini: string, codex = 'Codex') => { setNames({ claude, gemini, codex }); t.after(() => setNames(DEFAULT_NAMES)); };

test('a name counts only as a call: first, after a greeting at most, and whole', () => {
  for (const t of ['Gemini, what is on my calendar?', 'hey Gemini look this up', 'gemini', 'Yo, Gemini, go on', 'Okay, so Gemini, what is next?', '  "Gemini: go']) assert.equal(called(t), 'gemini', t);
  for (const t of ['Claude, fix the build', 'Hey Claude what time is it', 'ok claude.', 'CLAUDE!']) assert.equal(called(t), 'claude', t);
  for (const t of ['Codex, run the tests', 'hey codex what is left']) assert.equal(called(t), 'codex', t);
  for (const t of ['Tell Gemini that is wrong', 'Claudette called', "Claude's answer was wrong", 'Claude’s answer', 'Claude-based plan', 'Geminids tonight', 'What did Claude say?', 'Codexes', 'Cloud storage is full', 'hey hey hey Claude', '']) assert.equal(called(t), null, t);
});

test('the owner\'s own names, with spaces, dashes, marks and one inside the other', (t) => {
  names(t, 'Ada', 'Mr. Max', 'Dex');
  assert.deepEqual([called('Ada, go'), called('hey mr. max take notes'), called('Dex go on'), called('Claude, hello'), called('Mrs Max, go'), called('Adam called')], ['claude', 'gemini', 'codex', null, null, null]);
  assert.deepEqual([nameOf('claude'), fullNameOf('claude'), fullNameOf('codex')], ['Ada', 'Ada (Claude)', 'Dex (Codex)']);
  setNames({ claude: 'Ada', gemini: 'Ada-Bot', codex: 'Codex' });
  assert.deepEqual([called('Ada-Bot, go'), called('ada bot go'), called('Ada, go'), called("Ada-Bot's idea")], ['gemini', 'gemini', 'claude', null], 'the longer one first');
  setNames({ claude: 'Zoë', gemini: 'A(b', codex: 'C++' });
  assert.deepEqual([called('zoë, go'), called('A(b go'), called('C++, go')], ['claude', 'gemini', 'codex']);
});

test('the server starts a chat with the boss its message names, by the names in the settings', async (t) => {
  const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-names-'));
  // Set before the server modules load: they read the environment once.
  Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_DEFAULT_BOSS: 'claude', SB_CLAUDE_NAME: 'Ada', SB_GEMINI_NAME: 'Max', SB_CODEX_NAME: 'Dex' });
  const { startServer } = await import('../server/http.ts');
  t.after(() => setNames(DEFAULT_NAMES));
  const catalog = Object.assign(new EventEmitter(), { list: () => [], open() { return null; }, close() {}, conv: async () => null, view: () => null, transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false });
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true, send: async () => {} });
  const server = startServer(catalog as any, engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any);
  if (!server.listening) await once(server, 'listening');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
  t.after(async () => { ws.terminate(); await server.shutdown(200); fs.rmSync(dir, { recursive: true, force: true }); });
  const heard: any[] = []; ws.on('message', (d) => heard.push(JSON.parse(String(d)))); await once(ws, 'open');
  const by = async (text: string) => {
    const rid = randomUUID(); ws.send(JSON.stringify({ t: 'new', id: randomUUID(), uuid: randomUUID(), text, rid }));
    for (const end = Date.now() + 5000; ;) { const r = heard.find((m) => m.rid === rid); if (r) return r.boss ?? r.error; if (Date.now() > end) throw new Error('no answer'); await new Promise((x) => setTimeout(x, 5)); }
  };
  assert.deepEqual([await by('Max, look this up'), await by('hey Dex, run the tests'), await by('Ada, go on'), await by('Gemini, go on'), await by('Ask Max')], ['gemini', 'codex', 'claude', 'claude', 'claude']);
});
