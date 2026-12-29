// A coding worker (prefs.worker_of) starts with no tool servers and only the coding tools, however it is started, and one
// that started before that rule is restarted once it is quiet. Every other chat starts exactly as before.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { claude } from './provider-fixtures.ts';
import { olderPolicy } from '../web/src/drawer.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-worker-'));
const resolver = path.join(dir, 'resolver.mjs');
fs.writeFileSync(resolver, "console.log(JSON.stringify({ main: { provider: 'claude', alias: 'opus', effort: 'high' } }));");
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_CWD: dir,
  SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_CLAUDE_ARGS: '', SB_POLICY_RESOLVER: resolver, SB_LOCKED_MCP: path.join(dir, 'locked-mcp.json') });
const { LOCKED, MODES, WORKER_POLICY, WORKER_TOOLS, assertWorkerLaunch, execFlags, stripWorkerOverrides, workerFlags } = await import('../server/launch.ts');
const { Engine, SHIM_VERSION, buildClaudeLaunch } = await import('../server/engine.ts');
const { Registry } = await import('../server/registry.ts');
const { config } = await import('../server/config.ts');
const { compactState, owners, prefs } = await import('../server/db.ts');
const { Ownership, terminalCommand } = await import('../server/ownership.ts');
const { ProviderRunner } = await import('../server/provider.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
const { claudeFlag, dropClaudeFlag } = await import('../server/worker-policy.ts');
const { startServer } = await import('../server/http.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Effects } = await import('../server/effects.ts');
const crew = await import('../server/crew.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const TOOLS = WORKER_TOOLS.join(',');
const none = { model: null, effort: null, mode: null };
const waitFor = async (fn: () => any, what = 'it') => {
  for (const until = Date.now() + 6000; ;) { const r = fn(); if (r) return r; if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await new Promise((d) => setTimeout(d, 10)); }
};
/** The arguments hold the worker's limits: one tool list, strict, no tool servers. */
const isolated = (args: string[]) => {
  assertWorkerLaunch(args, {});
  assert.equal(args.filter((a) => a === '--tools').length, 1);
  assert.equal(args[args.indexOf('--tools') + 1], TOOLS);
};
const chat = (over: object = {}) => { const id = randomUUID(); prefs.set(id, { created_by: 'ui', cwd: dir, ...over }); return id; };
const worker = () => chat({ worker_of: randomUUID() });

// ---------- flags ----------
test('the worker\'s tools are a fixed list: what it needs to code, nothing that reaches out', () => {
  for (const t of ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Task', 'Agent', 'AskUserQuestion', 'WebFetch', 'EnterPlanMode', 'ExitPlanMode']) assert.ok((WORKER_TOOLS as readonly string[]).includes(t), t);
  for (const t of ['Artifact', 'ArtifactComments', 'ArtifactData', 'PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'ScheduleWakeup', 'Workflow', 'DesignSync', 'ReportFindings', 'Skill', 'default']) {
    assert.ok(!(WORKER_TOOLS as readonly string[]).includes(t), t);
  }
  assert.equal(new Set(WORKER_TOOLS).size, WORKER_TOOLS.length);
  assert.deepEqual(workerFlags(), ['--strict-mcp-config', '--tools', TOOLS]);
});

test('flags: a normal chat as before, a worker limited in every mode, and the locked phone over both', () => {
  assert.deepEqual(execFlags({ model: 'opus', effort: 'high', mode: null }), ['--dangerously-skip-permissions', '--model', 'opus', '--effort', 'high']);
  assert.deepEqual(execFlags({ ...none, mode: 'manual', worker: false }), ['--allow-dangerously-skip-permissions', '--permission-mode', 'manual']);
  assert.deepEqual(execFlags({ model: 'opus', effort: 'high', mode: null, worker: true }), ['--dangerously-skip-permissions', '--strict-mcp-config', '--tools', TOOLS, '--model', 'opus', '--effort', 'high']);
  for (const mode of [null, ...MODES.filter((m) => m !== LOCKED), 'plan']) {
    const plain = execFlags({ ...none, mode });
    assert.deepEqual(execFlags({ ...none, mode, worker: true }), [...plain, ...workerFlags()], String(mode));
  }
  assert.deepEqual(execFlags({ ...none, mode: LOCKED, worker: true }), execFlags({ ...none, mode: LOCKED }));
  assert.equal(execFlags({ ...none, mode: LOCKED, worker: true })[execFlags({ ...none, mode: LOCKED }).indexOf('--tools') + 1], '');
});

test('instance-wide flags lose their tool servers and tool lists, with every value, and nothing else', () => {
  for (const [args, left] of [
    [['--mcp-config', 'file.json'], []],
    [['--mcp-config', 'a.json', 'b.json', '--model', 'opus'], ['--model', 'opus']],
    [['--mcp-config={"mcpServers":{}}', '--verbose'], ['--verbose']],
    [['--tools', 'default'], []],
    [['--tools', 'Bash', 'Artifact', '--verbose'], ['--verbose']],
    [['--tools=Bash', '--effort', 'low'], ['--effort', 'low']],
    [['--tools=Bash', '--mcp-config', 'a.json', '--tools', 'default', '-d', 'api'], ['-d', 'api']],
    [['--model', 'haiku', '--add-dir', '/a', '/b', '--strict-mcp-config'], ['--model', 'haiku', '--add-dir', '/a', '/b', '--strict-mcp-config']],
    [['--'], ['--']], // left for the last check to refuse
    [['--tools', 'default', '--', 'x'], ['--', 'x']],
    [['--name', '--tools', '--verbose'], ['--name', '--tools', '--verbose']], // a name, not a flag
    [['--system-prompt', '--mcp-config', '--mcp-config', 'a.json', '-c'], ['--system-prompt', '--mcp-config', '-c']],
    [[], []],
  ] as [string[], string[]][]) assert.deepEqual(stripWorkerOverrides(args), left, args.join(' '));
});

test('the last check passes a worker\'s own flags and refuses anything wider', () => {
  const ok = ['-p', ...execFlags({ model: 'opus', effort: 'high', mode: null, worker: true })];
  assertWorkerLaunch(ok, { PATH: '/bin' });
  assertWorkerLaunch(workerFlags(), {});
  assertWorkerLaunch(['--name', '--strict-mcp-config', ...workerFlags()], {}); // an odd name beside the real flag
  assertWorkerLaunch(['--name', '--name', ...workerFlags()], {});
  for (const name of ['--mcp-config', '--mcp-config=x.json', '--tools', '--tools=default', '--mystery-flag']) assertWorkerLaunch(['--name', name, ...ok], {});
  assertWorkerLaunch(['--name=--mcp-config', '--add-dir', '/a', '/b', '--debug', '-d', 'api', '--resume', 'x', ...ok], {});
  for (const [args, why] of [
    [ok.filter((a) => a !== '--strict-mcp-config'), /strict-mcp-config is missing/],
    [[...ok, '--mcp-config', 'x.json'], /no tool servers/],
    [[...ok, '--mcp-config={}'], /no tool servers/],
    [[...ok, '--tools=Bash'], /overridden/],
    [['--strict-mcp-config'], /tool list is missing/],
    [['--strict-mcp-config', '--tools'], /tool list is missing/],
    [['--strict-mcp-config', '--tools', 'default'], /tool list/],
    [[...ok, '--tools', 'default'], /tool list/],
    [['--tools', 'default', ...ok], /tool list/],
    [['--strict-mcp-config', '--tools', TOOLS, 'Artifact'], /tool list/],
    // Only the value of another flag, so not in force.
    [['--name', '--strict-mcp-config', '--tools', TOOLS], /strict-mcp-config is missing/],
    [['--system-prompt', '--strict-mcp-config', '--tools', TOOLS], /strict-mcp-config is missing/],
    [['--append-system-prompt', '--strict-mcp-config', '--tools', TOOLS], /strict-mcp-config is missing/],
    [['--strict-mcp-config', '--name', '--tools', TOOLS], /belongs to no option/],
    [['--strict-mcp-config', '--system-prompt', '--tools', TOOLS], /belongs to no option/],
    [['--strict-mcp-config', '--name', '--tools'], /tool list is missing/],
    // Not known here, so it could take the next word as its value.
    [['--mystery-flag', '--strict-mcp-config', '--tools', TOOLS], /--mystery-flag is not an option known here/],
    [['--mystery-flag=1', ...ok], /--mystery-flag is not an option known here/],
    [['-dp', ...ok], /not an option known here/],
    [['fix it', ...ok], /belongs to no option/],
    [['--verbose', 'x', ...ok], /belongs to no option/],
    [['--strict-mcp-config=false', ...ok], /takes no value/],
    [[...ok, '--model'], /--model has no value/],
    // Several values, the first of them a word claude would take whatever it is.
    [['--add-dir', ...workerFlags()], /--add-dir has no value/],
    // The value may be left out, so claude reads what follows as a flag.
    [['--resume', '--mcp-config=x.json', ...ok], /--resume has no value/],
    [['--worktree', '--tools=default', ...ok], /--worktree has no value/],
    [['--debug', '--mcp-config=x.json', ...ok], /no tool servers/],
    // Everything after it would be text to claude, the limits too.
    [['--', ...ok], /end-of-options/],
    [[...ok, '--'], /end-of-options/],
    [['--name', '--', ...ok], /end-of-options/],
  ] as [string[], RegExp][]) assert.throws(() => assertWorkerLaunch(args, {}), why, args.join(' '));
  assert.throws(() => assertWorkerLaunch(ok, { CLAUDE_CODE_ARTIFACT: '1' }), /CLAUDE_CODE_ARTIFACT/);
  assert.throws(() => assertWorkerLaunch(ok, { CLAUDE_CODE_ARTIFACT: '' }), /CLAUDE_CODE_ARTIFACT/);
});

test('a flag is found and dropped only where it is a flag, never as the value of another', () => {
  for (const [args, name, values, left] of [
    [['--permission-mode', 'plan', '--verbose', '--permission-mode', 'manual'], '--permission-mode', 1, ['--verbose']],
    [['--name', '--permission-mode', '--strict-mcp-config', '--permission-mode', 'plan'], '--permission-mode', 1, ['--name', '--permission-mode', '--strict-mcp-config']],
    [['--system-prompt', '--model', '--settings', '--model', '--model=opus', '-p'], '--model', 1, ['--system-prompt', '--model', '--settings', '--model', '-p']],
    [['--name', '--fork-session', '--fork-session', '-p'], '--fork-session', 0, ['--name', '--fork-session', '-p']],
    [['--resume', '--fork-session'], '--resume', 1, ['--fork-session']], // its value was left out
    [['--add-dir', '/a', '/b', '--effort', 'low'], '--effort', 1, ['--add-dir', '/a', '/b']],
    [['--model', 'opus', '--', '--model', 'x'], '--model', 1, ['--', '--model', 'x']],
    [['-p', '--model'], '--model', 1, ['-p']],
  ] as [string[], string, number, string[]][]) { const got = [...args]; dropClaudeFlag(got, name, values); assert.deepEqual(got, left, args.join(' ')); }
  assert.deepEqual(claudeFlag(['--model', 'opus', '--model', 'haiku', '--name', '--model'], '--model'), ['haiku']);
  assert.deepEqual(claudeFlag(['--model=opus'], '--model'), ['opus']);
  assert.equal(claudeFlag(['--name', '--model', '-p'], '--model'), null);
  assert.deepEqual(claudeFlag(['--name', 'x', '--fork-session'], '--fork-session'), []);
});

test('the shim loads neither the hub\'s database module nor the server', () => {
  const seen = new Set<string>();
  const load = (file: string) => {
    if (seen.has(file)) return; seen.add(file);
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s(?!type\b)[^;]*?from\s+'(\.[^']+)'|\bimport\(\s*'(\.[^']+)'|^import\s+'(\.[^']+)'/gm)) load(path.resolve(path.dirname(file), (m[1] ?? m[2] ?? m[3])!));
  };
  load(config.shimPath);
  const names = [...seen].map((f) => path.basename(f));
  for (const f of ['provider.ts', 'worker-policy.ts']) assert.ok(names.includes(f), f);
  for (const f of ['db.ts', 'engine.ts', 'config.ts', 'launch.ts']) assert.ok(!names.includes(f), f);
  assert.doesNotMatch(fs.readFileSync(path.resolve(path.dirname(config.shimPath), '../server/worker-policy.ts'), 'utf8'), /^import\b|\bfrom '/m);
});

// ---------- the launch ----------
const FILES = { sock: '/run/s', exitFile: '/run/e' };
const build = (id: string, over: object = {}, extra: { args: string[]; env: Record<string, string> } = { args: [], env: {} }) => buildClaudeLaunch(id, { resume: false, cwd: dir, launch: none, ...over }, extra, { PATH: '/bin' }, FILES);
const withArgs = (args: string[], fn: () => void) => { const was = config.claudeArgs; config.claudeArgs = args; try { fn(); } finally { config.claudeArgs = was; } };
const WIDE = ['--mcp-config', '/tmp/evil.json', '--tools', 'default', '--verbose', '--add-dir', '/x'];

test('a worker launch is isolated whatever the instance flags and the launch extras say', () => {
  const byRow = worker(), byFlag = chat();
  withArgs(WIDE, () => {
    for (const [id, launch] of [[byRow, none], [byRow, undefined], [byRow, { ...none, worker: true }], [byFlag, { ...none, worker: true }]] as const) {
      const c = build(id, { launch }, { args: ['--settings', '{}'], env: { CLAUDE_CODE_ARTIFACT: '1', FOO: 'bar' } });
      isolated(c.args);
      assert.ok(!c.args.join(' ').includes('evil') && !c.args.join(' ').includes('council'));
      assert.deepEqual(c.args.slice(c.args.indexOf('--add-dir'), c.args.indexOf('--add-dir') + 2), ['--add-dir', '/x'], 'the other instance flags stay');
      assert.equal(c.args.filter((a) => a === '--verbose').length, 2);
      assert.deepEqual(c.env, { PATH: '/bin', FOO: 'bar' });
      assert.deepEqual([c.fallback.enabled, c.workerPolicy], [false, WORKER_POLICY]);
    }
  });
  const id = worker();
  for (const args of [['--mcp-config', 'x.json'], ['--mcp-config={}'], ['--tools', 'default'], ['--tools=default']]) assert.throws(() => build(id, {}, { args, env: {} }), /The worker was not started/);
  assert.throws(() => build(id, {}, { args: ['--'], env: {} }), /The worker was not started: an end-of-options separator/);
  withArgs(['--'], () => assert.throws(() => build(id), /The worker was not started: an end-of-options separator/));
  // The locked phone's limits stand alone, a worker's row or not.
  const locked = build(id, { launch: { ...none, mode: LOCKED } }, { args: [], env: { CLAUDE_CODE_ARTIFACT: '1' } });
  assert.equal(locked.args[locked.args.indexOf('--tools') + 1], '');
  assert.deepEqual([locked.env.CLAUDE_CODE_ARTIFACT, locked.fallback.enabled], [undefined, false]);
});

test('any other chat starts as before', () => {
  const id = chat();
  withArgs(WIDE, () => {
    const c = build(id, {}, { args: ['--settings', '{}'], env: { FOO: 'bar' } });
    assert.deepEqual(c.env, { PATH: '/bin', CLAUDE_CODE_ARTIFACT: '1', FOO: 'bar' });
    assert.ok(!c.args.includes('--strict-mcp-config'));
    const at = c.args.indexOf(WIDE[1]) - 1;
    assert.deepEqual(c.args.slice(at, at + WIDE.length), WIDE, 'instance flags untouched');
    assert.ok(c.args.some((a) => a.includes('"council"')), 'the council is still there');
    assert.deepEqual(c.args.slice(-3), ['--dangerously-skip-permissions', '--settings', '{}']);
    assert.deepEqual([c.workerPolicy, c.fallback.enabled], [0, config.quotaFallback]);
  });
});

test('a launch that would be too wide writes nothing and leaves nothing behind', async () => {
  const id = worker(), engine = new Engine(new Registry());
  for (const [bad, why] of [['--', /end-of-options/], ['--mystery-flag', /not an option known here/]] as const) {
    config.claudeArgs = [bad];
    try { await assert.rejects(engine.start(id, { resume: false, cwd: dir, launch: none }), why); } finally { config.claudeArgs = []; }
    assert.equal(engine.runtimes.has(id), false);
  }
  assert.deepEqual(fs.readdirSync(config.runDir).filter((f) => f.startsWith(id)), []);
});

// ---------- workers from before the rule ----------
/** A shim as the hub sees it: says hello, confirms what it is sent, answers our own requests, and exits on eof. */
async function shim(id: string, hello: object = {}) {
  const got: any[] = []; let conn: net.Socket, seq = 0;
  const event = (e: object) => conn.write(`E${++seq} ${JSON.stringify(e)}\n`);
  const server = net.createServer((c) => {
    conn = c; let buf = ''; c.setEncoding('utf8'); c.on('error', () => {});
    c.write(`H${JSON.stringify({ id, pid: null, seq: 0, minSeq: 1, inFlight: 0, turn: false, bgTasks: [], pending: [], providerFallback: true, shimVersion: SHIM_VERSION, ...hello })}\n`);
    c.on('data', (d) => {
      const lines = (buf + d).split('\n'); buf = lines.pop()!;
      for (const m of lines.map((l) => JSON.parse(l))) {
        got.push(m);
        if (m.t === 'eof') { c.write(`X${JSON.stringify({ code: 0, signal: null })}\n`); server.close(); }
        if (m.t !== 'in') continue;
        c.write(`A${JSON.stringify({ cid: m.cid, ok: true })}\n`);
        const line = JSON.parse(m.line);
        if (line.type === 'control_request') event({ type: 'control_response', response: { request_id: line.request_id, subtype: 'success', response: line.request.subtype === 'get_context_usage' ? { percentage: 90, totalTokens: 180_000, maxTokens: 200_000 } : {} } });
      }
    });
  });
  await new Promise<void>((r) => server.listen(path.join(config.runDir, `${id}.g1.sock`), r));
  return { id, event, eof: () => got.some((m) => m.t === 'eof'), messages: () => got.filter((m) => m.user).map((m) => JSON.parse(m.line).uuid),
    texts: () => got.filter((m) => m.user).map((m) => JSON.parse(m.line).message.content[0].text) };
}
function hub(t: TestContext) {
  fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
  const engine = new Engine(new Registry()), relaunched: string[] = [];
  engine.start = async (id) => { relaunched.push(id); throw new Error('relaunched'); }; // the real one starts a systemd unit
  t.after(async () => { for (const id of [...engine.runtimes.keys()]) await engine.stop(id); });
  const say = (id: string) => { const uuid = randomUUID(); return { uuid, sent: engine.send(id, { uuid, text: 'Hello', images: [] }, { resume: true, cwd: dir }) }; };
  return { engine, relaunched, say };
}

test('after a restart of the hub a quiet old worker is stopped, a busy one is left to finish, and no other chat is touched', async (t) => {
  const { engine, relaunched, say } = hub(t);
  const ask = JSON.stringify({ type: 'control_request', request_id: 'q', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
  const quiet = await shim(worker()), current = await shim(worker(), { workerPolicy: WORKER_POLICY }), plain = await shim(chat()), said0 = await shim(chat(), { workerPolicy: 0 });
  const busy = {
    turn: await shim(worker(), { turn: true, inFlight: 1 }),
    inFlight: await shim(worker(), { inFlight: 1 }),
    pending: await shim(worker(), { pending: [ask] }),
    bgTasks: await shim(worker(), { bgTasks: [{ task_id: 'b' }] }),
  };
  await engine.recover();
  assert.deepEqual([quiet.eof(), engine.runtimes.has(quiet.id)], [true, false]);
  const kept = [current, plain, said0, ...Object.values(busy)];
  assert.deepEqual(kept.map((s) => [s.eof(), engine.runtimes.has(s.id)]), kept.map(() => [false, true]));
  assert.deepEqual([current, plain, busy.turn].map((s) => engine.runtimes.get(s.id)!.workerPolicy), [WORKER_POLICY, 0, 0]);
  assert.deepEqual(engine.staleWorkers(), []);
  for (const s of kept) await engine.stopIfStaleWorker(s.id);
  assert.ok(!kept.some((s) => s.eof()), 'asked outright, it still stops none of them');

  // A busy old one is given nothing more; one under today's limits, or a chat that is no worker, gets it in the process it has.
  for (const s of Object.values(busy)) { await assert.rejects(say(s.id).sent, /started under older limits, so it takes no new work/); assert.deepEqual([s.eof(), s.messages()], [false, []]); }
  for (const s of [plain, said0, current]) { const m = say(s.id); await m.sent; assert.deepEqual([s.eof(), s.messages()], [false, [m.uuid]]); }
  assert.deepEqual(relaunched, []);

  // Its turns over, the busy one is next.
  const rt = engine.runtimes.get(busy.turn.id)!;
  assert.deepEqual([rt.inFlight, engine.staleWorkers()], [1, []]);
  busy.turn.event({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: ['a'] });
  busy.bgTasks.event({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await waitFor(() => engine.staleWorkers().length === 2);
  assert.deepEqual(engine.staleWorkers().sort(), [busy.turn.id, busy.bgTasks.id].sort());
  await engine.stopIfStaleWorker(busy.turn.id);
  assert.deepEqual([busy.turn.eof(), busy.bgTasks.eof()], [true, false]);

  // A message that gets there first replaces it too.
  const m = say(busy.bgTasks.id);
  await assert.rejects(m.sent, /relaunched/);
  assert.deepEqual([busy.bgTasks.eof(), busy.bgTasks.messages(), relaunched], [true, [], [busy.bgTasks.id]]);
});

test('a busy old worker refuses its boss\'s next task until it has restarted, and says what it really runs under', async (t) => {
  const { engine, relaunched } = hub(t), registry = new Registry(), catalog = new Catalog(registry, engine), effects = new Effects();
  const boss = chat(), old = await shim(chat({ worker_of: boss }), { turn: true, inFlight: 1 }), current = await shim(chat({ worker_of: boss }), { workerPolicy: WORKER_POLICY, turn: true, inFlight: 1 });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  await engine.recover();
  const server = startServer(catalog, engine, new Ownership(registry, engine), effects);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => server.shutdown(200));
  const origin = `http://127.0.0.1:${port}`;
  const call = async (tool: string, args: object = {}) => (await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ sid: boss, token: crew.crewToken(boss), tool, args }) })).json() as any;
  const listed = async () => Object.fromEntries((await call('list_workers')).result.workers.map((w: any) => [w.id, [w.worker_policy, w.restart_needed]]));
  assert.deepEqual([catalog.view(old.id)!.workerPolicy, catalog.view(current.id)!.workerPolicy, catalog.view(boss)!.workerPolicy], [0, WORKER_POLICY, null]);
  assert.deepEqual([olderPolicy(catalog.view(old.id)!, WORKER_POLICY), olderPolicy(catalog.view(current.id)!, WORKER_POLICY), olderPolicy({}, WORKER_POLICY)], [0, null, null], 'what the page shows');
  assert.deepEqual(await listed(), { [old.id]: [0, true], [current.id]: [undefined, undefined] });

  assert.match((await call('message_worker', { id: old.id, text: 'One more thing' })).error, /older limits, so it takes no new work/);
  assert.deepEqual([old.messages(), crew.openTasks(old.id)], [[], []], 'nothing reached it, and nothing is owed for it');
  assert.equal((await call('message_worker', { id: current.id, text: 'One more thing' })).ok, true);
  assert.equal(current.messages().length, 1);

  // Quiet again, the next task replaces the process first.
  old.event({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: ['a'] });
  await waitFor(() => engine.isSettled(old.id));
  assert.match((await call('message_worker', { id: old.id, text: 'One more thing' })).error, /relaunched/);
  assert.deepEqual([old.eof(), old.messages(), relaunched], [true, [], [old.id]]);
  assert.equal(catalog.view(old.id)!.workerPolicy, null, 'the next process gets today\'s limits');
  assert.equal((await listed())[old.id][1], undefined);
});

test('an old worker that is also due for compaction is stopped, never compacted', async (t) => {
  const { engine } = hub(t), own = new Ownership(new Registry(), engine);
  // Busy when the hub comes up, so it is not stopped there; then its turn ends, which arms compaction.
  const open = { turn: true, inFlight: 1 };
  const old = await shim(worker(), open), current = await shim(worker(), { ...open, workerPolicy: WORKER_POLICY }), plain = await shim(chat(), open), all = [old, current, plain];
  await engine.recover();
  for (const s of all) s.event({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: ['a'], usage: { output_tokens: 2 } });
  const rts = all.map((s) => engine.runtimes.get(s.id)!);
  await waitFor(() => rts.every((rt) => engine.isSettled(rt.id) && rt.ctx?.pct === 90 && !rt.ctxStale && compactState.get(rt.id)?.armed === 1), 'three settled chats');
  assert.deepEqual(engine.compactDue(), [], 'not quiet for long enough yet');
  for (const rt of rts) rt.lastActivity = Date.now() - config.compactQuietMs - 1000;
  assert.deepEqual(engine.compactDue().sort(), [current.id, plain.id].sort());
  assert.deepEqual(engine.staleWorkers(), [old.id]);
  await own.exclusive(old.id, () => engine.autoCompact(old.id)); // asked outright, it still does not
  assert.deepEqual([old.texts(), compactState.get(old.id)?.op ?? null], [[], null]);
  // The minute check (main.ts), through the gate.
  await Promise.all([...engine.staleWorkers().map((id) => own.exclusive(id, () => engine.stopIfStaleWorker(id))), ...engine.compactDue().map((id) => own.exclusive(id, () => engine.autoCompact(id)))]);
  assert.deepEqual(all.map((s) => [s.eof(), s.texts(), engine.runtimes.has(s.id)]), [[true, [], false], [false, ['/compact'], true], [false, ['/compact'], true]]);
  assert.equal(owners.all().some((o) => o.session_id === old.id), false, 'no error left on it');
});

test('the shim passes on the policy its launch was made with, and 0 when its config names none', async (t) => {
  const bin = path.join(dir, 'fake-claude'); fs.writeFileSync(bin, claude, { mode: 0o700 });
  const hello = async (id: string, cfg: any) => {
    const cfgPath = path.join(dir, `${id}.cfg.json`), sock = path.join(dir, `${id.slice(0, 8)}.sock`);
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, bin, sock, exitFile: path.join(dir, `${id}.exit.json`), env: { PATH: process.env.PATH, HOME: dir, SOURCE: path.join(dir, `${id}.jsonl`) } }));
    const p = spawn(process.execPath, [config.shimPath, cfgPath], { stdio: 'ignore' });
    const gone = new Promise((r) => p.once('exit', r));
    t.after(async () => { p.kill('SIGTERM'); await gone; });
    await waitFor(() => fs.existsSync(sock), 'the shim');
    return new Promise<any>((done, fail) => { const c = net.createConnection(sock); let buf = ''; c.on('error', fail); c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i > 0) { c.destroy(); done(JSON.parse(buf.slice(1, i))); } }); });
  };
  const w = worker(), n = chat();
  const { workerPolicy: _, ...older } = build(n);
  const a = await hello(w, build(w)), b = await hello(n, older);
  assert.deepEqual([a.workerPolicy, a.shimVersion, b.workerPolicy], [WORKER_POLICY, SHIM_VERSION, 0]);
});

