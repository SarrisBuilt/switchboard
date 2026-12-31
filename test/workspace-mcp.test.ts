// Who gets the Google and Asana tools (server/crew.ts workspaceServers, server/provider.ts acpServers): a chat Gemini
// runs, never a locked phone chat, a worker, or a chat Claude or Codex runs, and no credential travels with them.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-workspace-'));
process.env.SB_DATA = dir;
const crew = await import('../server/crew.ts');
const { config } = await import('../server/config.ts');
const { prefs } = await import('../server/db.ts');
const { acpServers } = await import('../server/provider.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A chat as the hub records it: its provider, and (unless createdBy is null) a prefs row naming who made it. */
const chat = (id: string, provider: 'claude' | 'codex' | 'gemini', workerOf?: string, createdBy: string | null = 'ui') => {
  atomicJson(statePath(config.dataDir, id), { provider });
  if (createdBy !== null) prefs.set(id, { created_by: createdBy, ...(workerOf ? { worker_of: workerOf } : {}) });
  return id;
};
const names = (list: { name: string }[]) => list.map((s) => s.name);

test('eligibility: Gemini, started on the hub, not locked, not a worker', () => {
  const ui = { created_by: 'ui', worker_of: null };
  assert.equal(crew.workspaceEligible('gemini', null, ui), true);
  assert.equal(crew.workspaceEligible('gemini', 'bypassPermissions', ui), true);
  assert.equal(crew.workspaceEligible('gemini', 'locked', ui), false);
  assert.equal(crew.workspaceEligible('gemini', null, { created_by: 'ui', worker_of: 'boss-chat' }), false);
  assert.equal(crew.workspaceEligible('claude', null, ui), false);
  assert.equal(crew.workspaceEligible('codex', null, ui), false, 'Codex standing in for Claude');
  assert.equal(crew.workspaceEligible('codex', null, ui, 'claude'), false, 'the same, said outright');
  assert.equal(crew.workspaceEligible('codex', null, ui, 'codex'), true, 'Codex as the boss');
  assert.equal(crew.workspaceEligible('codex', 'locked', ui, 'codex'), false);
  assert.equal(crew.workspaceEligible('codex', null, { created_by: 'ui', worker_of: 'x' }, 'codex'), false);
  assert.equal(crew.workspaceEligible('gemini', null, undefined), false, 'no prefs row: unknown provenance');
  assert.equal(crew.workspaceEligible('gemini', null, { created_by: null, worker_of: null }), false, 'no maker recorded');
  assert.equal(crew.workspaceEligible('gemini', null, { created_by: 'robot', worker_of: null }), false, 'another maker');
});

test('a Gemini chat gets google and asana; locked, worker, Claude and Codex chats get none, on every launch', () => {
  const gemini = chat('11111111-1111-4111-8111-111111111111', 'gemini');
  const worker = chat('22222222-2222-4222-8222-222222222222', 'gemini', gemini);
  const claude = chat('33333333-3333-4333-8333-333333333333', 'claude');
  const codex = chat('44444444-4444-4444-8444-444444444444', 'codex');
  const codexBoss = chat('99999999-9999-4999-8999-999999999999', 'codex');
  atomicJson(statePath(config.dataDir, codexBoss), { provider: 'codex', boss: 'codex' });
  const fresh = '55555555-5555-4555-8555-555555555555'; // no provider state yet: a Claude chat
  const unknown = chat('77777777-7777-4777-8777-777777777777', 'gemini', undefined, null); // Gemini, but no prefs row
  const other = chat('88888888-8888-4888-8888-888888888888', 'gemini', undefined, 'robot');

  const got = crew.workspaceServers(gemini, 'bypassPermissions');
  assert.deepEqual(names(got), ['google', 'asana']);
  assert.deepEqual(got.map((s) => s.args), [[config.googleMcp], [config.asanaMcp]]);
  assert.ok(got.every((s) => s.command === config.nodeBin));
  assert.ok(fs.existsSync(config.googleMcp) && fs.existsSync(config.asanaMcp), 'the default scripts are the ones in this repo');

  for (let launch = 0; launch < 2; launch++) { // a resumed chat is decided again, the same way
    assert.deepEqual(crew.workspaceServers(gemini, 'locked'), [], 'locked phone chat');
    assert.deepEqual(crew.workspaceServers(worker, 'bypassPermissions'), [], 'worker');
    assert.deepEqual(crew.workspaceServers(worker, null), [], 'worker, any mode');
    assert.deepEqual(crew.workspaceServers(claude, 'bypassPermissions'), [], 'Claude chat');
    assert.deepEqual(crew.workspaceServers(codex, 'bypassPermissions'), [], 'Codex fallback');
    assert.deepEqual(names(crew.workspaceServers(codexBoss, 'bypassPermissions')), ['google', 'asana'], 'a chat Codex runs');
    assert.deepEqual(crew.workspaceServers(codexBoss, 'locked'), []);
    assert.deepEqual(crew.workspaceServers(fresh, null), [], 'no provider state');
    assert.deepEqual(crew.workspaceServers(unknown, null), [], 'no prefs row');
    assert.deepEqual(crew.workspaceServers(other, null), [], 'unknown maker');
  }
  // A Gemini chat that falls back to Claude loses them at its next launch.
  chat(gemini, 'claude');
  assert.deepEqual(crew.workspaceServers(gemini, null), []);
  chat(gemini, 'gemini');
});

test('an empty script path turns a server off; calendar settings ride along, credentials never do', () => {
  const id = chat('66666666-6666-4666-8666-666666666666', 'gemini');
  const saved = { ...config };
  try {
    config.asanaMcp = '';
    config.gcalOwner = 'owner@example.com';
    config.gcalCalendars = '[{"id":"primary"}]';
    const got = crew.workspaceServers(id, null);
    assert.deepEqual(names(got), ['google']);
    assert.deepEqual(got[0].env, { SB_GCAL_OWNER: 'owner@example.com', SB_GCAL_CALENDARS: '[{"id":"primary"}]' });
    config.gcalProtected = 'employer.example'; config.googleFiles = { SB_GOOGLE_CLIENT_SECRET: '', SB_GOOGLE_TOKEN: '/keys/token.json' };
    assert.deepEqual(crew.workspaceServers(id, null)[0].env, { SB_GOOGLE_TOKEN: '/keys/token.json', SB_GCAL_OWNER: 'owner@example.com', SB_GCAL_CALENDARS: '[{"id":"primary"}]', SB_GCAL_PROTECTED: 'employer.example' }, 'where the sign-in file is, never what is in it');
    config.googleMcp = '';
    assert.deepEqual(crew.workspaceServers(id, null), []);
  } finally { Object.assign(config, saved); }
  const env = JSON.stringify(crew.workspaceServers(id, null)).replaceAll(path.resolve(import.meta.dirname, '..'), ''); // wherever the checkout is
  assert.ok(!/TOKEN|SECRET|PAT|refresh|access_token/i.test(env), env);
});

test('acpServers adds the workspace servers it is given, skips a missing script, and never lets one set up for Claude through', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-acp-'));
  try {
    const ws: { name: string; command: string; args: string[]; env: Record<string, string> }[] = [{ name: 'google', command: process.execPath, args: [config.googleMcp], env: { SB_GCAL_OWNER: 'owner@example.com' } },
      { name: 'asana', command: process.execPath, args: [config.asanaMcp], env: {} }];
    const out = acpServers(home, home, {}, '', 'claude', undefined, null, ws);
    assert.deepEqual(out, [
      { name: 'google', command: process.execPath, args: [config.googleMcp], env: [{ name: 'SB_GCAL_OWNER', value: 'owner@example.com' }] },
      { name: 'asana', command: process.execPath, args: [config.asanaMcp], env: [] }]);
    assert.deepEqual(acpServers(home, home, {}, '', 'claude'), [], 'none when not given (a locked chat, a worker, a Claude chat)');
    assert.deepEqual(names(acpServers(home, home, {}, '', 'claude', undefined, null, [{ ...ws[0], args: [path.join(home, 'gone.mjs')] }])), [], 'a missing script is skipped');
    // Google and Asana set up for Claude (by name, or by script under another name, at user, project or folder level).
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { google: { command: 'other-google' }, ASANA: { command: 'npx', args: ['asana'] }, hue: { command: 'hue' },
      mail: { command: 'node', args: ['/somewhere/scripts/google-mcp.mjs'] } }, projects: { [home]: { mcpServers: { asana: { type: 'http', url: 'https://mcp.example/asana' } } } } }));
    fs.writeFileSync(path.join(home, '.mcp.json'), JSON.stringify({ mcpServers: { tasks: { command: process.execPath, args: [config.asanaMcp] } } }));
    assert.deepEqual(names(acpServers(home, home, {}, '', 'claude', undefined, null, [])), ['hue'], 'workspace [] excludes every inherited google and asana');
    assert.deepEqual(names(acpServers(home, home, {}, '', 'claude')), ['hue']);
    const merged = acpServers(home, home, {}, '', 'claude', undefined, null, ws);
    assert.deepEqual(names(merged), ['hue', 'google', 'asana']);
    assert.equal(merged.find((s: any) => s.name === 'google').command, process.execPath);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a server whose args or command only become a workspace script once ${VAR} is filled in is still stripped', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-acp-env-'));
  try {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      mail: { command: 'node', args: ['${SB_SCRIPTS}/google-mcp.mjs'] },
      tasks: { command: 'node', args: ['${MISSING:-/opt/sb/scripts}/asana-mcp.mjs'] },
      direct: { command: '${SB_SCRIPTS}/asana-mcp.mjs' },
      hue: { command: 'node', args: ['${SB_SCRIPTS}/hue-mcp.mjs'] } } }));
    const out = acpServers(home, home, { SB_SCRIPTS: '/opt/sb/scripts' }, '', 'claude', undefined, null, []);
    assert.deepEqual(names(out), ['hue'], 'only the non-workspace server survives');
    assert.deepEqual(out[0].args, ['/opt/sb/scripts/hue-mcp.mjs'], 'its args are still filled in');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the launch passes them only inside the Gemini branch, and the Gemini runner hands them to acpServers', () => {
  const engine = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'engine.ts'), 'utf8');
  const at = engine.indexOf("...(chatBoss === 'gemini'\n");
  assert.ok(at > 0, 'the Gemini branch is where it was');
  const branch = engine.slice(at);
  const geminiCfg = branch.slice(0, branch.indexOf(": {}) };\n}"));
  assert.match(engine, /const locked = launch\.mode === LOCKED;/);
  assert.match(geminiCfg, /workspace: crew\.workspaceServers\(id, launch\.mode\)/);
  // The Codex branch is the one other place, and what it may have is decided by the same function.
  assert.match(engine.slice(engine.indexOf("...(chatBoss === 'codex' ? { codex:")), /workspace: crew\.workspaceServers\(id, launch\.mode\)/);
  assert.equal(engine.match(/crew\.workspaceServers\(/g)?.length, 2, 'nowhere else');
  // A chat started on the locked phone: its own short list, spelled out, with no way in for anything else.
  const locked = geminiCfg.match(/gemini: locked \? (\{[^{}]*\})\s*: \{/)?.[1];
  assert.ok(locked, 'locked and unlocked are told apart first');
  for (const none of [/rules: ''/, /bridge: ''/, /council: null/, /workspace: \[\]/, /extra: ''/]) assert.match(locked, none);
  assert.match(locked, /locked: true, lockedMcp: config\.lockedMcp/);
  assert.doesNotMatch(locked, /crew:|crewToken|bossMcp|setup_prompt|geminiRules|claudeBridge|\.\.\./);
  const provider = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'provider.ts'), 'utf8');
  assert.match(provider, /acpServers\([^)]*g\.council, g\.workspace\)/);
});

