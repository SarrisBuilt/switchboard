// The files and knowledge guide: what it finds on disk, how the page words it and puts it away, and that none of its paths
// reach a locked phone, over the real server and in the page's own store and components.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { transformSync } from 'rolldown/utils';
import { WebSocket } from 'ws';
import { MiniElement, all, click, furnish } from './mini-dom.ts';
import { resolveGuidePaths } from '../server/guide.ts';
import { GUIDE_DISMISSED_KEY, applyGuideMessage, guideStatusLabel, readGuideDismissed, shouldShowGuideCard, writeGuideDismissed, type GuidePaths } from '../web/src/guide.ts';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-guide-'))); // real: a resolver's policy is named by its real path
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// ---------- what is on disk ----------
/** A clone and a home of their own. `look` reads them as the server and setup do. */
function place(bundled = true) {
  const at = fs.mkdtempSync(path.join(dir, 'place-')), repo = path.join(at, 'switchboard'), claude = path.join(at, 'claude');
  const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  fs.mkdirSync(claude);
  const constitution = path.join(repo, 'brain/fleet/constitution.md'), policy = path.join(repo, 'brain/fleet/model-policy.json'), resolver = path.join(repo, 'brain/fleet/lib/resolve-policy.mjs');
  if (bundled) { write(constitution); write(policy); write(resolver, '// the bundled resolver'); }
  const own = path.join(claude, 'CLAUDE.md'), staged = path.join(claude, 'CLAUDE.switchboard-brain.md'), sheet = path.join(at, 'rules.md'), data = path.join(at, 'data');
  // Typed as the page's own type: the two stay the same.
  const look = (policyResolver = ''): GuidePaths => resolveGuidePaths({ repoRoot: repo, claudeMd: own, geminiRules: sheet, policyResolver, dataDir: data, workerModel: 'opus', workerEffort: 'high' });
  return { at, repo, write, constitution, policy, resolver, own, staged, sheet, data, look };
}

test('standing rules, the Gemini sheet, the data and the doc: there, written beside, or not there', () => {
  const p = place(), docs = path.join(p.repo, 'docs/getting-started.md');
  assert.deepEqual(p.look().claudeMd, { path: p.own, status: 'missing' });
  p.write(p.staged);
  assert.deepEqual(p.look().claudeMd, { path: p.own, status: 'staged', stagedPath: p.staged });
  p.write(p.own);
  assert.deepEqual(p.look().claudeMd, { path: p.own, status: 'active' }, 'their own file is the one in use');
  assert.deepEqual([p.look().geminiRules, p.look().docsPath], [{ path: p.sheet, status: 'missing' }, { path: docs, exists: false }]);
  p.write(p.sheet); p.write(docs);
  assert.deepEqual([p.look().geminiRules, p.look().docsPath, p.look().dataDir], [{ path: p.sheet, status: 'active' }, { path: docs, exists: true }, { path: p.data }]);
});

test('the Codex sheet is told of where the caller says it is, and by nobody else', () => {
  const p = place(), sheet = path.join(p.at, 'codex-rules.md'), look = (codexRules?: string) => resolveGuidePaths({ repoRoot: p.repo, claudeMd: p.own, geminiRules: p.sheet, codexRules, policyResolver: '', dataDir: p.data, workerModel: 'opus', workerEffort: 'high' });
  assert.equal('codexRules' in p.look(), false);
  assert.deepEqual(look(sheet).codexRules, { path: sheet, status: 'missing' });
  p.write(sheet);
  assert.deepEqual(look(sheet).codexRules, { path: sheet, status: 'active' });
  const { codexRules: _, ...rest } = look(sheet);
  assert.deepEqual(rest, p.look(), 'and changes nothing else');
});

