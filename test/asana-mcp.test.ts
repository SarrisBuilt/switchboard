// The Asana tool of a Gemini-run chat (scripts/asana-mcp.mjs). Every call goes to a fake: an injected fetch, or a
// loopback server for the stdio round trip. Nothing reaches Asana.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
// @ts-ignore: a plain .mjs script
import { createAsana, readPat, TOOLS } from '../scripts/asana-mcp.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'asana-mcp.mjs');
const PAT = '2/1200000000000001/1209999999999999:0123456789abcdef0123456789abcdef';

type Seen = { method: string; url: URL; headers: Record<string, string>; body: string };
function fake(handler: (r: Seen) => any) {
  const calls: Seen[] = [];
  const fn = async (url: string, init: any) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const r = { method: init.method, url: new URL(url), headers: init.headers ?? {}, body: String(init.body ?? '') };
    calls.push(r);
    const out = await handler(r);
    return out instanceof Response ? out : new Response(JSON.stringify({ data: out }), { status: 200 });
  };
  return { fn, calls };
}
const asana = (handler: (r: Seen) => any) => { const f = fake(handler); return { a: createAsana({ fetchImpl: f.fn, pat: () => PAT }), f }; };

test('stdio: initialize, tools/list, ping and tools/call round-trip against a loopback Asana', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-asana-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const patFile = path.join(dir, 'pat');
  fs.writeFileSync(patFile, `${PAT}\n`);
  const seen: { url: string; auth: string }[] = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url!, auth: String(req.headers.authorization) });
    const ok = req.url!.startsWith('/app.asana.com/api/1.0/workspaces?');
    res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
    res.end(ok ? JSON.stringify({ data: [{ gid: '111', name: 'Acme' }] }) : JSON.stringify({ errors: [{ message: `token ${req.headers.authorization} lacks access` }] }));
  });
  t.after(() => srv.close());
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH!, HOME: dir, SB_ASANA_PAT_FILE: patFile, SB_ASANA_API_BASE: `http://127.0.0.1:${(srv.address() as any).port}` }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const waiting = new Map<number, (m: any) => void>();
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let n = 0;
  const ask = (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++n; const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 8000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  assert.equal((await ask('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'asana');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  assert.deepEqual((await ask('ping')).result, {});
  const names = (await ask('tools/list')).result.tools.map((x: any) => x.name);
  assert.deepEqual(names, ['asana_list_workspaces', 'asana_list_projects', 'asana_list_project_tasks', 'asana_search_tasks', 'asana_get_task', 'asana_get_task_stories', 'asana_create_task', 'asana_update_task', 'asana_add_comment']);
  const ws = await ask('tools/call', { name: 'asana_list_workspaces', arguments: {} });
  assert.deepEqual(JSON.parse(ws.result.content[0].text), { workspaces: [{ gid: '111', name: 'Acme' }], nextOffset: null, truncated: false });
  const denied = await ask('tools/call', { name: 'asana_get_task', arguments: { taskGid: '42' } });
  assert.equal(denied.result.isError, true);
  assert.ok(!denied.result.content[0].text.includes(PAT), denied.result.content[0].text);
  assert.match(denied.result.content[0].text, /answered 403.*\[REDACTED\]/);
  assert.equal(seen[0].auth, `Bearer ${PAT}`);
  assert.ok(seen.every((s) => !s.url.includes(PAT)), 'the token never goes in a URL');
});

test('read tools ask for the right things and shape the answers', async () => {
  const { a, f } = asana((r) => {
    if (r.url.pathname.endsWith('/tasks/search')) return [{ gid: '9', name: 'Fix tag', completed: false, due_on: '2026-12-30', assignee: { name: 'Sam' }, permalink_url: 'https://app.asana.com/0/9' }];
    if (r.url.pathname.endsWith('/stories')) return [{ gid: 's1', created_at: '2026-12-01', created_by: { name: 'Robin' }, resource_subtype: 'comment_added', text: 'Done?' }];
    if (r.url.pathname === '/api/1.0/projects') return [{ gid: '5', name: 'Web', archived: false, team: { name: 'T' }, permalink_url: 'p' }];
    return [];
  });
  const s = await a.call('asana_search_tasks', { workspaceGid: '111', text: 'tag', assignee: 'me', completed: false, projects: ['5', '6'], limit: 500 });
  assert.equal(s.tasks[0].assignee, 'Sam');
  const q = f.calls[0].url.searchParams;
  assert.equal(f.calls[0].url.pathname, '/api/1.0/workspaces/111/tasks/search');
  assert.deepEqual([q.get('text'), q.get('assignee.any'), q.get('completed'), q.get('projects.any'), q.get('limit')], ['tag', 'me', 'false', '5,6', '100']);
  const st = await a.call('asana_get_task_stories', { taskGid: '9' });
  assert.deepEqual(st.stories[0], { gid: 's1', at: '2026-12-01', by: 'Robin', type: 'comment_added', text: 'Done?' });
  assert.equal((await a.call('asana_list_projects', { workspaceGid: '111' })).projects[0].team, 'T');
  assert.equal(f.calls.at(-1)!.url.searchParams.get('archived'), 'false');
  await a.call('asana_list_project_tasks', { projectGid: '5', completedSince: 'now' });
  assert.equal(f.calls.at(-1)!.url.searchParams.get('completed_since'), 'now');
  await assert.rejects(a.call('asana_get_task', { taskGid: '../workspaces' }), /not a valid id/);
  await assert.rejects(a.call('asana_list_project_tasks', { projectGid: '5', completedSince: 'yesterday-ish' }), /completedSince/);
});

test('lists keep Asana\'s next page: nextOffset and truncated come back, and offset continues from there', async () => {
  const pages: Record<string, any> = {
    '': { data: [{ gid: '1', name: 'A' }, { gid: '2', name: 'B' }], next_page: { offset: 'eyJ0eXAiOiJKV1Qi.page2', path: '/x', uri: 'https://app.asana.com/x' } },
    'eyJ0eXAiOiJKV1Qi.page2': { data: [{ gid: '3', name: 'C' }], next_page: null },
  };
  const { a, f } = asana((r) => new Response(JSON.stringify(pages[r.url.searchParams.get('offset') ?? '']), { status: 200 }));
  for (const [tool, args, key] of [['asana_list_workspaces', {}, 'workspaces'], ['asana_list_projects', { workspaceGid: '111' }, 'projects'],
    ['asana_list_project_tasks', { projectGid: '5' }, 'tasks'], ['asana_get_task_stories', { taskGid: '9' }, 'stories']] as [string, Record<string, unknown>, string][]) {
    const first = await a.call(tool, args);
    assert.deepEqual(first[key].map((x: any) => x.gid), ['1', '2'], tool);
    assert.equal(first.truncated, true, `${tool}: more remain`);
    assert.equal(first.nextOffset, 'eyJ0eXAiOiJKV1Qi.page2');
    assert.equal(f.calls.at(-1)!.url.searchParams.get('offset'), null, 'the first page asks for no offset');
    const second = await a.call(tool, { ...args, offset: first.nextOffset });
    assert.equal(f.calls.at(-1)!.url.searchParams.get('offset'), 'eyJ0eXAiOiJKV1Qi.page2', `${tool}: continues where it left off`);
    assert.deepEqual(second[key].map((x: any) => x.gid), ['3']);
    assert.equal(second.truncated, false); assert.equal(second.nextOffset, null);
  }
  const n = f.calls.length;
  await assert.rejects(a.call('asana_list_workspaces', { offset: 'a b&c' }), /offset must be/);
  assert.equal(f.calls.length, n, 'a bad offset makes no call');
});

test('writes: create, update with the prior fields for undo, comment', async () => {
  const before = { gid: '9', name: 'Old name', notes: 'old notes', completed: false, due_on: null, assignee: { gid: '77', name: 'Sam' } };
  const { a, f } = asana((r) => {
    if (r.method === 'GET') return before;
    const data = JSON.parse(r.body).data;
    if (r.url.pathname.endsWith('/stories')) return { gid: 's9', created_at: '2026-12-21T10:00:00Z', text: data.text };
    if (r.method === 'POST') return { gid: '10', name: data.name, permalink_url: 'https://app.asana.com/0/10' };
    return { ...before, ...data, due_on: data.due_on ?? before.due_on, assignee: data.assignee === null ? null : before.assignee, permalink_url: 'l' };
  });
  const made = await a.call('asana_create_task', { workspaceGid: '111', name: 'New', notes: 'n', projectGids: ['5'], dueOn: '2026-12-31', assignee: 'me' });
  assert.deepEqual(made, { gid: '10', name: 'New', link: 'https://app.asana.com/0/10' });
  assert.deepEqual(JSON.parse(f.calls[0].body), { data: { workspace: '111', name: 'New', notes: 'n', projects: ['5'], due_on: '2026-12-31', assignee: 'me' } });

  const up = await a.call('asana_update_task', { taskGid: '9', name: 'New name', completed: true, dueOn: '2027-01-05', assignee: null });
  assert.deepEqual(up.prior, { name: 'Old name', completed: false, dueOn: null, assignee: '77' }, 'only the fields changed, as they were');
  assert.equal(up.updated.name, 'New name'); assert.equal(up.updated.completed, true); assert.equal(up.updated.assignee, null);
  const calls = f.calls.slice(1).map((c) => c.method);
  assert.deepEqual(calls, ['GET', 'PUT'], 'read first, then write');
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body).data, { name: 'New name', completed: true, due_on: '2027-01-05', assignee: null });
  await assert.rejects(a.call('asana_update_task', { taskGid: '9' }), /at least one/);
  await assert.rejects(a.call('asana_update_task', { taskGid: '9', dueOn: '31/12/2026' }), /YYYY-MM-DD/);
  await assert.rejects(a.call('asana_create_task', { workspaceGid: '111', name: 'x', assignee: 'bob@example.com' }), /assignee/);

  const c = await a.call('asana_add_comment', { taskGid: '9', text: 'Shipped.' });
  assert.deepEqual(c, { taskGid: '9', storyGid: 's9', created_at: '2026-12-21T10:00:00Z' });
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body), { data: { text: 'Shipped.' } });
});