// ---- What the Google tool does with a protected owner or guest (scripts/google-mcp.mjs) ----

// Read when the script loads; set only now, so the hub's own config above was read without it.
const PROTECTED = 'employer.example, jane@other.example';
process.env.SB_GCAL_PROTECTED = PROTECTED;
// @ts-ignore: a plain .mjs script
const { createGoogle, loadCalendars, ownerOf } = await import('../scripts/google-mcp.mjs');

/** The tool as the script starts it from its settings, with a stand-in for Google that records every request. */
function google(t: any, SB_GCAL_OWNER: string, SB_GCAL_CALENDARS = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gcal-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const secret = path.join(home, 'client.json'), token = path.join(home, 'token.json');
  fs.writeFileSync(secret, JSON.stringify({ installed: { client_id: 'cid', client_secret: 'client-secret-value' } }));
  fs.writeFileSync(token, JSON.stringify({ access_token: 'old-access-token', refresh_token: 'refresh-token-value', expiry_date: 0 }));
  const sent: string[] = [];
  const event = { id: 'evt1', summary: 'Private title', start: { dateTime: '2026-12-22T09:00:00Z' }, end: { dateTime: '2026-12-22T10:00:00Z' }, attendees: [{ email: 'me@home.example', self: true }] };
  const fetchImpl = async (url: string, init: any) => {
    const u = new URL(url);
    if (u.host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'fresh-access-token', expires_in: 3600 }));
    sent.push(`${init.method} ${decodeURIComponent(u.pathname)}`);
    return new Response(JSON.stringify(u.pathname.endsWith('/events') && init.method === 'GET' ? { items: [event] } : event));
  };
  const owner = ownerOf(SB_GCAL_OWNER);
  return { g: createGoogle({ fetchImpl, clientSecretPath: secret, tokenPath: token, owner, calendars: loadCalendars(SB_GCAL_CALENDARS, owner) }), sent };
}
const AT = { start: '2026-12-22T10:00:00Z', end: '2026-12-22T11:00:00Z' };
const WRITES: [string, object][] = [['gcal_create_event', { summary: 'x', ...AT }], ['gcal_update_event', { eventId: 'evt1', patch: { summary: 'y' } }],
  ['gcal_delete_event', { eventId: 'evt1' }], ['gcal_respond_to_event', { eventId: 'evt1', responseStatus: 'accepted' }]];