test('the constitution is the first one CLAUDE.md imports, and else the bundled one', () => {
  const p = place(), mine = path.join(p.at, 'private/constitution.md'), bundled = { path: p.constitution, status: 'bundled' };
  assert.deepEqual(p.look().constitution, bundled, 'no CLAUDE.md');
  p.write(p.own, `Read @${mine} first.\n @${mine}\n@~/constitution.md\n@${p.at}/other.md\n@${p.at}/my-constitution.md\n`);
  assert.deepEqual(p.look().constitution, bundled, 'none of these is an import of one');
  p.write(p.own, `Mine.\r\n@${p.at}/other.md\r\n@${mine}\r\n@${p.constitution}\r\n`);
  assert.deepEqual(p.look().constitution, { path: mine, status: 'missing' }, 'one that is not there is not passed over');
  p.write(mine);
  assert.deepEqual(p.look().constitution, { path: mine, status: 'active' });
  p.write(p.own, `@${p.constitution}\n`);
  assert.deepEqual(p.look().constitution, { path: p.constitution, status: 'active' }, 'the bundled one, once imported');
  fs.rmSync(p.own); fs.mkdirSync(p.own); // there, and not to be read
  assert.deepEqual(p.look().constitution, bundled);
  const bare = place(false);
  assert.deepEqual(bare.look().constitution, { path: bare.constitution, status: 'missing' });
});

test('the model policy is named only for the bundled resolver or a copy of it, links followed', () => {
  const p = place(), bare = place(false), fallback = 'opus (high)', text = fs.readFileSync(p.resolver, 'utf8');
  const custom = (resolver: string) => ({ path: null, status: 'custom_resolver', resolver }), missing = (resolver: string) => ({ path: null, status: 'missing', resolver });
  assert.deepEqual(p.look().modelPolicy, { path: p.policy, status: 'bundled', fallback });
  assert.deepEqual(bare.look().modelPolicy, { path: null, status: 'missing', fallback });
  assert.deepEqual(p.look(p.resolver).modelPolicy, { path: p.policy, status: 'active', resolver: p.resolver }, 'the bundled one');

  const copy = p.write(path.join(p.at, 'private/lib/resolve-policy.mjs'), text), policy = path.join(p.at, 'private/model-policy.json');
  assert.deepEqual(p.look(copy).modelPolicy, custom(copy), 'no policy beside it');
  p.write(policy);
  assert.deepEqual(p.look(copy).modelPolicy, { path: policy, status: 'active', resolver: copy }, 'a private copy has its own');
  assert.deepEqual(bare.look(copy).modelPolicy, custom(copy), 'no bundled one to know it by');
  const elsewhere = p.write(path.join(p.at, 'private/bin/resolve-policy.mjs'), text);
  assert.deepEqual(p.look(elsewhere).modelPolicy, custom(elsewhere), 'a copy not laid out as the bundled one');

  // A link: the policy beside what it points at, not the decoy beside the link.
  const link = path.join(p.at, 'linked/lib/resolve-policy.mjs');
  p.write(path.join(p.at, 'linked/model-policy.json'), 'decoy'); fs.mkdirSync(path.dirname(link)); fs.symlinkSync(copy, link);
  assert.deepEqual(p.look(link).modelPolicy, { path: policy, status: 'active', resolver: link });

  const own = p.write(path.join(p.at, 'own/lib/resolve-policy.mjs'), '// mine: reads its policy from somewhere else'); p.write(path.join(p.at, 'own/model-policy.json'));
  assert.deepEqual(p.look(own).modelPolicy, custom(own), 'the same name and layout prove nothing');

  const gone = path.join(p.at, 'gone/lib/resolve-policy.mjs'), broken = path.join(p.at, 'own/lib/broken.mjs'); fs.symlinkSync(gone, broken);
  for (const resolver of [gone, broken]) assert.deepEqual(p.look(resolver).modelPolicy, missing(resolver));
});

test('it loads neither the settings nor the database, so setup can use it', () => {
  const source = fs.readFileSync(new URL('../server/guide.ts', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/^import .* from '(.+)';$/gm)].map((m) => m[1]), ['node:crypto', 'node:fs', 'node:path']);
});

// ---------- the page's words ----------
const GUIDE = place().look();

