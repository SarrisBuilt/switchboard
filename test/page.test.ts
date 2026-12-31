// The page's own code (web/src) in a stand-in for a browser: how it gets its line back after a sleep, what goes out with a
// message, and what is on the screen.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { transformSync } from 'rolldown/utils';
import { MiniElement, all, click, furnish } from './mini-dom.ts';

// What Vite does for the page: './store' found without its ending, components turned into plain JS, a picture is its address.
// A `?fresh` on the first file goes on to all of the page's own files: a page of its own, as just opened.
registerHooks({
  resolve: (spec, ctx, next) => {
    if (!/\/web\/src\//.test(ctx.parentURL ?? '')) return next(spec, ctx);
    if (spec === 'dompurify') return next('data:text/javascript,export default { addHook() {}, sanitize: (s) => s }', ctx); // needs a real page
    if (!/^\.\/[\w-]+$/.test(spec)) return next(spec, ctx);
    return next(`${spec}.ts${fs.existsSync(new URL(`${spec}.tsx`, ctx.parentURL)) ? 'x' : ''}${new URL(ctx.parentURL!).search}`, ctx);
  },
  load: (url, ctx, next) => {
    const { pathname } = new URL(url);
    if (/\/web\/src\/.*\.png$/.test(pathname)) return { format: 'module', shortCircuit: true, source: 'export default "picture.png"' };
    if (!/\/web\/src\/.*\.tsx$/.test(pathname)) return next(url, ctx);
    return { format: 'module', shortCircuit: true, source: transformSync(pathname, fs.readFileSync(pathname, 'utf8'), { jsx: { runtime: 'automatic', development: false } }).code };
  },
});

// ---------- the browser ----------
const g = globalThis as any;
// The page's long waits (its own rounds, a toast) do not keep the test alive.
const realInterval = setInterval, realTimeout = setTimeout;
g.setInterval = (...a: Parameters<typeof setInterval>) => realInterval(...a).unref();
g.setTimeout = (f: () => void, ms?: number) => { const t = realTimeout(f, ms); return (ms ?? 0) > 5000 ? t.unref() : t; };
class Target { on = new Map<string, Set<(e: any) => void>>(); addEventListener(t: string, f: any) { if (!this.on.has(t)) this.on.set(t, new Set()); this.on.get(t)!.add(f); } removeEventListener() {} fire(t: string, e: any = {}) { for (const f of this.on.get(t) ?? []) f(e); } }
const win = new Target(), doc = Object.assign(new Target(), { visibilityState: 'visible', hidden: false, hasFocus: () => true });
const loc = { protocol: 'https:', host: 'chat.test', origin: 'https://chat.test', pathname: '/', hash: '#/', href: '' };
const move = (_: unknown, __: string, to: string) => { loc.hash = to.slice(to.indexOf('#')); };
const store = new Map<string, string>([['sb.ui', JSON.stringify({ autoSeen: true, launch: { gmodel: 'gemini-4-carbon', geffort: 'low' } })],
  ['sb.drafts', JSON.stringify({ new: 'typed before', 'new-locked': 'from an older version' })]]);
class Line { // a WebSocket whose other end is the test
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; static all: Line[] = [];
  readyState = 0; sent: any[] = []; onopen?: () => void; onclose?: (e: any) => void; onmessage?: (e: any) => void; url: string;
  constructor(url: string) { this.url = url; Line.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 2; } // the goodbye needs an answer: on a dead line none comes
  open() { this.readyState = 1; this.onopen?.(); }
  hear(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); }
  shut(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  asked(t: string) { return this.sent.filter((m) => m.t === t); }
}
Object.assign(g, {
  window: g, document: doc, location: loc, history: { replaceState: move, pushState: move }, WebSocket: Line,
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } },
  addEventListener: win.addEventListener.bind(win), removeEventListener() {},
  fetch: async (url: string, o: any) => {
    const body = url === '/api/boss' ? JSON.parse(o.body) : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  },
});
Object.defineProperty(g, 'navigator', { configurable: true, value: {} });