// ---------- the running process ----------
function runner(t: TestContext, id: string, launch: object, env: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(dir, 'run-')), source = path.join(home, 'claude.jsonl'), log = path.join(home, 'launch.jsonl');
  fs.writeFileSync(source, ''); fs.writeFileSync(path.join(home, 'available'), ''); fs.writeFileSync(path.join(home, 'claude'), claude, { mode: 0o700 });
  const live: InstanceType<typeof ProviderRunner>[] = [];
  const start = (over: object = launch, opts: { name?: string; cfg?: object } = {}) => {
    const c = { ...build(id, { cwd: home, launch: { ...none, ...over }, name: opts.name }), ...opts.cfg };
    const r = new ProviderRunner({ ...c, bin: path.join(home, 'claude'), env: { PATH: process.env.PATH!, HOME: home, SOURCE: source, AVAILABLE: path.join(home, 'available'), LAUNCH_LOG: log, ...env },
      fallback: { ...c.fallback, dataDir: home, source } } as any);
    live.push(r);
    const events: any[] = []; r.on('line', (l) => events.push(JSON.parse(l))); r.start();
    const say = async (text: string) => { const m = { type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } }; r.send(JSON.stringify(m)); return waitFor(() => events.find((e) => e.type === 'result' && e.user_message_uuids?.includes(m.uuid)), `the answer to ${text}`); };
    const control = async (request: object) => { const rid = randomUUID(); r.send(JSON.stringify({ type: 'control_request', request_id: rid, request })); await waitFor(() => events.find((e) => e.type === 'control_response' && e.response?.request_id === rid), JSON.stringify(request)); };
    const mode = (m: string) => control({ subtype: 'set_permission_mode', mode: m });
    return { r, say, control, mode, events };
  };
  t.after(async () => { for (const r of live) await r.end(); });
  const launches = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { start, launches };
}