test('putting the card away is kept, and a storage that refuses is no fault', () => {
  const kept = new Map<string, string>();
  const box = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } };
  assert.equal(readGuideDismissed(box), false);
  assert.equal(writeGuideDismissed(true, box), true);
  assert.deepEqual([readGuideDismissed(box), [...kept.keys()]], [true, [GUIDE_DISMISSED_KEY]]);
  assert.equal(writeGuideDismissed(false, box), true);
  assert.deepEqual([readGuideDismissed(box), kept.size], [false, 0]);
  const no = () => { throw new Error('storage is blocked'); }, blocked = { getItem: no, setItem: no, removeItem: no };
  assert.deepEqual([readGuideDismissed(blocked), writeGuideDismissed(true, blocked), writeGuideDismissed(false, blocked)], [false, false, false]);
  assert.deepEqual([readGuideDismissed(null), writeGuideDismissed(true, null)], [false, false]);
});

test('the card shows only unlocked, once told, and not put away', () => {
  for (const phoneLocked of [true, false]) for (const guide of [GUIDE, null]) for (const dismissed of [true, false]) {
    assert.equal(shouldShowGuideCard({ phoneLocked, guide, dismissed }), !phoneLocked && guide !== null && !dismissed);
  }
  assert.deepEqual(['active', 'staged', 'bundled', 'custom_resolver', 'missing'].map(guideStatusLabel), ['Active', 'Written, not active', 'Bundled default', 'Custom resolver', 'Not created yet']);
});

test('a guide that arrives after the lock changes nothing', () => {
  const locked = { phoneLocked: true, guide: null, defaultCwd: '' }, open = { phoneLocked: false, guide: null, defaultCwd: '/before' };
  assert.equal(applyGuideMessage(locked, { guide: GUIDE, defaultCwd: '/work' }), null);
  assert.deepEqual(applyGuideMessage(open, { guide: GUIDE, defaultCwd: '/work' }), { guide: GUIDE, defaultCwd: '/work' });
  assert.deepEqual(applyGuideMessage(open, { guide: GUIDE }), { guide: GUIDE, defaultCwd: '/before' });
  assert.deepEqual(applyGuideMessage({ ...open, guide: GUIDE }, { defaultCwd: 7 }), { guide: null, defaultCwd: '/before' });
});

// ---------- over the real server ----------
const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const PUB = 'chat.example.com', hub = path.join(dir, 'hub'), transcripts = path.join(hub, 'claude-home'), sheet = path.join(hub, 'rules.md'), resolver = path.join(hub, 'pick.mjs');
// The standing rules are HOME's. SB_CLAUDE_DIR moves only the transcripts: a CLAUDE.md there is nobody's rules.
const rules = path.join(hub, '.claude/CLAUDE.md'), constitution = path.join(hub, 'real/constitution.md'), decoy = path.join(hub, 'decoy/constitution.md');
for (const [file, text] of [[rules, `Mine.\n@${constitution}\n`], [constitution, 'real'], [path.join(transcripts, 'CLAUDE.md'), `Not mine.\n@${decoy}\n`], [decoy, 'decoy']]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: hub, SB_RUN: path.join(hub, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_CLAUDE_DIR: transcripts, SB_CWD: hub, SB_POLICY_RESOLVER: resolver,
  SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_GEMINI_RULES: sheet, SB_GEMINI_BIN: path.join(hub, 'no-agy'), HOME: hub, SB_SWEAR_FILE: path.join(hub, 'swear') });
const { startServer } = await import('../server/http.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { config } = await import('../server/config.ts');
const auth = await import('../server/auth.ts');
const { renderGeminiRules } = await import('../server/gemini-rules.ts');

const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {} }) as any;
let refuse = false;
const refreshRules = () => { if (refuse) throw new Error('no'); fs.writeFileSync(sheet, 'rules'); return { bytes: 5, sum: 'x' }; };
const server = startServer(new Catalog(registry, engine), engine, new Ownership(registry, engine), undefined, undefined, { refreshRules });
if (!server.listening) await once(server, 'listening');
const sockets: WebSocket[] = [];
after(async () => { for (const ws of sockets) ws.terminate(); await server.shutdown(200); });