const load = (file: string): Promise<any> => import(new URL(`../web/src/${file}`, import.meta.url).href);
const S = await load('store.ts');
after(() => { for (const k of ['document', 'window']) delete g[k]; });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => unknown, what: string) => { for (const end = Date.now() + 5000; !ok();) { if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await tick(5); } };
const line = () => Line.all.at(-1)!;
const hello = () => ({ t: 'hello', sessions: [], groups: [], rate: null, router: true, boss: 'gemini' });
const show = (on: boolean) => { doc.hidden = !on; doc.visibilityState = on ? 'visible' : 'hidden'; doc.fire('visibilitychange'); };

test('a choice of Gemini\'s model from before Auto gives way to it once', () => {
  assert.equal(S.get().newDraft.gmodel, 'auto');
  S.setNewDraft({ gmodel: 'gemini-4-carbon' });
  assert.deepEqual([JSON.parse(store.get('sb.ui')!).launch.gmodel, JSON.parse(store.get('sb.ui')!).geminiAutoSeen], ['gemini-4-carbon', true], 'one made since is kept');
  S.setNewDraft({ gmodel: 'auto' });
});

test('unsent words come back after a reload; a box no page shows any more does not hold a reload back', () => {
  assert.deepEqual(Object.keys(S.get().drafts), ['new']);
  assert.equal(S.get().drafts.new.text, 'typed before');
  S.setDraft('new', null);
});

// ---------- the line ----------
test('one line at a time, and it comes back by itself', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  S.connect(); S.connect();
  assert.equal(Line.all.length, 1, 'not a second one while the first is on its way');
  const a = line(); a.open(); a.hear(hello()); S.connect();
  assert.equal(Line.all.length, 1); assert.equal(S.get().connected, true);
  a.shut();
  assert.equal(S.get().connected, false);
  t.mock.timers.tick(499); assert.equal(Line.all.length, 1);
  t.mock.timers.tick(1); assert.equal(Line.all.length, 2);
  line().shut(); t.mock.timers.tick(999); assert.equal(Line.all.length, 2, 'waits longer each time');
  // Back on screen meanwhile: at once, and the try that was due does not open another.
  show(false); show(true);
  assert.equal(Line.all.length, 3); t.mock.timers.tick(60_000); assert.equal(Line.all.length, 3);
  line().shut(); win.fire('online'); assert.equal(Line.all.length, 4, 'back online too');
  line().open(); line().hear(hello());
});

test('back after a sleep: a line that answers stays, one that does not is replaced, and the old one has no say in the new one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const a = line(), n = Line.all.length;
  const nap = (ms: number) => { show(false); t.mock.timers.tick(ms); show(true); };
  nap(4999); assert.equal(a.asked('ping').length, 0, 'a glance away asks nothing');
  nap(5000); assert.equal(a.asked('ping').length, 1);
  win.fire('online'); assert.equal(a.asked('ping').length, 1, 'one question at a time');
  a.hear({ t: 'res', rid: a.asked('ping')[0].rid, ok: true, pong: true });
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(10_000); assert.deepEqual([Line.all.length, a.readyState], [n, 1], 'it answered');

  // No answer in 3 s. What waited on the line hears so at once, and the new one does not wait for the old one's goodbye.
  win.fire('online');
  let told = false; void S.setAutoRoute('some chat', true).then(() => { told = true; });
  t.mock.timers.tick(2999); assert.equal(a.readyState, 1);
  t.mock.timers.tick(1); assert.deepEqual([a.readyState, S.get().connected], [2, false]);
  await Promise.resolve(); await Promise.resolve(); assert.ok(told);
  t.mock.timers.tick(500); assert.equal(Line.all.length, n + 1);
  const b = line(); b.open(); b.hear(hello()); assert.equal(S.get().connected, true);
  a.hear({ t: 'boss', boss: 'claude' }); assert.equal(S.get().boss, 'gemini', 'late words of the old line');
  for (const code of [1006, 1001]) {
    a.shut(code); t.mock.timers.tick(60_000);
    assert.deepEqual([S.get().connected, Line.all.length, loc.href], [true, n + 1, ''], `its late goodbye (${code})`);
  }

  // The line drops by itself while a question is out: that question's time running out does not touch the next line.
  win.fire('online'); assert.equal(b.asked('ping').length, 1);
  t.mock.timers.tick(1000); b.shut(); t.mock.timers.tick(500);
  const c = line(); assert.equal(Line.all.length, n + 2); c.open(); c.hear(hello());
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(10_000); assert.deepEqual([c.readyState, Line.all.length], [1, n + 2]);
  win.fire('online'); assert.equal(c.asked('ping').length, 1, 'and the new line can be asked too');
  c.hear({ t: 'res', rid: c.asked('ping')[0].rid, ok: true });
  await Promise.resolve();
});