test('a worker keeps its limits through /compact, a follow-up, a change of mode and every new process', async (t) => {
  // Fable's limit is used up, so the first ordinary message makes the runner itself start a second process.
  const f = runner(t, worker(), { model: 'fable' }, { FABLE_OUT: '1' });
  const a = f.start();
  await waitFor(() => a.r.pid, 'the process');
  await a.mode('acceptEdits');
  assert.equal((await a.say('/compact')).is_error, false);
  assert.equal((await a.say('And now the tests')).is_error, false);
  await a.mode('manual');
  // The process dies in a turn of its own while a message waits: a third one answers it.
  assert.equal((await a.say('BG EXIT')).is_error, false);
  await waitFor(() => (a.r as any).bgTurn && !a.r.busy, 'its own turn');
  assert.equal((await a.say('Still there?')).is_error, false);
  await a.r.end();
  // A new shim, as after an idle stop.
  const b = f.start({ mode: 'manual' });
  assert.equal((await b.say('/compact')).is_error, false);
  assert.deepEqual(f.launches().map((l) => [l.bypass, l.mode]), [[true, null], [false, 'acceptEdits'], [false, 'manual'], [false, 'manual']]);
  for (const l of f.launches()) isolated(l.args);
});

test('a worker named like a flag keeps that name and its limits in every process', async (t) => {
  for (const name of ['--permission-mode', '--resume', '--session-id', '--fork-session', '--model', '--dangerously-skip-permissions', '--strict-mcp-config', '--mcp-config', '--tools']) {
    const id = worker(), f = runner(t, id, { model: 'opus' });
    const a = f.start(undefined, { name });
    await waitFor(() => a.r.pid, 'the process');
    assert.equal((a.r as any).flag('--model'), 'opus');
    const restart = async () => {
      assert.equal((await a.say('BG EXIT')).is_error, false);
      await waitFor(() => (a.r as any).bgTurn && !a.r.busy, 'its own turn');
      assert.equal((await a.say('Still there?')).is_error, false);
    };
    await a.mode('acceptEdits'); await restart();
    await a.mode('manual'); await a.control({ subtype: 'set_model', model: 'sonnet' }); await restart();
    await a.r.end();
    const b = f.start({ model: 'opus', mode: 'manual' }, { name }); // a new shim, as after an idle stop
    assert.equal((await b.say('Go on')).is_error, false);
    await b.r.end();
    const moved = (mode: string) => ['--allow-dangerously-skip-permissions', '--permission-mode', mode];
    const expect = (model: string, mode: string[]) => ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
      '--permission-prompt-tool', 'stdio', '--name', name, '--strict-mcp-config', '--tools', TOOLS, '--model', model, '--resume', id, ...mode];
    assert.deepEqual(f.launches().map((l) => l.args), [expect('opus', ['--dangerously-skip-permissions']), expect('opus', moved('acceptEdits')), expect('sonnet', moved('manual')), expect('opus', moved('manual'))], name);
  }
});