const signIn = () => {
  const code = createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
  return `${config.cookieName}=${auth.storePairing(code, { id: randomUUID(), publicKey: new Uint8Array([1]), counter: 0 }, 'Phone', { ip: 't', ua: 't' })}`;
};
/** A page's socket; every message it hears, as the text that came. `cookie`: a phone, signed in over the public hostname. */
async function page(query = '', cookie?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, cookie ? { origin: `https://${PUB}`, headers: { host: PUB, cookie } } : { origin: `http://127.0.0.1:${port}` });
  sockets.push(ws);
  const heard: string[] = [], waits = new Map<number, (m: any) => void>(); let rid = 0;
  const hello = new Promise<any>((done) => ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.t === 'res') { waits.get(m.rid)?.(m); return; }
    heard.push(String(d)); if (m.t === 'hello') done(m);
  }));
  await once(ws, 'open');
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  return { hello: await hello, heard, ask, guides: () => heard.map((s) => JSON.parse(s)).filter((m) => m.t === 'guide') };
}

test('the guide names the standing rules the Gemini sheet is made from, not a CLAUDE.md under SB_CLAUDE_DIR', async () => {
  assert.equal(config.claudeDir, transcripts);
  const { guide } = (await page()).hello, { sources, text } = renderGeminiRules();
  assert.deepEqual([guide.claudeMd, guide.constitution], [{ path: rules, status: 'active' }, { path: constitution, status: 'active' }]);
  assert.deepEqual(sources.slice(-2), [guide.claudeMd.path, guide.constitution.path]);
  assert.ok(!text.includes('Not mine.') && !JSON.stringify(guide).includes(transcripts) && !JSON.stringify(guide).includes(decoy));
});

test('a locked phone hears no path of this computer; the unlock brings the guide, and a refresh reaches only unlocked pages', async () => {
  const cookie = signIn(), desk = await page(), phone = await page('?locked=1', cookie), beside = await page('', cookie);
  assert.deepEqual([desk.hello.defaultCwd, desk.hello.guide.claudeMd, desk.hello.guide.geminiRules, desk.hello.guide.modelPolicy],
    [hub, { path: rules, status: 'active' }, { path: sheet, status: 'missing' }, { path: null, status: 'missing', resolver }]);
  const secrets = [dir, rules, transcripts, sheet, resolver, 'claude-home', 'rules.md', 'pick.mjs', path.resolve(import.meta.dirname, '..'), os.userInfo().homedir];
  const clean = (p: typeof phone) => { for (const s of secrets) for (const said of p.heard) assert.ok(!said.includes(s), `${s} in ${JSON.parse(said).t}`); };
  for (const p of [phone, beside]) { assert.deepEqual([p.hello.locked, p.hello.guide, p.hello.defaultCwd], [true, null, '']); clean(p); }

  // The desk refreshes the sheet: its own guide says so at once, and the locked phone hears nothing of it.
  assert.equal((await desk.ask({ t: 'healthRefreshRules' })).ok, true);
  await phone.ask({ t: 'ping' }); await beside.ask({ t: 'ping' }); // answered behind whatever was sent
  assert.deepEqual(desk.guides().map((m) => [m.guide.geminiRules, m.defaultCwd]), [[{ path: sheet, status: 'active' }, hub]]);
  for (const p of [phone, beside]) { assert.deepEqual(p.guides(), []); clean(p); }
  refuse = true;
  assert.equal((await desk.ask({ t: 'healthRefreshRules' })).ok, false);
  assert.equal(desk.guides().length, 1, 'one that failed says nothing new');
  refuse = false;

  await phone.ask({ t: 'lock', on: false }); await beside.ask({ t: 'ping' });
  const now = { t: 'guide', guide: desk.guides()[0].guide, defaultCwd: hub };
  assert.deepEqual([phone.guides(), beside.guides()], [[now], [now]]);

  await phone.ask({ t: 'lock', on: true });
  await desk.ask({ t: 'healthRefreshRules' }); await phone.ask({ t: 'ping' });
  assert.equal(phone.guides().length, 1, 'locked again');
  const back = (await page('', cookie)).hello;
  assert.deepEqual([back.locked, back.guide, back.defaultCwd], [true, null, '']);
});

