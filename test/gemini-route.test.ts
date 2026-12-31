// Auto-pick on a chat Gemini runs, end to end: a page's message over the real socket, the judge, the switch, the real
// engine and shim, and what Google's tool (a stand-in) is told before the prompt. Only systemd-run, claude and agy are fake.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { judgeHead } from './provider-fixtures.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-groute-'));
const script = (name: string, body: string) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return f; };
const RPC = path.join(dir, 'rpc.jsonl'), JUDGED = path.join(dir, 'judged.jsonl');
fs.mkdirSync(path.join(dir, 'bin'));
// Runs what follows the options, detached, as systemd would.
script('bin/systemd-run', `const a = process.argv.slice(2); const i = a.findIndex((x) => !x.startsWith('--'));
require('node:child_process').spawn(a[i], a.slice(i + 1), { detached: true, stdio: 'ignore' }).unref();`);
// The judge: "RATE model/effort" in the message is its answer, and no such words is one it cannot give.
const claude = script('claude.cjs', `${judgeHead}const fs = require('node:fs'); const s = fs.readFileSync(0, 'utf8'); const said = s.slice(s.indexOf('MESSAGE TO ROUTE:'));
fs.appendFileSync(${JSON.stringify(JUDGED)}, JSON.stringify(said) + '\\n'); const m = said.match(/RATE (\\w+)\\/(\\w+)/);
answer(m ? JSON.stringify({ model: m[1], effort: m[2], why: 'rated' }) : 'no', !m);`);
const agy = script('agy.cjs', `const fs = require('node:fs'); const out = (e) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...e }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const e = JSON.parse(l);
  fs.appendFileSync(${JSON.stringify(RPC)}, JSON.stringify({ pid: process.pid, method: e.method, model: e.params?.modelId, said: e.params?.prompt?.at(-1).text }) + '\\n');
  if (e.method === 'session/new') out({ id: e.id, result: { sessionId: 's-' + process.pid } });
  else if (e.id !== undefined) out({ id: e.id, result: e.method === 'session/prompt' ? { stopReason: 'end_turn' } : {} }); });`);
const policy = script('policy.cjs', `console.log(JSON.stringify({ model: 'haiku', effort: null }));`);
Object.assign(process.env, {
  HOME: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'), SB_LAUNCHER: 'systemd', SB_PORT: String(port), SB_CWD: dir, SB_CLAUDE_DIR: path.join(dir, '.claude'),
  SB_CLAUDE_BIN: claude, SB_GEMINI_BIN: agy, SB_GEMINI_MODEL: '', SB_GEMINI_RULES: path.join(dir, 'rules.md'), SB_ROUTER_CMD: `${process.execPath} ${policy}`, SB_CONTEXT_CMD: '', SB_PUBLIC_ORIGIN: '', SB_POLICY_RESOLVER: path.join(dir, 'none.mjs'),
});
fs.writeFileSync(path.join(dir, 'rules.md'), 'Rules');
const { config } = await import('../server/config.ts');
const { meta, prefs } = await import('../server/db.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');

