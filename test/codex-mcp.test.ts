// Codex as a tool of a Claude or Gemini chat: scripts/codex-mcp.mjs run for real over its own stdio against a stand-in for Codex
// (what it is started with, what it is never given, what is refused), and which chats get it (server/config.ts, crew.ts, engine.ts, provider.ts).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { codexAuth, codexSignIn, codexToken } from './provider-fixtures.ts';

const REPO = path.resolve(import.meta.dirname, '..'), SCRIPT = path.join(REPO, 'scripts', 'codex-mcp.mjs');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-mcp-')));
const LOG = path.join(dir, 'log.jsonl'), TMP = path.join(dir, 'tmp'), root = path.join(dir, 'work'), outside = path.join(dir, 'outside');
for (const d of [TMP, path.join(root, 'sub'), outside, path.join(dir, 'work-other')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(root, 'a.txt'), 'a'); fs.symlinkSync(outside, path.join(root, 'out')); fs.symlinkSync('sub', path.join(root, 'in')); fs.symlinkSync(path.join(dir, 'nowhere'), path.join(root, 'dangling'));

// Set before the server modules load: they read the environment once.
delete process.env.SB_CODEX_MCP;
Object.assign(process.env, { SB_NO_DOTENV: '1', SB_DATA: path.join(dir, 'data'), SB_CLAUDE_ARGS: '', SB_POLICY_RESOLVER: '' });
const { CODEX_NEVER, snapshotCodexAuth } = await import('../server/isolated-runner.ts');
const { config, codexMcpSetting } = await import('../server/config.ts');
const crew = await import('../server/crew.ts');
const { prefs } = await import('../server/db.ts');
const { buildClaudeLaunch } = await import('../server/engine.ts');
const { acpServers, mcpConfig, ownCodexServer } = await import('../server/provider.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');

const REFRESH = 'refresh-token-of-the-owner', LIVE_KEY = 'sk-put-there-meanwhile', JOBS = path.join(dir, 'data', 'codex-auth');
/** A token of the same long kind, that a job under way finds itself with. */
const ROTATED = codexToken();
// The stand-in. How it is signed in is the name of its home folder; what it does is in the words it is given ("DO <what>").
const codex = path.join(dir, 'codex');
fs.writeFileSync(codex, `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process'), args = process.argv.slice(2), at = process.env.HOME.split('/').pop();
const log = (e) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(e) + '\\n'), out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
const env = Object.keys(process.env).sort(), own = process.env.CODEX_HOME + '/auth.json';
const mine = () => ({ home: process.env.CODEX_HOME, auth: JSON.parse(fs.readFileSync(own, 'utf8')), modes: [fs.statSync(process.env.CODEX_HOME), fs.statSync(own)].map((s) => (s.mode & 0o777).toString(8)) });
// Somebody signs Codex in with an API key, in the owner's own folder, at the very moment it is asked how it is signed in.
const swap = () => { if (at === 'swap') { const live = process.env.HOME + '/.codex/auth.json'; fs.writeFileSync(live + '.new', JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: ${JSON.stringify(LIVE_KEY)} }), { mode: 0o600 }); fs.renameSync(live + '.new', live); } };
const rotate = () => { const a = JSON.parse(fs.readFileSync(own, 'utf8')); a.tokens.access_token = ${JSON.stringify(ROTATED)}; fs.writeFileSync(own, JSON.stringify(a)); return a.tokens.access_token; };
if (args[0] === 'login') { swap(); console.error(at === 'api' ? 'Logged in using an API key - sk-x' : at === 'out' ? 'Not logged in' : 'Logged in using ChatGPT'); process.exit(at === 'out' ? 1 : 0); }
if (args[0] === 'app-server') {
  log({ asked: args, env, ...mine() });
  if (at === 'mute') process.exit(3);
  require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const e = JSON.parse(l);
    if (e.method === 'initialize') out({ id: e.id, result: {} });
    if (e.method === 'account/read') swap(), out({ id: e.id, result: { account: at === 'out' ? null : at === 'api' ? { type: 'apiKey' } : { type: 'chatgpt', email: 'owner@example.com', planType: 'pro' } } });
  });
} else {
  const said = fs.readFileSync(0, 'utf8'), last = args.includes('-o') ? args[args.indexOf('-o') + 1] : null;
  log({ exec: args, said, env, ...mine(), cwd: process.cwd(), pid: process.pid, mode: last && (fs.statSync(require('node:path').dirname(last)).mode & 0o777).toString(8) });
  if (said.includes('DO HANG')) { log({ pid: cp.spawn('sleep', ['60'], { stdio: 'inherit' }).pid }); setInterval(() => {}, 1000); }
  else if (said.includes('DO FAIL')) { console.error('usage limit, ' + ${JSON.stringify(REFRESH)}); process.exit(1); }
  else if (said.includes('DO NOTHING')) process.exit(0);
  else if (said.includes('DO SPLIT')) { // on stderr, in pieces: the token begins well before the last 2,000 characters and ends inside them
    const t = rotate(), parts = ['e'.repeat(3000) + ' ' + t.slice(0, 700), t.slice(700, 1500), t.slice(1500) + ' the end'];
    const next = () => { const p = parts.shift(); if (p === undefined) process.exit(1); process.stderr.write(p, () => setTimeout(next, 30)); }; next();
  }
  else if (said.includes('DO FLOOD')) { const t = rotate(); process.stderr.write('e'.repeat((256 << 10) - 500) + t, () => setTimeout(() => process.stderr.write(t.slice(900) + ' the end', () => process.exit(1)), 30)); }
  else if (said.includes('DO ROTATE')) { const text = 'y'.repeat(199900) + ' ' + rotate() + ' ' + 'z'.repeat(1000); if (last) fs.writeFileSync(last, text); else { out({ type: 'item.completed', item: { type: 'agent_message', text } }); out({ type: 'turn.completed' }); } }
  else if (last) fs.writeFileSync(last, said.includes('DO LONG') ? 'x'.repeat(300000) : said.includes('DO LEAK') ? 'I found ' + ${JSON.stringify(REFRESH)} + ' and sk-inherited-openai' : 'All done.\\n');
  else { out({ type: 'item.completed', item: { type: 'agent_message', text: 'No findings.' } }); out({ type: 'turn.completed' }); }
}
`, { mode: 0o755 });
const SECRETS = { OPENAI_API_KEY: 'sk-inherited-openai', CODEX_API_KEY: 'sk-inherited-codex', OPENAI_BASE_URL: 'http://127.0.0.1:1', CODEX_ACCESS_TOKEN: 'inherited-access-token', ANTHROPIC_API_KEY: 'sk-inherited-claude' };
for (const h of ['chatgpt', 'api', 'out', 'mute']) codexSignIn(path.join(dir, h)); // the file is in order: what Codex itself says of it differs

type Answer = { error: boolean; text: string; out: any };
const servers: { stop: () => void }[] = [];
after(() => { for (const s of servers) s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
/** The server as the hub starts it, for a Codex signed in as `who`. */
function server(who = 'chatgpt', more: Record<string, string> = {}) {
  const child = spawn(process.execPath, [SCRIPT], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'],
    env: { HOME: path.join(dir, who), PATH: process.env.PATH, TMPDIR: TMP, CODEX_BIN: codex, SB_CODEX_MCP_ROOT: root, SB_DATA: path.join(dir, 'data'), ...SECRETS, ...more } });
  const waiting = new Map<number, (m: any) => void>();
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let n = 0;
  const ask = (method: string, params: object = {}) => new Promise<any>((done) => { const id = ++n; waiting.set(id, done); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  const call = async (name: string, args: object = {}): Promise<Answer> => {
    const { result } = await ask('tools/call', { name, arguments: args }), text = result.content[0].text;
    return { error: result.isError === true, text, out: result.isError ? null : JSON.parse(text) };
  };
  const s = { ask, call, child, stop: () => void child.kill() };
  servers.push(s); // a failed check must not leave one running
  return s;
}
const log = (): any[] => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fresh = () => fs.rmSync(LOG, { force: true });
const execs = () => log().filter((e) => e.exec);
const flag = (a: string[], name: string) => a[a.indexOf(name) + 1];
const running = (pid: number) => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { try { process.kill(pid, 0); return !fs.existsSync('/proc/self'); } catch { return false; } } };
const until = async (fn: () => boolean, what: string) => { for (const end = Date.now() + 8000; !fn();) { if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); } };
const pids = () => log().map((e) => e.pid).filter(Boolean);
/** No piece of a token of 12 characters or more is in a text. */
const noPiece = (text: string, token: string) => { for (let i = 0; i + 12 <= token.length; i++) assert.ok(!text.includes(token.slice(i, i + 12)), `a piece from ${i} on`); };
const jobs = () => (fs.existsSync(JOBS) ? fs.readdirSync(JOBS) : []);
const NO_LOGIN = /needs a ChatGPT subscription login/;

test('it introduces itself and has four tools, each saying what it takes', async () => {
  const s = server();
  assert.equal((await s.ask('initialize')).result.serverInfo.name, 'codex');
  const { tools } = (await s.ask('tools/list')).result;
  assert.deepEqual(tools.map((t: any) => t.name), ['codex_status', 'codex_review', 'codex_second_opinion', 'codex_run']);
  assert.deepEqual(tools.map((t: any) => t.inputSchema.required), [undefined, ['artifact'], ['artifact'], ['prompt']]);
  assert.deepEqual(tools[3].inputSchema.properties.sandbox.enum, ['read-only', 'workspace-write']);
  assert.match((await s.call('codex_result')).text, /No such tool/);
  s.stop();
});

test('codex_status: a ChatGPT sign-in is ready; an API key, none, no answer or no Codex is not, and nothing private is shown', async () => {
  for (const [who, ok, login] of [['chatgpt', true, 'chatgpt'], ['api', false, 'not chatgpt'], ['out', false, 'none'], ['mute', false, 'unknown']] as const) {
    fresh();
    const s = server(who), { error, out, text } = await s.call('codex_status');
    assert.deepEqual([error, out.ok, out.installed, out.login], [false, ok, true, login], who);
    if (who === 'api' || who === 'out') assert.match(out.note, NO_LOGIN);
    assert.doesNotMatch(text, /owner@example|token-of|sk-/);
    assert.ok(!log()[0].env.some((k: string) => k in SECRETS), 'it is asked without a key at hand');
    s.stop();
  }
  const s = server('chatgpt', { CODEX_BIN: path.join(dir, 'gone') });
  assert.deepEqual([(await s.call('codex_status')).out.installed, (await s.call('codex_run', { prompt: 'x' })).error, (await s.call('codex_review', { artifact: 'x' })).error], [false, true, true]);
  s.stop();
});

test('codex_review and codex_second_opinion: the isolated read-only pass, with what it is for and what goes with it', async () => {
  const s = server();
  for (const [tool, args, kind, cwd] of [['codex_review', {}, 'code', root], ['codex_second_opinion', { cwd: 'sub' }, 'plan', path.join(root, 'sub')], ['codex_review', { kind: 'fact', cwd: path.join(root, 'in'), model: 'gpt-5.6-luna', effort: 'low' }, 'fact', path.join(root, 'sub')]] as [string, any, string, string][]) {
    fresh();
    const { out, text } = await s.call(tool, { artifact: 'THE ARTIFACT', goal: 'THE GOAL', context: 'THE CONTEXT', ...args });
    assert.deepEqual(out, { ok: true, provider: 'codex', model: args.model ?? 'gpt-6-astra', effort: args.effort ?? 'xhigh', kind, text: 'No findings.' }, text);
    const [e] = execs();
    assert.equal(e.cwd, cwd);
    assert.deepEqual([flag(e.exec, '-s'), flag(e.exec, '-m'), e.exec.includes('--ignore-user-config'), e.exec.includes('shell_tool')], ['read-only', out.model, true, true]);
    assert.ok(e.exec.some((a: string) => a.startsWith('mcp_servers={review_fs=') && a.includes(JSON.stringify(cwd))), 'it reads through the server held to that folder');
    for (const part of ['THE GOAL', 'THE CONTEXT', 'THE ARTIFACT', 'You are an independent reviewer']) assert.ok(e.said.includes(part), part);
    assert.ok(!e.env.some((k: string) => k in SECRETS));
  }
  assert.match((await s.call('codex_review', { artifact: 'DO FAIL' })).text, /^The work was not reviewed\./);
  s.stop();
});

test('nothing starts without a ChatGPT sign-in, outside the folder, or on an argument it does not know', async () => {
  fresh();
  for (const who of ['api', 'out']) {
    const s = server(who);
    for (const [tool, args] of [['codex_review', { artifact: 'x' }], ['codex_second_opinion', { artifact: 'x' }], ['codex_run', { prompt: 'x' }]] as const) {
      const r = await s.call(tool, args);
      assert.ok(r.error, `${who} ${tool}`); assert.match(r.text, NO_LOGIN);
    }
    s.stop();
  }
  const mute = server('mute');
  assert.match((await mute.call('codex_run', { prompt: 'x' })).text, /did not say how it is signed in/);
  mute.stop();

  const s = server();
  for (const cwd of [outside, '..', path.join(root, '..', 'work-other'), 'out', path.join(root, 'out'), 'in/../../outside', '/']) for (const [tool, args] of [['codex_review', { artifact: 'x' }], ['codex_second_opinion', { artifact: 'x' }], ['codex_run', { prompt: 'x' }]] as const) {
    const r = await s.call(tool, { ...args, cwd });
    assert.ok(r.error, `${tool} ${cwd}`); assert.match(r.text, /leads out of the folder/, cwd);
  }
  for (const [args, why] of [[{ cwd: 'gone' }, /is not there/], [{ cwd: 'dangling' }, /is not there/], [{ cwd: 'a.txt' }, /not a folder/], [{ cwd: 7 }, /must be a string/],
    ...['danger-full-access', 'none', '', 'Read-Only', true].map((sandbox) => [{ sandbox }, /sandbox must be one of: read-only, workspace-write/]),
    [{ effort: 'high" -c x="y' }, /effort must be one of/], [{ model: '--dangerously-bypass-approvals-and-sandbox' }, /not a Codex model/], [{ model: 'opus' }, /not a Codex model/], [{ timeout_seconds: 1.5 }, /whole number/], [{ prompt: ' ' }, /must not be empty/]] as [object, RegExp][]) {
    const r = await s.call('codex_run', { prompt: 'x', ...args });
    assert.ok(r.error, JSON.stringify(args)); assert.match(r.text, why);
  }
  assert.match((await s.call('codex_review', { artifact: 'x', kind: 'essay' })).text, /kind must be one of/);
  assert.match((await s.call('codex_review', {})).text, /artifact is required/);
  assert.deepEqual(execs(), [], 'Codex was never started');
  s.stop();
});

test('codex_run: in its sandbox, on the subscription, with nothing of the owner\'s setup and nothing left behind', async () => {
  const s = server();
  for (const [args, sandbox, cwd] of [[{}, 'read-only', root], [{ sandbox: 'read-only', cwd: 'in' }, 'read-only', path.join(root, 'sub')], [{ sandbox: 'workspace-write', cwd: 'sub', model: 'gpt-5.5', timeout_seconds: 20 }, 'workspace-write', path.join(root, 'sub')]] as [any, string, string][]) {
    fresh();
    const { out, text } = await s.call('codex_run', { prompt: 'THE TASK', ...args });
    assert.deepEqual(out, { ok: true, provider: 'codex', model: args.model ?? 'gpt-6-astra', effort: 'xhigh', sandbox, cwd, text: 'All done.' }, text);
    assert.ok(log()[0].asked, 'the sign-in is asked before it starts');
    const [e] = execs(), a: string[] = e.exec;
    assert.deepEqual([e.said, e.cwd, e.mode, a[0], a.at(-1)], ['THE TASK', cwd, '700', 'exec', '-']);
    assert.deepEqual([a.filter((x) => x === '-s').length, flag(a, '-s'), flag(a, '--cd'), flag(a, '-m')], [1, sandbox, cwd, out.model]);
    for (const f of ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--ephemeral', 'web_search="disabled"', 'mcp_servers={}', 'model_reasoning_effort="xhigh"']) assert.ok(a.includes(f), f);
    assert.deepEqual(a.filter((_x, i) => a[i - 1] === '--disable'), ['apps', 'plugins', 'remote_plugin', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'in_app_browser', 'multi_agent']);
    assert.ok(!e.env.some((k: string) => k in SECRETS || k.startsWith('SB_')), e.env.join());
    assert.deepEqual([fs.readdirSync(TMP), jobs()], [[], []], 'its folders are gone');
  }
  // The same list the council's Codex seat has.
  const council = fs.readFileSync(path.join(REPO, 'scripts', 'council-mcp.mjs'), 'utf8').match(/const CODEX_OFF = \[(.*)\];/)![1];
  assert.deepEqual(council.split(', ').map((x) => x.slice(1, -1)), CODEX_NEVER);

  const leak = await s.call('codex_run', { prompt: 'DO LEAK' });
  assert.equal(leak.out.text, 'I found [REDACTED] and [REDACTED]');
  const failed = await s.call('codex_run', { prompt: 'DO FAIL', sandbox: 'workspace-write' });
  assert.ok(failed.error); assert.match(failed.text, /exit 1.*What it changed until then is still there.*usage limit, \[REDACTED\]/s);
  assert.match((await s.call('codex_run', { prompt: 'DO NOTHING' })).text, /gave no answer \(exit 0\)/);
  const long = (await s.call('codex_run', { prompt: 'DO LONG' })).out.text;
  assert.ok(long.length < 201_000 && /\[Cut here: 300000 characters in all\.\]$/.test(long));
  s.stop();
});

test('out of time, or the chat gone: Codex and all it started are killed, and its folder with them', async () => {
  fresh();
  const s = server();
  const r = await s.call('codex_run', { prompt: 'DO HANG', timeout_seconds: 1 });
  assert.ok(r.error); assert.match(r.text, /ran out of time/);
  assert.equal(pids().length, 2);
  await until(() => !pids().some(running), 'the group to be gone');
  assert.deepEqual([fs.readdirSync(TMP), jobs()], [[], []]);

  const leave: [ReturnType<typeof server>, (c: typeof s.child) => void][] = [[s, (c) => c.stdin.end()], [server(), (c) => c.kill('SIGTERM')]];
  for (const [at, go] of leave) {
    fresh();
    void at.call('codex_run', { prompt: 'DO HANG' });
    await until(() => pids().length === 2, 'it to be under way');
    go(at.child);
    await until(() => !pids().some(running), 'the group to be gone');
    await until(() => !fs.readdirSync(TMP).length && !jobs().length, 'its folders to be gone');
  }
});

test('a job is checked and run on one frozen copy of the sign-in: an API key put in its place meanwhile never reaches it', async () => {
  for (const [tool, args] of [['codex_run', { prompt: 'THE TASK' }], ['codex_run', { prompt: 'THE TASK', sandbox: 'workspace-write' }], ['codex_review', { artifact: 'x' }], ['codex_second_opinion', { artifact: 'x' }]] as const) {
    fresh();
    const auth = codexAuth(), live = codexSignIn(path.join(dir, 'swap'), auth), s = server('swap');
    const r = await s.call(tool, args);
    assert.equal(r.error, false, r.text);
    assert.equal(JSON.parse(fs.readFileSync(live, 'utf8')).OPENAI_API_KEY, LIVE_KEY, 'the live one was switched under it');
    const [e] = execs();
    assert.equal(path.dirname(e.home), JOBS); assert.deepEqual(e.modes, ['700', '600']);
    assert.deepEqual([e.auth.auth_mode, e.auth.OPENAI_API_KEY, e.auth.tokens], ['chatgpt', null, { ...auth.tokens, refresh_token: '' }], `${tool}: what was checked, without the token that works only once`);
    for (const l of log()) assert.deepEqual([l.home, l.auth], [e.home, e.auth], 'one copy for the question and the run');
    assert.ok(!JSON.stringify(log()).includes(LIVE_KEY));
    // The next one is asked afresh, and refused.
    fresh();
    const next = await s.call(tool, args);
    assert.ok(next.error); assert.match(next.text, NO_LOGIN);
    assert.deepEqual([log(), jobs()], [[], []], 'Codex was not started at all, and no copy is left');
    s.stop();
  }
});

test('a sign-in file that is not private, not a file, not ChatGPT\'s or about to run out is refused before anything starts, and codex_status says so', async () => {
  const home = path.join(dir, 'file'), file = path.join(home, '.codex', 'auth.json'), soon = (s: number) => codexAuth({}, { access_token: codexToken(Date.now() + s * 1000) });
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const cases: [string, () => void, RegExp, string][] = [
    ['a link', () => { const real = path.join(home, 'elsewhere.json'); codexSignIn(home); fs.renameSync(file, real); fs.symlinkSync(real, file); }, /is a symbolic link/, 'unusable'],
    ['a folder', () => { fs.rmSync(file); fs.mkdirSync(file); }, /not a regular file/, 'unusable'],
    ...[0o644, 0o640, 0o620, 0o602].map((m): [string, () => void, RegExp, string] => [m.toString(8), () => { fs.rmSync(file, { recursive: true, force: true }); codexSignIn(home, codexAuth(), m); }, /is open to other users .*chmod 600/, 'unusable']),
    ['no file', () => fs.rmSync(file), NO_LOGIN, 'none'],
    ['no JSON', () => codexSignIn(home, '{'), /is not JSON/, 'unusable'],
    ['null', () => codexSignIn(home, 'null'), /is not JSON/, 'unusable'],
    ['a key beside it', () => codexSignIn(home, codexAuth({ OPENAI_API_KEY: 'sk-beside-it' })), NO_LOGIN, 'not chatgpt'],
    ['a key', () => codexSignIn(home, { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-alone-here' }), NO_LOGIN, 'not chatgpt'],
    ['apikey mode', () => codexSignIn(home, codexAuth({ auth_mode: 'apikey' })), NO_LOGIN, 'not chatgpt'],
    ['no mode', () => codexSignIn(home, codexAuth({ auth_mode: undefined })), NO_LOGIN, 'not chatgpt'],
    ...[undefined, '', 7, 'opaque-token', 'a.b', `${part({})}.${part({})}.x`, `${part({})}.${part({ exp: '9999999999' })}.x`, `${part({})}.${part({ exp: null })}.x`, `${part({})}.e30=.x`, `..${codexToken()}`]
      .map((t): [string, () => void, RegExp, string] => [`token ${String(t).slice(0, 40)}`, () => codexSignIn(home, codexAuth({}, { access_token: t })), /no access token that says how long/, 'unusable']),
    ['no tokens', () => codexSignIn(home, codexAuth({ tokens: null })), /no access token/, 'unusable'],
    ['run out', () => codexSignIn(home, soon(-5)), /could run out before this job is over/, 'unusable'],
    ['too short', () => codexSignIn(home, soon(1800 + 50)), /could run out before this job is over/, 'unusable'],
  ];
  fs.mkdirSync(home); codexSignIn(home);
  const s = server('file');
  for (const [what, put, why, login] of cases) {
    put(); fresh();
    for (const [tool, args] of [['codex_run', { prompt: 'x' }], ['codex_review', { artifact: 'x' }], ['codex_second_opinion', { artifact: 'x' }]] as const) {
      const r = await s.call(tool, args);
      assert.ok(r.error, `${tool}, ${what}`); assert.match(r.text, why, what);
    }
    const { out } = await s.call('codex_status');
    assert.deepEqual([out.ok, out.login], [false, login], what); assert.match(out.note, why);
    assert.deepEqual([log(), jobs()], [[], []], `${what}: Codex was never started, and no copy is left`);
  }
  // The same token is good for a job that is over in time: its own limit and a minute.
  assert.equal((await s.call('codex_run', { prompt: 'x', timeout_seconds: 1700 })).error, false);
  assert.match((await s.call('codex_run', { prompt: 'x', timeout_seconds: 1795 })).text, /could run out/);
  codexSignIn(home);
  assert.equal((await s.call('codex_status')).out.ok, true);
  // CODEX_HOME says where the sign-in is, and is no way around any of it.
  const other = path.join(dir, 'other-home'); fs.mkdirSync(other); fs.copyFileSync(file, path.join(other, 'auth.json')); fs.chmodSync(path.join(other, 'auth.json'), 0o600);
  const b = server('out', { CODEX_HOME: other, HOME: path.join(dir, 'chatgpt') });
  fresh(); assert.equal((await b.call('codex_run', { prompt: 'x' })).error, false); assert.equal(path.dirname(execs()[0].home), JOBS);
  fs.chmodSync(path.join(other, 'auth.json'), 0o644); assert.match((await b.call('codex_run', { prompt: 'x' })).text, /open to other users/);
  s.stop(); b.stop();
});

test('a copy left by a process killed outright is cleared away by the next job, one in use is not', () => {
  const data = path.join(dir, 'left'), old = path.join(data, 'codex-auth', 'sb-codex-auth-old'), inUse = path.join(data, 'codex-auth', 'sb-codex-auth-new');
  for (const d of [old, inUse]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'auth.json'), '{}'); }
  const then = Date.now() / 1000 - 4 * 3600; fs.utimesSync(old, then, then);
  const job = snapshotCodexAuth({ HOME: path.join(dir, 'chatgpt') }, 1000, data);
  assert.deepEqual([fs.existsSync(old), fs.existsSync(inUse), fs.existsSync(path.join(job.dir, 'auth.json'))], [false, true, true]);
  job.remove(); assert.equal(fs.existsSync(job.dir), false);
});

test('a token renewed during the run is scrubbed whole, across the length limit and in what it prints on stderr, never cut first', async () => {
  const s = server();
  for (const [tool, args] of [['codex_run', { prompt: 'DO ROTATE' }], ['codex_review', { artifact: 'DO ROTATE' }]] as const) {
    const r = await s.call(tool, args);
    assert.equal(r.error, false, r.text.slice(0, 300));
    noPiece(r.text, ROTATED);
    assert.match(r.out.text, /y \[REDACTED\] z+/); assert.match(r.out.text, /\[Cut here: \d+ characters in all\.\]$/);
  }
  for (const [tool, args] of [['codex_run', { prompt: 'DO SPLIT' }], ['codex_review', { artifact: 'DO SPLIT' }]] as const) {
    const r = await s.call(tool, args);
    assert.ok(r.error); noPiece(r.text, ROTATED);
    assert.match(r.text, /e \[REDACTED\] the end$/, 'the rest of it is still shown');
  }
  for (const [tool, args] of [['codex_run', { prompt: 'DO FLOOD' }], ['codex_review', { artifact: 'DO FLOOD' }]] as const) {
    const r = await s.call(tool, args);
    assert.ok(r.error); noPiece(r.text, ROTATED);
    assert.match(r.text, /\[stderr omitted: exceeded 256 KiB\]$/);
  }
  s.stop();
});

// ---------- who gets it ----------
test('SB_CODEX_MCP: off unless it is turned on, the server here or one of the owner\'s own', (t) => {
  const said = t.mock.method(console, 'error', () => {});
  for (const off of [undefined, '', ' ', '0', 'false', 'no', 'FALSE']) assert.equal(codexMcpSetting(off), '', String(off));
  for (const on of ['1', 'true', 'yes', ' YES ']) assert.equal(codexMcpSetting(on), SCRIPT, on);
  assert.equal(codexMcpSetting('/opt/mine.mjs'), '/opt/mine.mjs');
  assert.equal(said.mock.callCount(), 0);
  assert.equal(codexMcpSetting('mine.mjs'), ''); assert.equal(said.mock.callCount(), 1, 'one that is no whole path is off, and said so');
  // As the server reads it, from a real environment.
  const read = (v?: string) => { const { SB_CODEX_MCP: _, ...env } = process.env; return spawnSync(process.execPath, ['-e', `import(${JSON.stringify(path.join(REPO, 'server', 'config.ts'))}).then((m) => console.log(m.config.codexMcp))`], { encoding: 'utf8', env: { ...env, ...(v === undefined ? {} : { SB_CODEX_MCP: v }) } }).stdout.trim(); };
  assert.deepEqual([read(), read('0'), read('1')], ['', '', SCRIPT]);
});

const files = { sock: '/s', exitFile: '/e' };
/** What a new chat of this boss is given: the servers on Claude's command line, and those a Gemini session starts with. */
function given(boss: 'claude' | 'gemini' | 'codex', home: string, workerOf?: string) {
  const id = randomUUID();
  atomicJson(statePath(config.dataDir, id), { provider: boss, ...(boss === 'codex' ? { boss } : {}) });
  prefs.set(id, { created_by: 'ui', ...(workerOf ? { worker_of: workerOf } : {}) });
  const c: any = buildClaudeLaunch(id, { cwd: root, launch: { model: null, effort: null, mode: null } } as any, { args: [], env: {} }, { HOME: home }, files);
  const onLine = c.args.includes('--mcp-config') ? JSON.parse(flag(c.args, '--mcp-config')).mcpServers : {};
  const g = c.gemini, acp: any[] = g ? acpServers(home, root, c.env, '', 'claude', undefined, g.council, [], g.codex) : [];
  return { cfg: c, onLine, acp, claude: onLine.codex, gemini: acp.filter((s) => s.name === 'codex') };
}
const turnedOn = (t: any) => { const was = { codexMcp: config.codexMcp, codexBin: config.codexBin }; t.after(() => Object.assign(config, was)); Object.assign(config, { codexMcp: SCRIPT, codexBin: codex }); };
const newHome = () => fs.mkdtempSync(path.join(dir, 'home-'));

test('unset, no chat gets it; on, Claude and Gemini chats do, a worker and a Codex chat never', (t) => {
  const home = newHome();
  assert.equal(config.codexMcp, '', 'nothing here turned it on');
  for (const boss of ['claude', 'gemini', 'codex'] as const) assert.doesNotMatch(JSON.stringify(given(boss, home)), /codex-mcp\.mjs/, boss);

  turnedOn(t);
  const want = { command: config.nodeBin, args: [SCRIPT], env: { CODEX_BIN: codex, SB_CODEX_MCP_ROOT: root, SB_DATA: config.dataDir } };
  assert.deepEqual(crew.codexMcpServer(root), want);
  const claude = given('claude', home), gemini = given('gemini', home), own = given('codex', home);
  assert.deepEqual([claude.claude, Object.keys(claude.onLine)], [want, ['council', 'codex']]);
  assert.deepEqual(gemini.gemini, [{ name: 'codex', command: want.command, args: want.args, env: Object.entries(want.env).map(([name, value]) => ({ name, value })) }]);
  assert.equal(gemini.claude, undefined, 'not on the flags of a Claude that never answers there');
  assert.doesNotMatch(JSON.stringify(own), /codex-mcp\.mjs/, 'a chat Codex runs');
  assert.ok(!('mcp_servers.codex' in mcpConfig(home, root, {}, 'bypassPermissions', { nativeBoss: true })));
  for (const boss of ['claude', 'gemini'] as const) { const w = given(boss, home, 'boss-chat'); assert.doesNotMatch(JSON.stringify(w), /codex-mcp\.mjs/, `a worker, ${boss}`); assert.ok(!w.cfg.args.includes('--mcp-config')); }

  // On, but the script or Codex itself is not there.
  for (const gone of [{ codexMcp: path.join(dir, 'gone.mjs') }, { codexBin: path.join(dir, 'gone') }]) {
    Object.assign(config, { codexMcp: SCRIPT, codexBin: codex }, gone);
    assert.equal(crew.codexMcpServer(root), null);
    assert.deepEqual([given('claude', home).claude, given('gemini', home).gemini], [undefined, []]);
  }
});

test('a codex server of the owner\'s own is kept, alone, where the chat gets it; one switched off or unreadable does not count', (t) => {
  turnedOn(t);
  const own = { command: 'own-codex', args: ['mcp-server'] };
  const put = (f: string, v: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };
  // Set up for Claude, for everything or for this folder: both chats have it, so neither gets a second.
  for (const conf of [{ mcpServers: { codex: own } }, { projects: { [root]: { mcpServers: { codex: own } } } }]) {
    const home = newHome(); put(path.join(home, '.claude.json'), conf);
    assert.equal(given('claude', home).claude, undefined);
    assert.deepEqual(given('gemini', home).gemini.map((s) => s.command), ['own-codex'], 'theirs, once');
  }
  const shared = path.join(root, '.mcp.json'); put(shared, { mcpServers: { codex: own } });
  try { const home = newHome(); assert.equal(given('claude', home).claude, undefined); assert.deepEqual(given('gemini', home).gemini.map((s) => s.command), ['own-codex']); } finally { fs.rmSync(shared); }
  // Set up in Google's tool, which brings it into the chat by itself: only a Gemini chat has it.
  for (const f of ['config/mcp_config.json', 'antigravity-cli/mcp_config.json', 'antigravity-cli/settings.json', 'settings.json', null]) {
    const home = newHome(), file = f ? path.join(home, '.gemini', f) : path.join(root, '.gemini', 'settings.json');
    try {
      put(file, { mcpServers: { codex: own } });
      assert.deepEqual([given('gemini', home).gemini, ownCodexServer('gemini', home, root, {}), ownCodexServer('claude', home, root, {})], [[], true, false], String(f));
      assert.ok(given('claude', home).claude, 'a Claude chat does not have that one');
      for (const no of [{ mcpServers: { codex: { ...own, disabled: true } } }, { mcpServers: { codex: { ...own, enabled: false } } }, { mcpServers: { other: own } }, { mcpServers: null }, '{', 'null']) { put(file, no); assert.equal(given('gemini', home).gemini[0]?.args[0], SCRIPT, `${f} ${JSON.stringify(no)}`); }
    } finally { fs.rmSync(file, { force: true }); }
  }
  // Switched off for this folder in Claude: then the bundled one is welcome.
  const off = newHome(); put(path.join(off, '.claude.json'), { mcpServers: { codex: own }, projects: { [root]: { disabledMcpServers: ['codex'] } } });
  assert.equal(given('claude', off).claude.args[0], SCRIPT);
  assert.deepEqual(given('gemini', off).gemini.map((s) => s.args[0]), [SCRIPT]);
});
