import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const claude = String.raw`#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline'; import crypto from 'node:crypto';
const out = e => process.stdout.write(JSON.stringify(e)+'\n');
const journal = e => fs.appendFileSync(process.env.SOURCE,JSON.stringify({...e,timestamp:new Date().toISOString()})+'\n');
const arg = n => { const i=process.argv.lastIndexOf(n); return i>=0 ? process.argv[i+1] : null; };
const count = n => process.argv.filter(a=>a===n).length;
let model = arg('--model') || 'claude-fixture'; const effort = arg('--effort');
let mode = process.argv.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : (arg('--permission-mode') || 'default');
if(process.env.LAUNCH_LOG) fs.appendFileSync(process.env.LAUNCH_LOG,JSON.stringify({model,effort,resume:arg('--resume'),fork:process.argv.includes('--fork-session'),bypass:process.argv.includes('--dangerously-skip-permissions'),mode:arg('--permission-mode'),flags:count('--model')+count('--effort'),args:process.argv.slice(2)})+'\n');
const broken = {type:'result',is_error:true,subtype:'error_during_execution',errors:['Connection failed']};
// How a turn ends once the owner interrupts it: as claude does (2.1.330 puts this diagnostic in every one), or with the failure a test names (it lost the race).
const cancelled = {type:'result',is_error:true,subtype:'error_during_execution',errors:['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null']};
let hanging = false, planning = false, beforePlan = mode;
const rl = readline.createInterface({input:process.stdin});
if(process.env.SLOW_EXIT) { process.on('SIGTERM', ()=>{}); rl.on('close', () => setTimeout(()=>process.exit(0), 400)); }
rl.on('line', line => {
 const e=JSON.parse(line);
 if(e.type==='control_request') {
   if(process.env.REJECT && JSON.stringify(e.request).includes(process.env.REJECT)) { out({type:'control_response',response:{request_id:e.request_id,subtype:'error',error:'rejected by the fixture'}}); return; }
   if(e.request?.subtype==='set_model') model=e.request.model||'claude-fixture';
   if(e.request?.subtype==='set_permission_mode') { if(e.request.mode==='plan') beforePlan=mode; mode=e.request.mode; out({type:'system',subtype:'status',permissionMode:mode}); }
   out({type:'control_response',response:{request_id:e.request_id,subtype:'success',response:{}}});
   if(e.request?.subtype==='interrupt' && hanging) { hanging=false;
     const end = () => out(process.env.ON_INTERRUPT ? {type:'result',is_error:true,...JSON.parse(process.env.ON_INTERRUPT)} : cancelled);
     if(process.env.DELAY_INTERRUPT) setTimeout(end, 40); else end(); }
   return; }
 // The owner's answer to the plan: approved, claude goes back to the mode it was in and carries on.
 if(e.type==='control_response' && planning && e.response?.request_id==='plan-1') { planning=false;
   if(e.response.response?.behavior==='allow') { mode=beforePlan; out({type:'system',subtype:'status',permissionMode:mode}); }
   out({type:'result',subtype:'success',is_error:false,usage:{output_tokens:2}}); return; }
 if(e.type!=='user') return;
 journal({...e,parentUuid:null});
 out({type:'system',subtype:'init',model,permissionMode:mode});
 const said = e.message.content.at(-1).text;
 if(said==='HANG') { hanging=true; return; }
 if(said==='BREAK') { out(broken); return; }
 // In plan mode: the plan is put to the owner, with the tool only when the launch allows it.
 if(said==='PLAN') { const tools=arg('--tools'); if(mode!=='plan' || (tools!==null && !tools.split(',').includes('ExitPlanMode'))) { out(broken); return; }
   planning=true; out({type:'control_request',request_id:'plan-1',request:{subtype:'can_use_tool',tool_name:'ExitPlanMode',input:{plan:'Fix the parser'}}}); return; }
 // An answer, then a turn of claude's own (a background task finished) that breaks, runs until it is stopped, or takes the process down.
 if(said==='BG BREAK' || said==='BG HANG' || said==='BG EXIT') {
   out({type:'result',subtype:'success',is_error:false,usage:{output_tokens:2}});
   out({type:'system',subtype:'init',model,permissionMode:mode});
   if(said==='BG HANG') hanging=true; else if(said==='BG EXIT') setTimeout(()=>process.exit(7),150); else out(broken);
   return;
 }
 if(process.env.FABLE_OUT && /fable/.test(model)) {
   out({type:'rate_limit_event',rate_limit_info:{unifiedWindows:{seven_day:{utilization:0.3,resetsAt:Date.now()/1000+86400},seven_day_overage_included:{utilization:1,resetsAt:Date.now()/1000+86400}}}});
   out({type:'result',is_error:true,subtype:'success',api_error_status:429,api_error:'usage_limit_reached',result:"You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage"});
   return;
 }
 if(process.env.BG) out({type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'still-running'}]});
 if(!fs.existsSync(process.env.AVAILABLE)) {
   if(process.env.PARTIAL) journal({type:'assistant',uuid:crypto.randomUUID(),message:{id:'old-tool',content:[{type:'tool_use',id:'done-once',name:'Write',input:{file_path:'/example',content:'already done'}}]}});
   if(process.env.PARTIAL) journal({type:'user',uuid:crypto.randomUUID(),message:{content:[{type:'tool_result',tool_use_id:'done-once',content:'Written successfully'}]}});
   out({type:'rate_limit_event',rate_limit_info:{unifiedWindows:{five_hour:{utilization:1,resetsAt:Date.now()/1000+3600}}}});
   out({type:'result',is_error:true,subtype:'success',api_error_status:429,api_error:process.env.ERROR || 'usage_limit_reached',result:process.env.ERROR ? 'Network throttled' : "You've hit your session limit"});
 } else {
   journal({type:'assistant',uuid:crypto.randomUUID(),message:{id:crypto.randomUUID(),content:[{type:'text',text:'Claude resumed'}]}});
   out({type:'result',subtype:'success',is_error:false,usage:{output_tokens:2}});
 }
});
`;
export const codex = String.raw`#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const out=e=>process.stdout.write(JSON.stringify(e)+'\n');
const log=e=>fs.appendFileSync(process.env.RPC_LOG,JSON.stringify(e)+'\n');
let pending=null, turn=0;
function finish(id) {
 out({method:'item/agentMessage/delta',params:{threadId:'thread-fixture',itemId:'message-'+id,delta:'Codex answer'}});
 out({method:'item/completed',params:{threadId:'thread-fixture',item:{id:'message-'+id,type:'agentMessage',text:'Codex answer'}}});
 out({method:'turn/completed',params:{threadId:'thread-fixture',turn:{id,status:'completed'}}});
}
readline.createInterface({input:process.stdin}).on('line',line=>{
 const e=JSON.parse(line); log(e);
 if(!e.method) { if(pending){ finish(pending); pending=null; } return; }
 const reply=result=>out({id:e.id,result});
 if(e.method==='initialize') reply({});
 else if(e.method==='account/read') reply({account:{type:process.env.AUTH || 'chatgpt'}});
 else if(e.method==='thread/resume' && process.env.LOST) out({id:e.id,error:{message:process.env.LOST}});
 else if(e.method==='thread/start'||e.method==='thread/resume') reply({thread:{id:'thread-fixture'},model:e.params.model||'codex-fixture'});
 else if(e.method==='turn/start') {
   const id='turn-'+(++turn); reply({turn:{id}});
   if(process.env.CRASH){process.exit(7);return;}
   if(e.params.input.some(b=>b.text?.includes('APPROVE'))) {
     pending=id; out({id:700,method:'item/commandExecution/requestApproval',params:{threadId:'thread-fixture',turnId:id,itemId:'tool',command:'touch approved-only'}});
   } else finish(id);
 } else if(e.method==='turn/interrupt') { reply({}); out({method:'turn/completed',params:{threadId:'thread-fixture',turn:{id:pending,...(process.env.FAIL_ON_INTERRUPT ? {status:'failed',error:{message:'Codex broke'}} : {status:'interrupted'})}}}); pending=null; }
});
`;
// Google's tool as an ACP server. The last words of the prompt say how the turn ends; HANG waits for a cancel.
export const agy = String.raw`#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const out=e=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...e})+'\n');
let pending=null;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const e=JSON.parse(line);
 const reply=result=>out({id:e.id,result});
 if(e.method==='session/cancel') { if(pending!==null) out({id:pending,result:{stopReason:process.env.ON_CANCEL||'cancelled'}}); pending=null; }
 else if(e.method==='session/new') reply({sessionId:'gemini-fixture'});
 else if(e.method==='session/prompt') {
   if(process.env.PROMPT_LOG) fs.appendFileSync(process.env.PROMPT_LOG,JSON.stringify(e.params.prompt)+'\n');
   const said=e.params.prompt.at(-1).text;
   if(said==='CRASH') process.exit(7);
   if(said==='HANG') { pending=e.id; return; }
   out({method:'session/update',params:{sessionId:'gemini-fixture',update:{sessionUpdate:'agent_message_chunk',messageId:'m1',content:{type:'text',text:'Gemini answer'}}}});
   reply({stopReason:said==='MAX'?'max_tokens':'end_turn'});
 } else reply({});
});
`;