// ---------- what goes out ----------
const answer = async (m: any, ok = true) => { line().hear({ t: 'res', rid: m.rid, ok, ...(ok ? {} : { error: 'no' }) }); await tick(); };

test('Auto goes out as Auto with no judge set up either; a model picked by hand goes with its level', async () => {
  line().hear({ ...hello(), router: false });
  const send = async (gmodel: string) => {
    S.select('new'); S.setNewDraft({ gmodel, geffort: 'high' });
    const sent = S.sendMessage('Look this up', []), m = line().asked('new').at(-1);
    await answer(m); assert.equal(await sent, 'ok');
    assert.equal(S.get().current, m.id, 'the screen is that chat\'s now');
    return [m.boss, m.model, m.effort];
  };
  assert.equal(S.get().router, false);
  assert.deepEqual(await send('auto'), [undefined, 'auto', undefined]);
  assert.deepEqual(await send('gemini-4-carbon'), [undefined, 'gemini-4-carbon', 'high']);
  S.setNewDraft({ gmodel: 'auto' }); line().hear(hello());
});

test('a new chat takes its background, setup and mode along, once; a message into a chat takes none', async () => {
  line().hear({ ...hello(), setups: [{ id: 'x', name: 'Mine', boss: 'gemini', model: null, effort: null, mode: null, prompt: 'p', notes: '' }] });
  S.select('new'); S.setNewDraft({ name: ' Launch ', contextId: 'client:1', setupId: 'x', mode: 'manual' });
  void S.sendMessage('Plan it', []);
  const m = line().asked('new').at(-1);
  assert.deepEqual([m.name, m.contextId, m.setupId, m.mode], ['Launch', 'client:1', 'x', 'manual']);
  await answer(m);
  assert.deepEqual([S.get().newDraft.name, S.get().newDraft.contextId, S.get().newDraft.setupId], ['', null, null]);
  void S.sendMessage('Go on', []);
  const next = line().asked('send').at(-1);
  assert.deepEqual([next.id, next.text, next.contextId, next.setupId, next.mode], [m.id, 'Go on', undefined, undefined, undefined]);
  await answer(next);
  S.setNewDraft({ mode: 'bypassPermissions' });
});

test('a message to the worker in the drawer goes to it, and the open chat stays open', async () => {
  const [boss, worker] = [crypto.randomUUID(), crypto.randomUUID()];
  line().hear({ ...hello(), sessions: [{ id: boss, title: 'Boss' }, { id: worker, title: 'Worker', workerOf: boss }] });
  S.openSession(worker);
  assert.deepEqual([S.get().current, S.get().drawerId, line().asked('peek').at(-1).id], [boss, worker, worker], 'beside its boss\'s chat');
  const sent = S.sendMessageTo(worker, 'And the tests'), m = line().asked('send').at(-1);
  await answer(m);
  assert.deepEqual([await sent, m.id, S.get().current], ['ok', worker, boss]);
  assert.equal(await S.sendMessageTo(crypto.randomUUID(), 'x'), 'failed', 'one that is not in the list');
  S.closeDrawer(); assert.equal(line().asked('unpeek').at(-1).id, worker);
});

test('a link attaches its background to New, once', async () => {
  const was = g.fetch, asked: string[] = [];
  g.fetch = async (url: string) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ context: { id: 'client:7', name: 'Acme' } }) }; };
  try {
    loc.hash = '#/new?context=client:7'; S.routeFromHash();
    await until(() => S.get().linked, 'the background');
    assert.deepEqual([S.get().current, S.get().linked.name, S.get().newDraft.contextId, asked], ['new', 'Acme', 'client:7', ['/api/context?id=client%3A7']]);
  } finally { g.fetch = was; S.unlink(); }
  assert.deepEqual([S.get().linked, S.get().newDraft.contextId, loc.hash], [null, null, '#/new']);
});