test('the token is scrubbed from every error, and a missing token fails closed with no call', async (t) => {
  const { a } = asana((r) => new Response(JSON.stringify({ errors: [{ message: `bad token ${r.headers.authorization} (${encodeURIComponent(PAT)})` }] }), { status: 401 }));
  const err = await a.call('asana_list_workspaces', {}).catch((e: Error) => e);
  assert.ok(!err.message.includes(PAT) && !err.message.includes(encodeURIComponent(PAT)), err.message);
  assert.match(err.message, /\[REDACTED\]/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-asana-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = path.join(dir, '.env');
  fs.writeFileSync(env, `OTHER=1\nASANA_PAT="${PAT}"\n`);
  assert.equal(readPat(env, { envStyle: true }), PAT);
  fs.writeFileSync(env, 'OTHER=1\n');
  assert.throws(() => readPat(env, { envStyle: true }), /no ASANA_PAT/);
  assert.throws(() => readPat(path.join(dir, 'nope'), { envStyle: true }), /cannot be read/);
  const f = fake(() => []);
  const none = createAsana({ fetchImpl: f.fn, pat: () => readPat(path.join(dir, 'nope'), { envStyle: true }) });
  await assert.rejects(none.call('asana_list_workspaces', {}), /not set up/);
  assert.equal(f.calls.length, 0);
  assert.ok(TOOLS.every((x: any) => x.inputSchema.type === 'object'));
});

test('scrubbing reaches keys and nested values before anything is turned into JSON', async () => {
  // @ts-ignore: a plain .mjs script
  const { makeRedactor, redactValue } = await import('../scripts/lib/mcp-stdio.mjs');
  const redact = makeRedactor();
  redact.add(PAT);
  const out = redactValue({ [PAT]: [PAT, { deep: `x${PAT}y`, n: 5, ok: true, none: null }] }, redact);
  assert.deepEqual(out, { '[REDACTED]': ['[REDACTED]', { deep: 'x[REDACTED]y', n: 5, ok: true, none: null }] });
  assert.equal(redact(JSON.stringify({ e: PAT })), '{"e":"[REDACTED]"}');
});