// ---------- the page itself ----------
// As in page.test.ts: what Vite does for the page.
registerHooks({
  resolve: (spec, ctx, next) => {
    if (!/\/web\/src\//.test(ctx.parentURL ?? '')) return next(spec, ctx);
    if (spec === 'dompurify') return next('data:text/javascript,export default { addHook() {}, sanitize: (s) => s }', ctx);
    return /^\.\/[\w-]+$/.test(spec) ? next(`${spec}.ts${fs.existsSync(new URL(`${spec}.tsx`, ctx.parentURL)) ? 'x' : ''}`, ctx) : next(spec, ctx);
  },
  load: (url, ctx, next) => {
    const { pathname } = new URL(url);
    if (!/\/web\/src\/.*\.tsx$/.test(pathname)) return next(url, ctx);
    return { format: 'module', shortCircuit: true, source: transformSync(pathname, fs.readFileSync(pathname, 'utf8'), { jsx: { runtime: 'automatic', development: false } }).code };
  },
});

test('in the page: the card is put away and brought back, a lock takes it and an open panel, and a late guide is not taken', async (t) => {
  const g = globalThis as any, doc: any = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', hasFocus: () => true };
  class Line { static OPEN = 1; static CONNECTING = 0; static last: Line; readyState = 1; onmessage?: (e: any) => void; constructor() { Line.last = this; } send() {} close() {} hear(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); } }
  const kept = new Map<string, string>(), before = { interval: setInterval, timeout: setTimeout };
  g.setInterval = (...a: Parameters<typeof setInterval>) => before.interval(...a).unref();
  g.setTimeout = (...a: Parameters<typeof setTimeout>) => { const x = before.timeout(...a); return Number(a[1] ?? 0) > 1000 ? x.unref() : x; };
  Object.assign(g, { window: g, document: doc, location: { protocol: 'https:', host: 'chat.test', pathname: '/', hash: '#/' }, history: { replaceState() {}, pushState() {} }, WebSocket: Line, addEventListener() {}, removeEventListener() {},
    Audio: class { play() { return Promise.resolve(); } pause() {} load() {} removeAttribute() {} },
    fetch: async (url: string) => (asked.push(String(url)), { ok: false, status: 404, json: async () => ({}) }) });
  Object.defineProperty(g, 'localStorage', { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } } });
  const asked: string[] = [];
  furnish(doc, g);
  const load = (file: string): Promise<any> => import(new URL(`../web/src/${file}`, import.meta.url).href);
  const S = await load('store.ts'), { GuideCard, GuideModal } = await load('Guide.tsx'), { Sidebar } = await load('Sidebar.tsx');
  const { createElement: h, Fragment } = await import('react'), { createRoot } = await import('react-dom/client');
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => before.timeout(r, 5)); };
  const card = new MiniElement(doc, 'div'), panel = new MiniElement(doc, 'div'), side = new MiniElement(doc, 'div'), roots = [card, panel, side].map((el) => createRoot(el as any));
  t.after(async () => { for (const r of roots) r.unmount(); await settle(); for (const k of ['document', 'window']) delete g[k]; g.setInterval = before.interval; g.setTimeout = before.timeout; });
  const button = (root: MiniElement, words: string) => all(root).find((e) => e.tagName === 'BUTTON' && e.textContent.trim() === words);
  const press = async (root: MiniElement, words: string) => { click(button(root, words)!); await settle(); };
  const dialogs = (root: MiniElement) => all(root).filter((e) => e.tagName === 'DIALOG').map((e) => e.getAttribute('aria-label'));
  const hello = (more: object) => { S.connect(); Line.last.hear({ t: 'hello', sessions: [], groups: [], rate: null, router: false, boss: 'claude', ...more }); };
  const told = { t: 'guide', guide: GUIDE, defaultCwd: '/work' }, state = () => [S.get().phoneLocked, S.get().guide, S.get().defaultCwd];
  let shut = 0;

  assert.deepEqual(state(), [false, null, ''], 'before it is told');
  hello({ locked: true, guide: GUIDE, defaultCwd: '/work' });
  roots[0].render(h(GuideCard)); roots[2].render(h(Sidebar, { searchRef: { current: null } })); await settle();
  assert.deepEqual(state(), [true, null, ''], 'a hello that says too much');
  assert.deepEqual([card.textContent, button(side, 'Guide')], ['', undefined]);

  Line.last.hear({ t: 'lock', on: false, voiceUntil: null }); Line.last.hear(told); await settle();
  assert.deepEqual(state(), [false, GUIDE, '/work']);
  for (const s of ['Files & knowledge', GUIDE.claudeMd.path, GUIDE.geminiRules.path, GUIDE.constitution.path, GUIDE.modelPolicy.path!, GUIDE.dataDir.path, 'does not import it yet']) assert.ok(card.textContent.includes(s), s);
  await press(card, 'Hide');
  assert.deepEqual([card.textContent, kept.get(GUIDE_DISMISSED_KEY)], ['Show files & knowledge guide', '1']);
  await press(card, 'Show files & knowledge guide');
  assert.deepEqual([!!button(card, 'Hide'), kept.has(GUIDE_DISMISSED_KEY)], [true, false]);

  // What each status adds.
  const mv = `mv -n "/h/new.md" "/h/CLAUDE.md"`;
  Line.last.hear({ t: 'guide', guide: { ...GUIDE, claudeMd: { path: '/h/CLAUDE.md', status: 'staged', stagedPath: '/h/new.md' }, modelPolicy: { path: null, status: 'custom_resolver', resolver: '/h/pick.mjs' } } }); await settle();
  for (const s of ['Written, not active', mv, 'Custom resolver', '/h/pick.mjs', 'It manages the policy file itself']) assert.ok(card.textContent.includes(s), s);
  assert.equal(S.get().defaultCwd, '/work', 'a guide with no folder leaves it');

  // Codex's sheet, once the server tells of it: named, and opened on its own rules.
  assert.equal(button(card, 'Inspect / Refresh Codex rules'), undefined);
  Line.last.hear({ t: 'guide', guide: { ...GUIDE, codexRules: { path: '/h/codex-rules.md', status: 'active' } } }); await settle();
  assert.ok(card.textContent.includes('Codex rule sheet') && card.textContent.includes('/h/codex-rules.md'));
  await press(card, 'Inspect / Refresh Codex rules');
  assert.deepEqual(dialogs(card), ['Codex rules']);
  await press(card, 'Gemini'); assert.deepEqual(dialogs(card), ['Gemini rules'], 'and the other one from there');
  assert.deepEqual(asked.filter((u) => u.startsWith('/api/rules')), ['/api/rules/preview?boss=codex', '/api/rules/preview']);
  Line.last.hear({ t: 'lock', on: true, voiceUntil: null }); Line.last.hear({ t: 'lock', on: false, voiceUntil: null }); Line.last.hear(told); await settle();

  // The rules open beside the panel, never in it, and a lock takes everything.
  await press(side, 'Guide'); assert.deepEqual(dialogs(side), ['Files & knowledge']);
  roots[1].render(h(Fragment, null, h(GuideModal, { onClose: () => { shut++; } }))); await settle();
  await press(panel, 'Inspect / Refresh Gemini rules'); await press(card, 'Inspect / Refresh Gemini rules');
  assert.deepEqual([dialogs(panel), dialogs(card)], [['Files & knowledge', 'Gemini rules'], ['Gemini rules']]);
  assert.ok(all(panel).filter((e) => e.tagName === 'DIALOG').every((d) => !all(d).some((e) => e.tagName === 'DIALOG')));
  Line.last.hear({ t: 'lock', on: true, voiceUntil: null }); await settle();
  assert.deepEqual([state(), dialogs(side), dialogs(panel), card.textContent, button(side, 'Guide')], [[true, null, ''], [], [], '', undefined]);
  assert.ok(shut > 0);
  Line.last.hear(told); await settle();
  assert.deepEqual([state(), card.textContent], [[true, null, ''], ''], 'one that was on its way');

  Line.last.hear({ t: 'lock', on: false, voiceUntil: null }); Line.last.hear(told); await settle();
  assert.deepEqual([state(), dialogs(side), dialogs(card)], [[false, GUIDE, '/work'], [], []], 'and no panel comes back by itself');
});