// ---------- a service worker an older version left ----------
test('the old service worker and its push subscription go, another stays, and nothing here can break the page', async () => {
  const { retireServiceWorker } = await load('retire-sw.ts'), did: string[] = [];
  const reg = (at: string, more: object = {}) => ({ active: { scriptURL: at }, waiting: null, installing: null, unregister: async () => { did.push(`gone ${at}`); return true; },
    pushManager: { getSubscription: async () => ({ unsubscribe: async () => { did.push(`unsubscribed ${at}`); return true; } }) }, ...more });
  const mine = 'https://chat.test/sw.js', run = async (sw: unknown) => { did.length = 0; g.navigator.serviceWorker = sw; await retireServiceWorker(); return [...did]; };
  const has = (...regs: object[]) => ({ getRegistrations: async () => regs });
  try {
    assert.deepEqual(await run(has(reg('https://chat.test/other/sw.js'), reg(mine), reg('https://chat.test/sw.js?x'), reg('https://else.test/sw.js'))), [`unsubscribed ${mine}`, `gone ${mine}`]);
    assert.deepEqual(await run(has(reg(mine, { active: null, waiting: { scriptURL: mine }, pushManager: undefined }))), [`gone ${mine}`], 'one still waiting, in a browser with no push');
    assert.deepEqual(await run(has(reg(mine, { pushManager: { getSubscription: async () => null } }))), [`gone ${mine}`], 'never subscribed');
    assert.deepEqual(await run(has(reg(mine, { pushManager: { getSubscription: async () => { throw new Error('no'); } } }))), [`gone ${mine}`]);
    for (const sw of [undefined, has(), { getRegistrations: async () => { throw new Error('insecure'); } }, has(reg(mine, { unregister: async () => { throw new Error('no'); } }))]) await run(sw);
  } finally { delete g.navigator.serviceWorker; }
});

// ---------- what is on the screen, drawn by the page's own components: a page just opened ----------
const CHAT = crypto.randomUUID(), OTHER = crypto.randomUUID(), WORKER = crypto.randomUUID(), TERM = crypto.randomUUID();
const chat = (id: string, title: string, over: object = {}) => ({ id, title, name: null, claudeTitle: '', liveName: '', firstPrompt: '', lastPrompt: '', groupId: null, pinned: false, archived: false, cwd: '/', firstAt: 1, lastAt: Date.now(), lastAsstAt: 0, nPrompts: 1,
  provider: 'claude', where: 'here', status: 'idle', pid: 1, unread: false, error: null, automation: false, createdHere: true, hasTranscript: true, model: 'opus', mode: 'bypassPermissions', baseMode: 'bypassPermissions', effort: 'high', bgTasks: 0, asking: null,
  ctx: 10, ctxUsed: 1, ctxMax: 10, compacting: false, autoCompact: true, context: null, branchOf: null, branchAt: null, autoRoute: true, routeNote: null, progress: null, markedDone: false, workerOf: null, heartbeat: null, settling: false, retrying: null, ...over });
const OLD = Date.now() - 20 * 86400_000;
const LIST = [chat(CHAT, 'Plan the launch', { groupId: 'g1', bgTasks: 1, heartbeat: { every: 10, until: Date.now() + 3600_000 }, progress: { state: 'stalled', line: 'Left: the rest' } }),
  chat(OTHER, 'Lights and fans', { where: 'closed', status: 'closed', lastAt: OLD }), chat(WORKER, 'Fix the parser', { workerOf: CHAT }), chat(TERM, 'In a terminal', { where: 'terminal' })];
const ITEMS = [{ key: 'u1', k: 'user', at: 1, text: 'What is left to do?' }, { key: 'a1:0', k: 'text', at: 2, text: 'Two things are left.' }];