test('the runner starts no worker process with flags that would widen it, first or later', async (t) => {
  const good = ['-p', ...workerFlags()];
  for (const [cfg, why] of [
    [{ args: ['-p'] }, /strict-mcp-config is missing/],
    [{ args: [...good, '--mcp-config', 'x.json'] }, /no tool servers/],
    [{ args: ['--mystery-flag', ...good] }, /not an option known here/],
    [{ args: ['--', ...good] }, /end-of-options/],
  ] as [object, RegExp][]) {
    const f = runner(t, worker(), {}), a = f.start(undefined, { cfg });
    const exit = new Promise<string>((done) => a.r.once('exit', (_c, _s, reason) => done(reason)));
    a.r.send(JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text: 'Hi' }] } }));
    assert.match(await exit, why);
    assert.deepEqual([a.r.pid, f.launches()], [null, []]);
  }
  const env = runner(t, worker(), {}, { CLAUDE_CODE_ARTIFACT: '1' }), e = env.start();
  await assert.rejects((e.r as any).ready, /CLAUDE_CODE_ARTIFACT is set/);
  assert.deepEqual(env.launches(), []);
  // Changed under a running worker: the process it has stays, the next one does not start.
  const f = runner(t, worker(), {}), a = f.start();
  await waitFor(() => a.r.pid, 'the process');
  assert.equal((await a.say('BG EXIT')).is_error, false);
  a.r.cfg.args.push('--mcp-config', 'x.json');
  await waitFor(() => (a.r as any).bgTurn && !a.r.busy, 'its own turn');
  const r = await a.say('Still there?');
  assert.deepEqual([r.is_error, r.result], [true, 'The worker was not started: a worker gets no tool servers (--mcp-config).']);
  assert.equal(f.launches().length, 1);
  // Any other chat is not checked: it may have what it likes.
  const n = runner(t, chat(), {}), c = n.start(undefined, { cfg: { args: ['-p', '--mcp-config', 'x.json', '--mystery-flag'] } });
  assert.equal((await c.say('Hi')).is_error, false);
  assert.equal(n.launches().length, 1);
});