/**
 * How a stand-in for Claude as a judge starts (server/isolated-runner.ts): signed in with a subscription, and `answer(text, failed)`
 * prints the events of a run that had no tools. What it is asked, and what it says, follow in the script itself.
 */
export const judgeHead = `if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
const answer = (result, is_error = false) => { for (const e of [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }, { type: 'result', subtype: 'success', is_error, result }]) console.log(JSON.stringify(e)); };
`;

/** A ChatGPT access token as Codex keeps one: three base64url parts, and when it ends. Long, as real ones are. */
export const codexToken = (endsAt = Date.now() + 86400_000) => [{ alg: 'RS256' }, { exp: Math.floor(endsAt / 1000), jti: crypto.randomBytes(900).toString('hex') }, crypto.randomUUID()].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
/** What Codex's auth.json holds for a ChatGPT sign-in. */
export const codexAuth = (more: object = {}, tokens: object = {}) => ({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: codexToken(), access_token: codexToken(), refresh_token: 'refresh-token-of-the-owner', account_id: 'account', ...tokens }, last_refresh: '2026-12-01T00:00:00Z', ...more });
/** Signs the stand-in for Codex in, in that home folder. Gives back where the file is. */
export function codexSignIn(home: string, auth: unknown = codexAuth(), mode = 0o600): string {
  const file = path.join(home, '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, typeof auth === 'string' ? auth : JSON.stringify(auth)); fs.chmodSync(file, mode);
  return file;
}
