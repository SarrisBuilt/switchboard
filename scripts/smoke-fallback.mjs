// A controlled quota error followed by a real subscription-authenticated Codex turn.
// No existing conversation is touched; the model is asked only for a fixed response.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProviderRunner } from '../server/provider.ts';
import { defaultBin } from '../server/platform.ts';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-fallback-smoke-'));
const fake = path.join(dir, 'quota-claude');
const source = path.join(dir, 'claude.jsonl');
fs.writeFileSync(fake, `#!${process.execPath}
const rl = require('node:readline').createInterface({input:process.stdin});
rl.on('line', s => { const e=JSON.parse(s); if(e.type==='user') console.log(JSON.stringify({type:'result',is_error:true,api_error:'usage_limit_reached',api_error_status:429,result:'Controlled quota fixture'})); });
`, { mode: 0o700 });
const id = crypto.randomUUID();
const runner = new ProviderRunner({ id, cwd: dir, bin: fake, args: [], env: { ...process.env },
  fallback: { enabled: true, dataDir: dir, source, codexBin: process.env.SB_CODEX_BIN || defaultBin('codex', os.homedir()), mode: 'manual' } });
let errorTail = '';
runner.on('stderr', s => { errorTail = (errorTail + s).slice(-2500); });
const result = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out after 150 seconds')), 150000);
  runner.on('line', line => { const e = JSON.parse(line); if(e.type==='result'){clearTimeout(timer);resolve(e);} });
  runner.on('exit', code => { if(code) {clearTimeout(timer);reject(new Error(`Session exited: ${code}`));} });
});
try {
  runner.start();
  runner.send(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [
    { type: 'text', text: 'This is a connectivity check. Reply exactly FALLBACK_OK. Do not call tools, read files, or change anything.' },
  ] } }));
  const completed = await result;
  if(completed.is_error) throw new Error(completed.result);
  const entries = fs.readFileSync(runner.journal.file, 'utf8').trim().split('\n').map(JSON.parse);
  const replies = entries.filter(e=>e.type==='assistant').flatMap(e=>e.message?.content??[]).filter(b=>b.type==='text').map(b=>b.text);
  if(!replies.some(s=>s.trim()==='FALLBACK_OK')) throw new Error('Expected connectivity response was not received');
  console.log(JSON.stringify({ ok: true, provider: runner.provider, subscription: 'ChatGPT', reply: 'FALLBACK_OK' }));
} catch(e) { console.error(e.message); if(errorTail) console.error(errorTail); process.exitCode=1; }
finally { await runner.end(); fs.rmSync(dir,{recursive:true,force:true}); }