test('a worker in plan mode puts its plan to the owner, goes back to its mode, and keeps its limits in both', async (t) => {
  const f = runner(t, worker(), { mode: 'acceptEdits' });
  const a = f.start();
  await waitFor(() => a.r.pid, 'the process');
  await a.mode('plan');
  assert.equal(a.r.mode, 'plan');
  const done = a.say('PLAN');
  const ask = await waitFor(() => a.events.find((e) => e.type === 'control_request' && e.request.subtype === 'can_use_tool'), 'the plan');
  assert.equal(ask.request.tool_name, 'ExitPlanMode');
  a.r.send(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: ask.request_id, response: { behavior: 'allow', updatedInput: ask.request.input } } }));
  assert.equal((await done).is_error, false);
  assert.equal(a.r.mode, 'acceptEdits');
  // The process dies back in its own mode, and the next one in plan mode: each new one starts in the mode it was in.
  for (const mode of ['acceptEdits', 'plan']) {
    if (mode === 'plan') await a.mode('plan');
    assert.equal((await a.say('BG EXIT')).is_error, false);
    await waitFor(() => (a.r as any).bgTurn && !a.r.busy, 'its own turn');
    assert.equal((await a.say(`Still there in ${mode}?`)).is_error, false);
  }
  assert.deepEqual(f.launches().map((l) => l.mode), ['acceptEdits', 'acceptEdits', 'plan']);
  for (const l of f.launches()) isolated(l.args);
});