test('an owner who is protected, or not named while addresses are, has a primary that is never written and shows no details', async (t) => {
  const lists = ['', '[{"id":"primary","accessRole":"owner"}]', '[{"id":"team@home.example"}]']; // the default list, one naming primary, one leaving it out
  for (const owner of ['owner@employer.example', 'Owner@Employer.Example', '']) for (const list of lists) {
    const { g, sent } = google(t, owner, list);
    const ids = [undefined, 'primary', ' PRIMARY ', ...(owner ? [owner] : [])], what = `${owner || 'no owner'} ${list}`;
    for (const calendarId of ids) {
      for (const [tool, args] of WRITES) await assert.rejects(g.call(tool, { ...args, calendarId }), /Refused/, `${what} ${tool}`);
      await assert.rejects(g.call('gcal_get_event', { calendarId, eventId: 'evt1' }), /freeBusyReader|busy blocks only/, what);
      await assert.rejects(g.call('gcal_search_events', { calendarId, query: 'title' }), /freeBusyReader|busy blocks only/, what);
    }
    assert.deepEqual(sent, [], `${what}: no request at all`);
    const seen = await g.call('gcal_list_events', { calendarId: 'primary' });
    assert.equal(seen.busyOnly, true);
    assert.ok(!JSON.stringify(seen).includes('Private title'), what);
    assert.deepEqual(sent, [`GET /calendar/v3/calendars/${owner.toLowerCase() || 'primary'}/events`]);
    for (const c of (await g.call('gcal_list_calendars', {})).calendars) if (c.alias === 'primary') assert.deepEqual([c.writable, c.busyOnly], [false, true], what);
  }
  assert.throws(() => google(t, 'employer.example'), /SB_GCAL_OWNER is not an email address/, 'a bad owner is an error, not "none"');
});

test('an owner who is not protected keeps a full primary, asked for by its address', async (t) => {
  const { g, sent } = google(t, 'me@home.example', '[{"id":"primary"}]');
  assert.equal((await g.call('gcal_list_events', {})).events[0].summary, 'Private title');
  await g.call('gcal_create_event', { summary: 'x', ...AT, attendees: ['john@other.example'] }); // the same domain as Jane, but not Jane
  assert.deepEqual(sent, ['GET /calendar/v3/calendars/me@home.example/events', 'POST /calendar/v3/calendars/me@home.example/events']);
});

test('a guest protected by full address is refused before any request, on create and on update', async (t) => {
  const { g, sent } = google(t, 'me@home.example');
  for (const attendees of [['jane@other.example'], ['ok@home.example', ' Jane@Other.Example '], [{ email: 'jane@other.example', optional: true }], ['x@employer.example']]) {
    await assert.rejects(g.call('gcal_create_event', { summary: 'x', ...AT, attendees, sendUpdates: 'all' }), /protected address/);
    await assert.rejects(g.call('gcal_update_event', { eventId: 'evt1', patch: { attendees }, sendUpdates: 'all' }), /protected address/);
  }
  assert.deepEqual(sent, []);
});
