// New on a locked phone, drawn by the page's own components: what they typed unlocked and did not send is neither shown there
// nor sent from there, and comes back with the unlock.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { transformSync } from 'rolldown/utils';
import { MiniElement, all, click, furnish } from './mini-dom.ts';

// As in page.test.ts: what Vite does for the page.
registerHooks({
  resolve: (spec, ctx, next) => {
    if (!/\/web\/src\//.test(ctx.parentURL ?? '')) return next(spec, ctx);
    if (spec === 'dompurify') return next('data:text/javascript,export default { addHook() {}, sanitize: (s) => s }', ctx);
    return /^\.\/[\w-]+$/.test(spec) ? next(`${spec}.ts${fs.existsSync(new URL(`${spec}.tsx`, ctx.parentURL)) ? 'x' : ''}`, ctx) : next(spec, ctx);
  },
  load: (url, ctx, next) => {
    const { pathname } = new URL(url);
    if (/\/web\/src\/.*\.png$/.test(pathname)) return { format: 'module', shortCircuit: true, source: 'export default "picture.png"' };
    if (!/\/web\/src\/.*\.tsx$/.test(pathname)) return next(url, ctx);
    return { format: 'module', shortCircuit: true, source: transformSync(pathname, fs.readFileSync(pathname, 'utf8'), { jsx: { runtime: 'automatic', development: false } }).code };
  },
});

const g = globalThis as any, doc: any = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', hasFocus: () => true }, loc = { protocol: 'https:', host: 'chat.test', origin: 'https://chat.test', pathname: '/', hash: '#/new' };
const move = (_: unknown, __: string, to: string) => { loc.hash = to.slice(to.indexOf('#')); };
const realInterval = setInterval, realTimeout = setTimeout;
g.setInterval = (...a: Parameters<typeof setInterval>) => realInterval(...a).unref();
g.setTimeout = (f: () => void, ms?: number) => { const t = realTimeout(f, ms); return (ms ?? 0) > 1000 ? t.unref() : t; };
let ok = true;
class Line { static OPEN = 1; static CONNECTING = 0; static last: Line; readyState = 1; sent: any[] = []; onmessage?: (e: any) => void; constructor() { Line.last = this; } close() {}
  send(s: string) { const m = JSON.parse(s); this.sent.push(m); queueMicrotask(() => this.hear({ t: 'res', rid: m.rid, ok: ok || m.t === 'sub', ...(m.t === 'sub' ? { items: [], start: 0, overlay: null } : ok ? {} : { error: 'no' }) })); }
  hear(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); } }
const saved = new Map([['sb.drafts', JSON.stringify({ new: 'Tell Dana the offer is off' })]]); // typed unlocked, before the page was opened again
Object.assign(g, {
  window: g, document: doc, location: loc, history: { replaceState: move, pushState: move }, WebSocket: Line, addEventListener() {}, removeEventListener() {},
  localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem() {} },
  Audio: class { play() { return Promise.resolve(); } pause() {} load() {} removeAttribute() {} },
  fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
});
furnish(doc, g);
const load = (file: string): Promise<any> => import(new URL(`../web/src/${file}`, import.meta.url).href);
const S = await load('store.ts'), { SessionView } = await load('SessionView.tsx');
const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => realTimeout(r, 5)); };
const root = new MiniElement(doc, 'div'), view = createRoot(root as any);
after(async () => { view.unmount(); await settle(); for (const k of ['document', 'window']) delete g[k]; });

const props = (el: MiniElement) => (el as any)[Object.keys(el).find((k) => k.startsWith('__reactProps$'))!];
const textarea = () => props(all(root).find((e) => e.tagName === 'TEXTAREA')!);
const type = async (value: string) => { textarea().onChange({ target: { value } }); await settle(); };
const send = async () => { click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await settle(); };
const lock = async (on: boolean) => { Line.last.hear({ t: 'lock', on, voiceUntil: null }); await settle(); };
const started = () => Line.last.sent.filter((m) => m.t === 'new').map((m) => m.text);

test('a locked phone has a New draft of its own', async () => {
  const PRIVATE = 'Tell Dana the offer is off';
  S.connect(); Line.last.hear({ t: 'hello', sessions: [], groups: [], rate: null, router: false, boss: 'claude', locked: true });
  S.routeFromHash(); view.render(createElement(SessionView, { renameSignal: 0 })); await settle();
  assert.deepEqual([S.get().phoneLocked, S.get().current, textarea().value], [true, 'new', '']);
  await send(); assert.deepEqual(started(), [], 'nothing there to send');

  await lock(false); assert.equal(textarea().value, PRIVATE);
  await lock(true); assert.equal(textarea().value, '');
  await type('Lights off'); assert.equal(textarea().value, 'Lights off');
  assert.deepEqual(JSON.parse(saved.get('sb.drafts')!), { new: PRIVATE, 'new-locked': 'Lights off' });

  // One that did not go comes back to the box it was in; one that did leaves the other box alone.
  ok = false; await send(); S.select('new'); await settle();
  assert.deepEqual([started(), textarea().value], [['Lights off'], 'Lights off']);
  ok = true; await send(); S.select('new'); await settle();
  assert.deepEqual([started(), textarea().value], [['Lights off', 'Lights off'], '']);
  await lock(false); assert.equal(textarea().value, PRIVATE);
});