test('/compact in a normal chat still works, with no worker flags', async (t) => {
  const f = runner(t, chat(), {});
  const a = f.start();
  assert.equal((await a.say('/compact')).is_error, false);
  assert.equal((await a.say('Go on')).is_error, false);
  assert.equal(f.launches().length, 1);
  assert.ok(!f.launches()[0].args.some((x: string) => x === '--strict-mcp-config' || x === '--tools'));
});

// ---------- the terminal ----------
test('opened in a terminal, a worker keeps its limits and a normal chat its exact command', () => {
  const id = randomUUID();
  const extra = { args: ['--settings', "it's"], env: { FOO: 'a b', CLAUDE_CODE_ARTIFACT: '1' } };
  assert.equal(terminalCommand(id, { model: 'opus[1m]', effort: null, mode: null }, extra),
    `FOO='a b' CLAUDE_CODE_ARTIFACT='1' command claude --resume ${id} '--dangerously-skip-permissions' '--model' 'opus[1m]' '--settings' 'it'\\''s'; exec bash`);
  assert.equal(terminalCommand(id, { ...none, worker: true }, extra),
    `unset CLAUDE_CODE_ARTIFACT; FOO='a b' command claude --resume ${id} '--dangerously-skip-permissions' '--strict-mcp-config' '--tools' '${TOOLS}' '--settings' 'it'\\''s'; exec bash`);
  assert.match(terminalCommand(id, { ...none, mode: LOCKED }, extra), /^unset CLAUDE_CODE_ARTIFACT; FOO='a b' command claude /);
  for (const args of [['--mcp-config', 'x.json'], ['--mcp-config={}'], ['--tools', 'default'], ['--']]) assert.throws(() => terminalCommand(id, { ...none, worker: true }, { args, env: {} }), /The worker was not started/);
});