test('on screen: every chat, and every control of the list, of a chat and of its menu; each asks the server for what it says', async (t) => {
  furnish(doc, g); g.navigator.userAgent = 'test';
  const wasFetch = g.fetch, posts: string[] = [];
  g.fetch = async (url: string, o: any) => { if (o?.method === 'POST') posts.push(url);
    const body = url.startsWith('/api/fleet') ? { fleet: { tape: null, at: Date.now(), failed: false } } : url === '/api/swear' ? { on: true, available: true } : o?.method === 'POST' ? { ok: true, undo: 't' } : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body }; };
  loc.hash = '#/fleet'; // where they were when the page was last open
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?fresh'), P = await load('store.ts?fresh');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); g.fetch = wasFetch; });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!;
  /** Answers all the page asks: the open chat's conversation, and yes to the rest. */
  const answerAll = () => { for (const m of wire.sent.splice(0)) wire.hear({ t: 'res', rid: m.rid, ok: true, ...(m.t === 'sub' || m.t === 'peek' ? { items: m.id === CHAT ? ITEMS : [], start: 0, overlay: null, arrived: [], found: false, cut: null, interactions: m.id === CHAT ? [{ requestId: 'q', tool: 'Bash', input: { command: 'ls' }, at: 1 }] : [], bg: [{ task_id: 'b1', description: 'dev server' }], commands: ['compact'] } : {}) }); };
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); answerAll(); } };
  /** The names of everything on screen that can be used: its words, its label or its hint. */
  const usable = () => all(root).filter((e) => /^(BUTTON|SELECT|TEXTAREA|INPUT)$/.test(e.tagName) && !(() => { for (let x: any = e; x; x = x.parentNode) if (x.attrs?.has('disabled')) return true; return false; })())
    .map((e) => [e.tagName === 'SELECT' ? '' : e.textContent, e.getAttribute('aria-label'), e.getAttribute('title')].filter(Boolean).join(' | '));
  const has = (what: RegExp) => usable().some((n) => what.test(n));
  const button = (what: RegExp) => all(root).find((e) => e.tagName === 'BUTTON' && what.test(`${e.textContent} | ${e.getAttribute('aria-label')}`))!;
  const says = (what: string) => root.textContent.includes(what);

  const SIDE = { fleet: /fleet in its own app|What your agents/, switch: /runs every new chat/, 'take over all': /^Take over 1 idle/, 'group menu': /Group menu/, 'chat menu': /Session menu/, 'new group': /^\s*New group$/, 'archive old': /idle over 7 days/, guide: /^\s*Guide/ };
  const HEAD = { rename: /Rename \(F2\)/, group: /^Group$/, heartbeat: /End the heartbeat/, 'mark done': /^Mark done/, stop: /Stop the claude process/, branch: /Branch from here/, answer: /^(Allow|Deny)$/, swear: /^Swear/, attach: /^Attach files/ };
  const MENU = { model: /^Model:/, effort: /^Effort:/, permissions: /^Permissions:/, plan: /^Plan mode/, 'auto-pick': /Auto-pick/, 'auto-compact': /Auto-compact/, compact: /^Compact now/, branch: /^Branch from now/, terminal: /^Open in terminal/, stop: /^Stop process/, pin: /^Pin to top/, archive: /^Archive▸?$|^Archive$/, move: /^Move to/, id: /^Copy session id/ };
  const shown = (xs: Record<string, RegExp>) => Object.entries(xs).filter(([, re]) => has(re)).map(([k]) => k);
  const GONE = /phone|voice|talk|\bmic\b|passcode|unlock|\bmute\b|alerts/i;

  wire.open(); wire.hear({ ...hello(), sessions: LIST, groups: [{ id: 'g1', name: 'Work', sort: 1, n: 0 }], compact: { pct: 80, tokens: 0, quietMin: 5 } });
  await settle();
  assert.deepEqual([P.get().current, loc.hash, !!button(/Read again/)], ['fleet', '#/fleet', true], 'the page they had asked for');
  assert.deepEqual(shown(SIDE), Object.keys(SIDE));
  for (const s of ['Plan the launch', 'Lights and fans', 'In a terminal']) assert.ok(says(s), s);
  P.select('new'); await settle();
  assert.ok(has(/edit or delete setups/));
  assert.deepEqual(usable().filter((n) => GONE.test(n)), []);

  P.select(CHAT); await settle();
  click(button(/Session actions/)); await settle();
  assert.deepEqual([shown(SIDE), shown(HEAD), shown(MENU)], [Object.keys(SIDE), Object.keys(HEAD), Object.keys(MENU)]);
  for (const s of ['What is left to do?', 'Two things are left.']) assert.ok(says(s), s);
  assert.deepEqual(usable().filter((n) => GONE.test(n)), []);

  // A chat in a terminal can be taken over; a worker opens in the drawer beside its boss's chat.
  P.select(TERM); await settle(); assert.ok(has(/^\s*Take over$|^\s*Take over \|/));
  P.openSession(WORKER); await settle(); assert.deepEqual([P.get().current, P.get().drawerId], [CHAT, WORKER]);
  P.closeDrawer();
  wire.hear({ t: 'session', id: CHAT, s: chat(CHAT, 'Plan the launch', { status: 'busy' }) }); await settle();
  assert.ok(has(/Stop this reply/));

  posts.length = 0;
  await P.rename(CHAT, 'x'); await P.deleteSetup('x');
  assert.deepEqual(posts, [`/api/sessions/${CHAT}/name`, '/api/setups/delete']);
  const asks = async (f: () => unknown) => { wire.sent.length = 0; const done = f(), m = wire.sent.find((x: any) => x.t !== 'seen'); answerAll(); await done; return m?.t; };
  assert.deepEqual([await asks(() => P.setModel(CHAT, 'opus')), await asks(() => P.stopTask(CHAT, 'b1')), await asks(() => P.clearHeartbeat(CHAT)), await asks(() => P.openInTerminal(CHAT)), await asks(() => P.answer(CHAT, 'q', { behavior: 'deny', message: 'x' })), await asks(() => P.refreshHealthRules())],
    ['model', 'stopTask', 'heartbeat', 'terminal', 'respond', 'healthRefreshRules']);
});

