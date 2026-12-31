// The live socket itself: big messages go out compressed, and a page can ask whether its line still works (server/http.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ws-'));
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '' });
const { startServer } = await import('../server/http.ts');

const long = Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}`, firstPrompt: 'Please look at the numbers. '.repeat(20), lastPrompt: 'And once more. '.repeat(20), archived: i % 2 === 0 }));
const catalog = Object.assign(new EventEmitter(), { list: () => long, open() { return null; }, close() {}, conv: async () => null, view: () => null, transcriptPath: () => null, touch() {}, cutFor: () => null, viewing: () => false });
const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true });

/** A page's socket with its hello, and every byte that came in on its line. */
async function page(opts: object, compress = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: compress, ...opts });
  const socket = new Promise<net.Socket>((done) => ws.once('upgrade', (res) => done(res.socket)));
  const heard: any[] = [];
  ws.on('message', (d) => heard.push(JSON.parse(String(d))));
  await once(ws, 'open');
  const got = async (t: string) => { for (const end = Date.now() + 5000; ;) { const m = heard.find((x) => x.t === t); if (m) return m; if (Date.now() > end) throw new Error(`no ${t}`); await new Promise((r) => setTimeout(r, 5)); } };
  return { ws, got, hello: await got('hello'), bytes: (await socket).bytesRead };
}

test('the socket', async (t) => {
  const server = startServer(catalog as any, engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any);
  if (!server.listening) await once(server, 'listening');
  t.after(async () => { await server.shutdown(200); fs.rmSync(dir, { recursive: true, force: true }); });
  const local = { origin: `http://127.0.0.1:${port}` };

  await t.test('the chat list is compressed on the way, with nothing left out of it', async () => {
    const small = await page(local), plain = await page(local, false);
    assert.match(small.ws.extensions, /permessage-deflate/);
    assert.equal(plain.ws.extensions, '', 'a client that does not offer it is served as before');
    assert.deepEqual(small.hello.sessions, long);
    assert.deepEqual(plain.hello.sessions, long);
    assert.ok(small.bytes * 5 < plain.bytes, `${small.bytes} against ${plain.bytes} bytes`);
    small.ws.close(); plain.ws.close();
  });

  await t.test('ping is answered, and needs no chat', async () => {
    const p = await page(local);
    p.ws.send(JSON.stringify({ t: 'ping', rid: 7 }));
    assert.deepEqual(await p.got('res'), { t: 'res', rid: 7, ok: true, pong: true });
    p.ws.close();
  });
});
