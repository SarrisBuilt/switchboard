// End-to-end fixture: own daemon, data, port, registry and transient session units.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { claude, codex } from '../test/provider-fixtures.ts';
import { resolveLauncher } from '../server/platform.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-app-smoke-'));
const port = 13000 + Math.floor(Math.random() * 15000);
const cwd = path.join(dir, 'work'); fs.mkdirSync(cwd);
const id = crypto.randomUUID(), first = crypto.randomUUID();
const claudeDir = path.join(dir, 'claude-data');
const project = path.join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(dir, 'claude'), claude, { mode: 0o700 });
fs.writeFileSync(path.join(dir, 'codex'), codex, { mode: 0o700 });
const env = { ...process.env, SB_NO_DOTENV: '1', HOME: dir, SB_PORT: String(port), SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'),
  SB_CWD: cwd, SB_CLAUDE_DIR: claudeDir, SB_CLAUDE_BIN: path.join(dir, 'claude'), SB_CODEX_BIN: path.join(dir, 'codex'),
  SB_UNIT_PREFIX: `sb-fixture-${process.pid}`, SB_CONTEXT_CMD: '', SB_USAGE_CMD: '', SB_FLEET_CMD: '', SB_PUBLIC_ORIGIN: '',
  SOURCE: path.join(project, `${id}.jsonl`), AVAILABLE: path.join(dir, 'available'), RPC_LOG: path.join(dir, 'rpc.jsonl') };
let daemon, ws, logs = '', rid = 0, replies = [], notices = [];
const wait = async (fn, ms = 15000) => {
  const until = Date.now() + ms;
  while(Date.now() < until) { const value = await fn(); if(value) return value; await new Promise(r => setTimeout(r, 30)); }
  throw new Error('App fixture timed out');
};
const launch = async () => {
  daemon = spawn(process.execPath, ['server/main.ts'], { cwd: path.resolve(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  daemon.stdout.on('data', s=>logs+=s); daemon.stderr.on('data', s=>logs+=s);
  await wait(async () => { try { return (await fetch(`http://127.0.0.1:${port}/api/state`)).ok; } catch { return false; } });
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
  ws.on('message', s => { const e=JSON.parse(s); if(e.t==='res') replies.push(e); else notices.push(e); });
  await once(ws, 'open');
};
const request = async (t, fields={}) => {
  const n=++rid; ws.send(JSON.stringify({ t, id, rid:n, ...fields }));
  const r=await wait(()=>replies.find(r=>r.rid===n)); assert.equal(r.ok,true,r.error); return r;
};
const state = async () => (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()).sessions.find(s=>s.id===id);
const stopDaemon = async () => { ws?.close(); if(daemon && daemon.exitCode===null){const exit=once(daemon,'exit');daemon.kill('SIGTERM');await exit;} };
try {
  await launch();
  await request('new', { uuid: first, text:'APPROVE', name:'Fixture only', mode:'manual' });
  await wait(async()=> (await state())?.status==='waiting');
  let conv=await request('sub'); assert.equal(conv.interactions.length,1);
  // Restart while Codex is waiting for approval: the shim must keep the turn and question.
  await stopDaemon(); await launch(); conv=await request('sub');
  assert.equal(conv.interactions.length,1,'approval survived daemon restart');
  await request('respond',{ requestId:conv.interactions[0].requestId,response:{behavior:'deny',message:'Fixture denial'} });
  await wait(async()=> (await state())?.status==='idle');
  await wait(async()=> (await request('sub')).items.some(i=>i.text==='Codex answer'));
  conv=await request('sub'); assert.equal(conv.items.filter(i=>i.k==='user'&&i.text==='APPROVE').length,1);
  assert.equal((await state()).provider,'codex');
  // Stop/relaunch the shim and resume the persistent Codex thread.
  await request('stop');
  await request('send',{uuid:crypto.randomUUID(),text:'Second message'});
  await wait(async()=> (await state())?.status==='idle');
  await wait(async()=> (await request('sub')).items.filter(i=>i.text==='Codex answer').length===2);
  // Ask to retry Claude and preserve the whole visible transcript after the return.
  fs.writeFileSync(env.AVAILABLE,'yes'); await request('retryClaude');
  await request('send',{uuid:crypto.randomUUID(),text:'Back to Claude'});
  await wait(async()=> (await state())?.provider==='claude' && (await state())?.status==='idle');
  await wait(async()=> (await request('sub')).items.some(i=>i.text==='Claude resumed'));
  conv=await request('sub');
  assert.deepEqual(conv.items.filter(i=>i.k==='user').map(i=>i.text),['APPROVE','Second message','Back to Claude']);
  console.log(JSON.stringify({ok:true,checks:['quota fallback','visible history','approval across daemon restart','Codex resume','Claude return']}));
} catch(e) { console.error(e.stack); console.error(logs.slice(-6000)); process.exitCode=1; }
finally {
  try { if(ws?.readyState===WebSocket.OPEN) await request('stop'); } catch {}
  await stopDaemon();
  // Each fixture unit is scoped to this process and data directory. A detached shim ends with its session.
  if(resolveLauncher()==='systemd') { const cleanup=spawn('systemctl',['--user','stop',`sb-fixture-${process.pid}-*`],{stdio:'ignore'}); await once(cleanup,'close'); }
  fs.rmSync(dir,{recursive:true,force:true});
}