test('on screen: New belongs to nobody, a name typed first picks who and brings their own settings, and the list can show one boss\'s chats', async (t) => {
  furnish(doc, g); loc.hash = '#/new';
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?typed'), P = await load('store.ts?typed');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!, GEM = crypto.randomUUID(), look = (doc as any).documentElement.dataset;
  let ok = true;
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); for (const m of wire.sent.splice(0)) { if (m.t === 'new') sent.push(m); wire.hear({ t: 'res', rid: m.rid, ok: m.t !== 'new' || ok, ...(ok ? {} : { error: 'no' }), ...(m.t === 'sub' ? { items: [], start: 0, overlay: null } : {}) }); } } };
  const sent: any[] = [], says = (what: string) => root.textContent.includes(what);
  const list = [...LIST, chat(GEM, 'Pantry for the week', { provider: 'gemini' }), chat(crypto.randomUUID(), 'Ask about the shelf', { workerOf: GEM, status: 'waiting' })];
  const setups = [{ id: 's1', name: 'Quick Gemini', boss: 'gemini', model: null, effort: null, mode: null, prompt: '', notes: '' }];
  wire.open(); wire.hear({ ...hello(), boss: 'gemini', setups, sessions: list, groups: [{ id: 'g1', name: 'Work', sort: 1, n: 0 }, { id: 'g2', name: 'Empty one', sort: 2, n: 1 }] }); await settle();
  /** What the setting called this shows, and what it offers. */
  const field = (label: string) => { const l = all(root).find((e) => e.tagName === 'LABEL' && e.textContent.startsWith(label))!; return l.options.map((o) => o.textContent); };

  // New, under Gemini's switch.
  P.select('new'); P.setNewDraft({ gmodel: 'gemini-4-carbon', geffort: 'low', model: 'opus', effort: 'high', setupId: 's1' }); await settle();
  const kept = () => { const { gmodel, geffort, model, effort, setupId } = P.get().newDraft; return [gmodel, geffort, model, effort, setupId]; }, was = kept();
  assert.equal(look.boss, 'neutral');
  assert.ok(says('Hello') && says('Default: Gemini') && !says('Routing to'));
  assert.ok(field('Model').includes('Carbon') && field('Setup').includes('Quick Gemini'));
  P.setDraft('new', { text: 'Claude, fix it', images: [], files: [] }); await settle();
  assert.ok(says('Routing to Claude') && says('Default: Gemini'));
  assert.ok(field('Model').includes('opus') && !field('Model').includes('Carbon') && !field('Setup').includes('Quick Gemini'));
  assert.equal(look.boss, 'neutral');
  P.setDraft('new', { text: 'Claudette', images: [], files: [] }); await settle();
  assert.ok(!says('Routing to') && field('Model').includes('Carbon') && field('Setup').includes('Quick Gemini'));
  assert.deepEqual(kept(), was, 'nothing of either boss was lost on the way');

  // The list: one boss's chats, their workers with them, and no empty groups but those of All.
  const pill = (name: string) => all(root).find((e) => e.tagName === 'BUTTON' && e.hasAttribute('aria-pressed') && new RegExp(`^${name} \\d+$`).test(e.textContent))!;
  assert.deepEqual(['All', 'Gemini', 'Claude', 'Codex'].map((n) => pill(n).textContent), ['All 4', 'Gemini 1', 'Claude 3', 'Codex 0']);
  const group = (name: string) => all(root).some((e) => e.tagName === 'BUTTON' && new RegExp(`${name} ?\\d+$`).test(e.textContent)); // its heading in the list, not its place in New's own choices
  assert.ok(group('Empty one') && says('Plan the launch') && says('Pantry for the week'));
  click(pill('Gemini')); await settle();
  assert.ok(says('Pantry for the week') && says('Ask about the shelf') && !says('Plan the launch') && !group('Empty one'));
  assert.ok(says('Take over 1 idle terminal'), 'what acts on every chat does not follow the filter');
  assert.equal(JSON.parse(store.get('sb.ui')!).bossFilter, 'gemini');
  P.setQuery('launch'); await settle(); assert.ok(says('No Gemini chats match that search.') || says('Searching'));
  P.setQuery(''); await settle();

  // A new chat with Claude: one that did not start leaves the filter alone, one that did is not hidden by it.
  const send = async () => { P.select('new'); P.setDraft('new', { text: 'Claude, fix it', images: [], files: [] }); P.setNewDraft({ setupId: 's1' }); await settle(); click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await settle(); return sent.at(-1); };
  ok = false; await send(); assert.equal(P.get().bossFilter, 'gemini');
  ok = true; const m = await send();
  assert.deepEqual([m.boss, m.model, m.effort, m.setupId, m.text], ['claude', 'opus', 'high', undefined, 'Claude, fix it']);
  assert.equal(P.get().bossFilter, 'all');

  // Nobody named, and the switch moves before the answer: who runs the chat is what the server says, not where the switch is now.
  for (const [by, now, filter] of [['claude', 'gemini', 'all'], ['gemini', 'claude', 'gemini']]) {
    wire.hear({ t: 'boss', boss: by }); P.setBossFilter('gemini');
    P.select('new'); P.setDraft('new', { text: 'fix it', images: [], files: [] }); await settle();
    click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await until(() => wire.asked('new').length, 'the new chat');
    const asked = wire.asked('new')[0]; wire.sent.splice(wire.sent.indexOf(asked), 1);
    assert.equal(asked.boss, undefined, 'nobody named');
    wire.hear({ t: 'boss', boss: now }); await settle();
    assert.equal(P.get().bossFilter, 'gemini', 'not answered yet');
    wire.hear({ t: 'res', rid: asked.rid, ok: true, boss: by }); await settle();
    assert.equal(P.get().bossFilter, filter, `${by}'s chat, the switch now on ${now}`);
  }
});

