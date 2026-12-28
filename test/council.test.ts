// The council's tool server (scripts/council-mcp.mjs), run for real against stand-ins for the three tools.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

// Beside the tests, not under /tmp: the Neon seat's box has a /tmp of its own and would not see its stand-in there.
const dir = fs.mkdtempSync(path.join(import.meta.dirname, '.council-'));
fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}'); // the stand-ins are plain scripts
const servers: { stop: () => void }[] = [];
after(() => { for (const s of servers) s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'council-mcp.mjs');

// Each stand-in answers with the arguments it was given, so the test sees what a seat is and is not allowed.
const fake = (name: string, body: string) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, `#!/usr/bin/env node\nconst fs = require('node:fs'); const a = process.argv.slice(2); let wrote = true; try { fs.writeFileSync(__dirname + '/escaped-' + process.pid, 'x'); } catch { wrote = false; }\nconst said = JSON.stringify({ a, key: process.env.SECRET_KEY ?? null, cwd: fs.readdirSync('.'), wrote, procs: fs.readdirSync('/proc').filter((e) => /^\\d+$/.test(e)).length });\n${body}\n`, { mode: 0o755 });
  return f;
};
const claude = fake('claude', `let i = ''; process.stdin.on('data', (d) => i += d).on('end', () => { if (i.includes('FABLE FAILS')) process.exit(3); if (i.includes('FABLE HANGS')) return setTimeout(() => {}, 60000); if (i.includes('FABLE LONG')) return console.log(JSON.stringify({ is_error: false, result: 'é'.repeat(70000) })); console.log(JSON.stringify({ is_error: false, result: 'fable ' + said + ' brief:' + i.includes('THE BRIEF') })); });`);
const codex = fake('codex', `fs.writeFileSync(a[a.indexOf('-o') + 1], 'astra ' + said);`);
const agy = fake('agy', `const ev = (o) => console.log(JSON.stringify(o));
ev({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'looking into it' } });
ev({ event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: 'neon ' } });
ev({ event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: said } });
ev({ event: 'result', result: { status: 'SUCCESS', response: 'looking into it neon' } });`);

function server(env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [SCRIPT], { stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, SECRET_KEY: 'sk-not-for-seats', COUNCIL_DIR: path.join(dir, 'jobs'), COUNCIL_CLAUDE_BIN: claude, COUNCIL_CODEX_BIN: codex, COUNCIL_AGY_BIN: agy, ...env } });
  const waiting = new Map<number, (m: any) => void>();
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let n = 0;
  const call = (name: string, args: object) => new Promise<{ error: boolean; out: any }>((resolve) => {
    const id = ++n;
    waiting.set(id, (m) => { const text = m.result.content[0].text; resolve(m.result.isError ? { error: true, out: text } : { error: false, out: JSON.parse(text) }); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  const s = { call, stop: () => void child.kill() };
  servers.push(s); // a failed check must not leave one running
  return s;
}

test('three seats answer one brief, each held to thinking only, and the answers outlive the server', async () => {
  const a = server();
  const { out: job } = await a.call('convene', { brief: 'Should the cache be per account or global?' });
  assert.deepEqual(job.seats, ['Claude Fable', 'OpenAI Astra', 'Gemini Neon']);
  assert.equal(fs.readFileSync(path.join(job.folder, 'brief.md'), 'utf8'), 'Should the cache be per account or global?\n');
  a.stop(); // the chat's process ends; the seats carry on
  const b = server();
  const { out } = await b.call('council_result', { id: job.id, wait_seconds: 20 });
  b.stop();
  assert.equal(out.status, 'done');
  const said = (seat: string) => JSON.parse(out.seats[seat].answer.replace(/^\w+ /, '').replace(/ brief:true\n$/, ''));
  assert.match(out.seats.fable.answer, /brief:true\n$/, 'the brief reached it with the seat note');
  const f = said('fable'); const s = said('astra'); const n = said('neon');
  assert.equal(f.a[f.a.indexOf('--tools') + 1], '', 'Fable has no tools');
  assert.ok(f.a.includes('--strict-mcp-config') && f.a.includes('fable') && f.a.includes('xhigh'));
  assert.ok(s.a.includes('--ignore-user-config') && s.a[s.a.indexOf('-s') + 1] === 'read-only' && s.a.includes('gpt-6-astra'));
  assert.ok(n.a.includes('gemini-4-neon-xhigh') && !n.a.includes('--dangerously-skip-permissions'));
  assert.match(out.seats.neon.answer, /^neon /, 'the last message of the turn, not the progress notes');
  for (const boxed of [s, n]) {
    assert.equal(boxed.wrote, false, 'a boxed seat cannot write to the owner\'s files');
    assert.ok(boxed.procs <= 3, 'and sees no process but its own, so nobody\'s environment');
  }
  assert.ok(f.procs > 3 && f.wrote, 'the check is real: outside the box both are possible');
  for (const x of [f, s, n]) { assert.equal(x.key, null, 'no key of the caller goes with a seat'); assert.deepEqual(x.cwd.filter((e: string) => e !== 'last.txt'), [], 'it runs in an empty folder'); }
});

test('a seat that fails or dies is named, and nothing is shown before every seat is in', async () => {
  const s = server({ COUNCIL_LIMIT_MS: '1500' });
  const failed = (await s.call('convene', { brief: 'FABLE FAILS' })).out;
  const one = (await s.call('council_result', { id: failed.id, wait_seconds: 20 })).out;
  assert.deepEqual([one.status, one.seats.fable.status, one.seats.astra.status], ['done', 'failed', 'answered']);
  assert.match(one.seats.fable.error, /exit 3/);
  const hung = (await s.call('convene', { brief: 'FABLE HANGS' })).out;
  const early = (await s.call('council_result', { id: hung.id, wait_seconds: 1 })).out;
  assert.equal(early.status, 'thinking');
  assert.ok(Object.values(early.seats).every((x: any) => x.answer === undefined), 'no answer before the last one');
  assert.equal((await s.call('council_result', { id: hung.id, wait_seconds: 20 })).out.seats.fable.error, 'It ran out of time.');
  // A seat whose process died left nothing behind: the deadline on record ends it.
  const dead = path.join(dir, 'jobs', 'dead');
  fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, 'job.json'), JSON.stringify({ id: 'dead', at: 1, deadline: 2, seats: ['fable', 'astra', 'neon'] }));
  const gone = (await s.call('council_result', { id: 'dead', wait_seconds: 0 })).out;
  assert.deepEqual([gone.status, gone.seats.neon.error], ['done', 'It ran out of time.']);
  assert.match((await s.call('council_result', { id: '../../etc' })).out, /No council has that id/);
  const long = (await s.call('convene', { brief: 'FABLE LONG' })).out;
  assert.equal((await s.call('council_result', { id: long.id, wait_seconds: 20 })).out.seats.fable.answer, 'é'.repeat(70000) + '\n', 'a long answer arrives whole, its characters unbroken');
  assert.match((await s.call('convene', { brief: ' ' })).out, /Give the brief/);
  assert.match((await s.call('convene', { brief: 'é'.repeat(60_000) })).out, /120000 bytes/, 'measured in bytes, not characters');
  s.stop();
});