const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
const server = startServer(catalog, engine, new Ownership(registry, engine));
if (!server.listening) await once(server, 'listening');
meta.set('boss', 'gemini');
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
await once(ws, 'open');
after(async () => {
  for (const id of [...engine.runtimes.keys()]) await engine.stop(id).catch(() => {});
  ws.close(); await server.shutdown(500); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let rid = 0;
const waits = new Map<number, (m: any) => void>();
ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); });
const ask = async (m: object) => { const r = ++rid; const got = await new Promise<any>((done) => { waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); }); assert.equal(got.ok, true, got.error); return got; };
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const judged = () => lines(JUDGED).length;
/** Sends one message and waits for its turn to end: every model id agy was given before that prompt since the last one, the id in force at the prompt, and the process. */
async function say(id: string, text: string, extra: object = {}) {
  const from = lines(RPC).length, calls = judged();
  await ask({ t: engine.runtimes.has(id) ? 'send' : 'new', id, uuid: randomUUID(), text, ...extra });
  for (const end = Date.now() + 15_000; !(lines(RPC).slice(from).some((e) => e.said === text) && engine.isSettled(id));) {
    if (Date.now() > end) throw new Error(`no turn for: ${text}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  const all = lines(RPC), at = all.findLastIndex((e) => e.said === text), pid = all[at].pid;
  const set = (xs: any[]) => xs.filter((e) => e.pid === pid && e.method === 'session/set_model').map((e) => e.model);
  assert.deepEqual(set(all.slice(at)), [], 'nothing is switched after the prompt');
  return { switched: set(all.slice(from, at)), on: set(all.slice(0, at)).at(-1), pid, judged: judged() - calls };
}
const row = (id: string) => { const p = prefs.get(id)!; return [p.model, p.effort, p.route_pin]; };
const VOICE = '\n\n(Sent by voice. The first lines of your reply are read aloud.)';

test('a new Gemini chat on Auto: the level is in force before its first prompt, and follows each message in the running process', async () => {
  const id = randomUUID();
  const cold = await say(id, 'RATE fable/xhigh plan the launch', { model: 'auto', effort: 'low' });
  assert.deepEqual([cold.switched, cold.judged], [['gemini-4-neon-xhigh'], 1], 'started on it, never on another first');
  assert.deepEqual(row(id), ['gemini-4-neon', 'xhigh', 0]);
  assert.deepEqual([catalog.view(id)!.autoRoute, catalog.view(id)!.routeNote], [true, 'gemini-4-neon · xhigh: rated']);

  const lights = await say(id, `Gemini, turn the lights off.${VOICE}`);
  assert.deepEqual(lights, { switched: ['gemini-4-neon-low'], on: 'gemini-4-neon-low', pid: cold.pid, judged: 0 }, 'no judge, same process');
  assert.deepEqual((await say(id, `RATE sonnet/low turn it all off${VOICE}`)), { switched: [], on: 'gemini-4-neon-low', pid: cold.pid, judged: 1 }, 'the same level is not set again');
  assert.equal((await say(id, 'RATE opus/high now fix the parser')).on, 'gemini-4-neon-high');
  const failed = await say(id, 'the judge has no answer to this');
  assert.deepEqual([failed.switched, failed.on, failed.judged], [[], 'gemini-4-neon-high', 1], 'no rating: it stays');
  assert.equal(engine.runtimes.get(id)!.effort, 'high');
  assert.equal(catalog.view(id)!.routeNote, 'gemini-4-neon · high: auto-pick could not decide');
  await say(id, `Lights on.${VOICE}`);
  assert.equal((await say(id, `the judge has no answer to this either${VOICE}`)).on, 'gemini-4-neon-medium', 'and it does not stay as low as the lights');
});

test('a spoken new chat with nothing picked is on Auto, also where no judge is set up', async () => {
  const a = randomUUID();
  const first = await say(a, `Tell me a joke.${VOICE}`);
  assert.deepEqual([first.switched, first.judged, row(a)], [['gemini-4-neon-low'], 0, ['gemini-4-neon', 'low', 0]]);
  const cmd = config.routerCmd;
  config.routerCmd = [];
  try {
    const b = randomUUID(), c = randomUUID();
    assert.equal((await say(b, `Turn the fan on.${VOICE}`)).on, 'gemini-4-neon-low');
    const next = await say(b, 'Now the hard part');
    assert.deepEqual([next.on, next.judged], ['gemini-4-neon-high', 0], 'the low level of the fan does not stick');
    const yes = await say(b, `Yes.${VOICE}`);
    assert.deepEqual([yes.switched, yes.on], [[], 'gemini-4-neon-high'], 'a spoken approval keeps the level of what it approves');
    const d = randomUUID(); // as the page asks for it
    assert.equal((await say(d, `Turn the fan off.${VOICE}`, { model: 'auto' })).on, 'gemini-4-neon-low');
    assert.deepEqual(row(d), ['gemini-4-neon', 'low', 0]);
    assert.equal(catalog.view(b)!.autoRoute, null, 'no switch is offered where there is no judge');
    await say(c, 'Typed, nothing picked');
    assert.deepEqual(row(c), [null, null, 1], 'as before: the default, held');
  } finally { config.routerCmd = cmd; }
});

test('a typed new chat with nothing picked is on Auto; a model or a level picked by hand is held', async () => {
  const a = randomUUID();
  await say(a, 'RATE sonnet/medium look this up');
  assert.deepEqual(row(a), ['gemini-4-neon', 'medium', 0]);
  for (const [picked, on, stored] of [
    [{ model: 'gemini-4-carbon' }, 'gemini-4-carbon-high', ['gemini-4-carbon', null, 1]],
    [{ model: 'gemini-4-carbon', effort: 'low' }, 'gemini-4-carbon-low', ['gemini-4-carbon', 'low', 1]],
    [{ effort: 'medium' }, 'gemini-4-neon-medium', [null, 'medium', 1]],
  ] as const) {
    const id = randomUUID();
    const r = await say(id, 'RATE fable/max everything', picked);
    assert.deepEqual([r.on, r.judged, row(id)], [on, 0, stored], JSON.stringify(picked));
    assert.equal((await say(id, `Turn the lights off.${VOICE}`)).on, on, 'nor by a small command');
    assert.equal(catalog.view(id)!.autoRoute, false);
  }
  // Picked in the running chat: Auto lets go of it, until it is switched on again.
  await ask({ t: 'effort', id: a, effort: 'xhigh' });
  const held = await say(a, `Turn the lights off.${VOICE}`);
  assert.deepEqual([held.on, held.judged, row(a)[2]], ['gemini-4-neon-xhigh', 0, 1]);
  await ask({ t: 'autoroute', id: a, on: true });
  assert.equal((await say(a, `Turn the lights off.${VOICE}`)).on, 'gemini-4-neon-low');
});

test('an approval keeps the level of the work it sets off', async () => {
  const id = randomUUID();
  await say(id, 'RATE opus/xhigh what would you do?', { model: 'auto' });
  fs.writeFileSync(claude, fs.readFileSync(claude, 'utf8').replace('said.match(', "['', 'sonnet', 'low'] || said.match(")); // whatever it reads, light work
  const yes = await say(id, 'yes');
  assert.deepEqual([yes.switched, yes.on, yes.judged], [[], 'gemini-4-neon-xhigh', 1]);
  assert.equal(catalog.view(id)!.routeNote, 'gemini-4-neon · xhigh: approval, effort kept');
  assert.equal((await say(id, 'thanks, and that other thing')).on, 'gemini-4-neon-low');
});