test('on screen: Codex on the switch, in New with models and efforts of its own, and in the menu of a chat it runs, never in one it stands in on', async (t) => {
  furnish(doc, g); loc.hash = '#/new';
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?codex'), P = await load('store.ts?codex');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!, OWN = crypto.randomUUID(), STAND = crypto.randomUUID(), look = (doc as any).documentElement.dataset, sent: any[] = [];
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); for (const m of wire.sent.splice(0)) { if (!['sub', 'unsub', 'seen', 'ping'].includes(m.t)) sent.push(m); wire.hear({ t: 'res', rid: m.rid, ok: true, ...(m.t === 'sub' ? { items: [], start: 0, overlay: null } : {}) }); } } };
  const says = (what: string) => root.textContent.includes(what), buttons = () => all(root).filter((e) => e.tagName === 'BUTTON');
  const list = [chat(OWN, 'Rename the parser', { provider: 'codex', boss: 'codex', model: 'gpt-5.5', effort: 'low', codexThreadId: 'th' }), chat(STAND, 'Carry on for Claude', { provider: 'codex', boss: 'claude', retryAt: Date.now() + 3600_000 })];
  const setups = [{ id: 'x1', name: 'Deep Codex', boss: 'codex', model: 'gpt-5.6-sol', effort: 'max', mode: 'manual', prompt: '', notes: '' }, { id: 'c1', name: 'Claude one', boss: 'claude', model: null, effort: null, mode: null, prompt: '', notes: '' }];
  const codexModels = [{ id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'gpt-5.6-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] }];
  wire.open();
  wire.hear({ ...hello(), boss: 'codex', names: { claude: 'Claude', gemini: 'Gemini', codex: 'Dex' }, codexModels, setups, sessions: list, groups: [] }); await settle();
  assert.deepEqual([P.get().boss, P.get().names.codex], ['codex', 'Dex']);

  // The switch and the pills, each in the name the owner gave.
  const radios = () => buttons().filter((e) => e.getAttribute('role') === 'radio');
  assert.deepEqual(radios().map((e) => [e.textContent, e.getAttribute('aria-checked')]), [['Gemini', 'false'], ['Claude', 'false'], ['Dex', 'true']]);
  assert.ok(buttons().some((e) => e.textContent === 'Dex 1') && buttons().some((e) => e.textContent === 'Claude 1'));

  // New: its own model, effort and permissions, none of the others'.
  P.select('new'); await settle();
  const labels = () => all(root).filter((e) => e.tagName === 'LABEL'), field = (l: string) => labels().find((e) => e.textContent.startsWith(l))!.options.map((o) => o.textContent);
  assert.deepEqual(field('Model'), ['Auto', 'Default', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5']);
  assert.ok(!field('Permissions').some((x) => /^Auto/.test(x)) && field('Permissions').includes('Manual approvals'));
  assert.ok(field('Setup').includes('Deep Codex') && !field('Setup').includes('Claude one'));
  assert.ok(says('Default: Dex') && says('"Dex," to route by name'));
  P.setNewDraft({ cmodel: 'gpt-5.5', ceffort: 'max' }); await settle();
  assert.deepEqual(field('Effort'), ['Default', 'low', 'medium', 'high', 'xhigh'], 'only those this model has');
  const send = async (text: string) => { P.select('new'); P.setDraft('new', { text, images: [], files: [] }); await settle(); click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await settle(); return sent.findLast((m) => m.t === 'new'); };
  const first = await send('Fix it');
  assert.deepEqual([first.model, first.effort, first.boss], ['gpt-5.5', undefined, undefined], 'a level it does not have is not sent');
  P.setNewDraft({ mode: 'auto', cmodel: 'auto', ceffort: 'high' });
  const auto = await send('Dex, fix it');
  assert.deepEqual([auto.model, auto.effort, auto.mode, auto.boss], ['auto', undefined, 'manual', 'codex']);
  P.select('new'); P.applySetup('x1'); await settle();
  assert.deepEqual((({ cmodel, ceffort, mode, setupId }) => [cmodel, ceffort, mode, setupId])(P.get().newDraft), ['gpt-5.6-sol', 'max', 'manual', 'x1']);
  assert.equal(JSON.parse(store.get('sb.ui')!).launch.cmodel, 'gpt-5.6-sol', 'kept on this device');

  // A chat it runs: green, no word of a fallback, and a menu that is its own.
  P.select(OWN); await settle();
  assert.equal(look.boss, 'codex');
  assert.ok(!says('Continuing with Codex') && !says('This chat started with') && says('low'));
  click(all(root).find((e) => e.getAttribute('aria-label') === 'Session actions')!); await settle();
  const items = () => all((doc as any).body).concat(all(root)).filter((e) => e.tagName === 'BUTTON').map((e) => e.textContent.trim());
  for (const s of ['Model: gpt-5.5', 'Effort: low', 'Permissions: Skip permissions']) assert.ok(items().some((x) => x.startsWith(s)), `${s}: ${items().join(' | ').slice(0, 900)}`);
  assert.ok(!items().some((x) => /plan mode|Compact now/i.test(x)));

  // One it only stands in on: Claude's, and says so.
  P.select(STAND); await settle();
  assert.equal(look.boss, 'claude');
  assert.ok(says('Continuing with Codex.') && says('Try Claude next message') && says('This chat started with Claude'));
  P.setBossFilter('codex'); await settle();
  assert.ok(says('Rename the parser') && !buttons().some((e) => e.textContent.includes('Carry on for Claude') && e.hasAttribute('data-sid')));
  P.setBossFilter('all');
});