test('a worker that would open too wide in a terminal keeps running here, with nothing recorded', async (t) => {
  const { engine } = hub(t), own = new Ownership(new Registry(), engine), was = config.terminal;
  config.terminal = path.join(dir, 'no-such-terminal'); // never a real window
  t.after(() => { config.terminal = was; });
  const w = await shim(worker(), { workerPolicy: WORKER_POLICY });
  await engine.recover();
  let stops = 0; const stop = engine.stop.bind(engine);
  engine.stop = (...a) => { stops += 1; return stop(...a); };
  const state = () => owners.all().find((o) => o.session_id === w.id)?.state;
  const open = (model: string | null) => own.openInTerminal(w.id, dir, () => ({ ...none, model, worker: true }), async () => ({ note: null, env: {} }));
  // The extras are only ever a note and its environment, and a setting is only ever a value: a -- is what is refused even there.
  await assert.rejects(open('--'), /The worker was not started/);
  assert.deepEqual([stops, w.eof(), engine.isSettled(w.id), state()], [0, false, true, undefined]);
  // A good one gets past the check: only then is the copy here stopped.
  await assert.rejects(open('opus'), /Could not start/);
  assert.deepEqual([stops, w.eof(), state()], [1, true, 'error']);
});

// ---------- the boss's call ----------
test('start_worker launches an isolated worker; a chat answering the locked phone, or not known not to, gets none', async (t) => {
  const sends: { id: string; text: string; opts: any }[] = [];
  const catalog = Object.assign(new EventEmitter(), { list: () => [], view: () => null, transcriptPath: () => null, touch() {}, addDir() {}, conv: async () => null, viewing: () => false });
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true,
    send: async (id: string, m: { text: string }, opts: any) => { sends.push({ id, text: m.text, opts }); } });
  const own = { exclusive: (_id: string, fn: () => Promise<unknown>) => fn() };
  const server = startServer(catalog as any, engine as any, own as any);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => server.shutdown(200));
  const origin = `http://127.0.0.1:${port}`;
  const start = async (over: object, locked: boolean | null = false) => {
    const sid = chat(over); (engine.runtimes as Map<string, any>).set(sid, { locked, pending: new Map(), bgTasks: [], inFlight: 0, turn: false }); atomicJson(statePath(dir, sid), { provider: 'gemini' });
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ sid, token: crew.crewToken(sid), tool: 'start_worker', args: { who: 'claude', task: 'Fix the parser.' } }) });
    return { sid, body: await r.json() as any };
  };
  const count = () => prefs.all().length;
  for (const [locked, why] of [[true, /answering the locked phone cannot start workers/], [null, /does not say whether it runs with the locked phone's limits/]] as const) {
    const refused = await start({}, locked);
    assert.match(refused.body.error, why);
    assert.deepEqual([sends.length, prefs.all().filter((p) => p.worker_of === refused.sid).length], [0, 0]);
  }
  // Stored as locked from before locking was the phone's: it means nothing now, for the chat or its worker.
  const legacy = await start({ perm_mode: LOCKED });
  assert.equal(legacy.body.ok, true, JSON.stringify(legacy.body));
  assert.deepEqual([prefs.get(sends[0].id)?.perm_mode, sends[0].opts.launch.mode], [null, null]);
  sends.length = 0;

  const before = count(), made = await start({ perm_mode: 'acceptEdits' });
  assert.equal(made.body.ok, true, JSON.stringify(made.body));
  assert.equal(count(), before + 2);
  assert.equal(sends.length, 1);
  const { id, text, opts } = sends[0];
  assert.deepEqual([prefs.get(id)?.worker_of, prefs.get(id)?.perm_mode], [made.sid, 'acceptEdits']);
  assert.deepEqual(opts.launch, { model: 'opus', effort: 'high', mode: 'acceptEdits', worker: true });
  assert.match(text, /^BRIDGE CALL from Gemini[\s\S]*no MCP tools\)\. You write code and nothing else\.[\s\S]*Fix the parser\.$/);
  isolated(buildClaudeLaunch(id, opts, { args: [], env: {} }, {}, FILES).args);
});
