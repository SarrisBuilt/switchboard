// HTTP + WebSocket front door. Every session runs with --dangerously-skip-permissions, so
// this is a remote shell: loopback bind only, a Host allowlist (DNS rebinding), an exact
// Origin match on every write and on the socket upgrade (CSRF), no CORS.
// Two ways in:
//   local   direct loopback request for localhost:PORT, no proxy headers: the box itself.
//   tailnet tailscale serve, for exactly the configured host and with the owner's Tailscale login (off unless configured).
// Any other proxied request is refused.
import { hasPersona, swearOn, setSwear } from './persona.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer, WebSocket } from 'ws';
import { config, projectDirFor } from './config.ts';
import { readBuild } from './build.ts';
import { atomicJson, codexModel, codexModelEfforts, isBoss, isCodexFallback, readProviderState, sessionBoss, statePath, journalPath, CODEX_DEFAULT_MODEL, CODEX_EFFORTS, CODEX_MODELS, GEMINI_MODELS, GEMINI_EFFORTS, type Boss } from './provider-state.ts';
import type { Prefs } from './db.ts';
import { prefs, groups, mutate, undo, meta, origins, tx } from './db.ts';
import { UserError, UnconfirmedError, ConfirmError, validId, branchNote, working, type Engine, type ExitInfo, type Extra, type Image, type Interaction, type Runtime, type StartOpts } from './engine.ts';
import { called, setNames } from '../web/src/called.ts';
import { answer, openQuestion } from './answer.ts';
import { MODES, EFFORTS, MODELS, DEFAULT_MODE, bossFor, canPickBoss, pick, storedMode, type Launch } from './launch.ts';
import type { Catalog, SessionView } from './catalog.ts';
import { IMAGE_TYPES, type Item, type MessageOrigin } from './transcript.ts';
import type { Ownership } from './ownership.ts';
import { search, pending as searchPending } from './search.ts';
import * as context from './context.ts';
import * as usage from './usage.ts';
import * as fleet from './fleet.ts';
import * as router from './router.ts';
import * as files from './files.ts';
import * as crew from './crew.ts';
import { Effects, Later } from './effects.ts';
import { defaultRulesSources, previewCodexRules, previewGeminiRules, type RulesPreview } from './gemini-rules.ts';
import { isRunnable } from './platform.ts';
import { resolveGuidePaths } from './guide.ts';
import { WORKER_POLICY, WORKER_TOOLS } from './worker-policy.ts';
import { HealthBoard, CrashTracker, buildHealthSnapshot, healthSignature, nextHealthExpiry, type HealthEntry, type HealthSnapshot } from './health.ts';
import * as watch from './watch.ts';

setNames({ claude: config.claudeName, gemini: config.geminiName, codex: config.codexName }); // the names a message may open with

/** Where the owner's files live, as they stand now. */
const currentGuide = () => resolveGuidePaths({
  repoRoot: path.resolve(import.meta.dirname, '..'), claudeMd: defaultRulesSources().claudeMd, geminiRules: config.geminiRules, codexRules: config.codexRules, policyResolver: config.policyResolver,
  dataDir: config.dataDir, workerModel: config.workerModel, workerEffort: config.workerEffort,
});
/** The Codex models a chat may be set to, each with the reasoning efforts it takes: the known ones, and the one the settings name. */
const codexModels = () => [...new Set([...CODEX_MODELS, ...(config.codexModel ? [config.codexModel] : [])])].map((id) => ({ id, efforts: codexModelEfforts(id) }));
const guideMessage = () => ({ t: 'guide', guide: currentGuide(), defaultCwd: config.defaultCwd });

type Via = 'local' | 'tailnet';
type Gate = { ok: true; origin: string; via: Via } | { ok: false; code: number; why: string };

// What a proxy adds to a request it passes on, and the part of it that is tailscale serve's own.
const PROXY_HEADER = /^(?:forwarded|via|x-real-ip|x-client-ip|true-client-ip|cdn-loop|cf-.+|x-forwarded-.+|x-original-.+|tailscale-.+)$/;
const TAILSCALE_HEADER = /^(?:x-forwarded-(?:for|host|proto)|tailscale-.+)$/;

function gate(req: http.IncomingMessage): Gate {
  const h = req.headers, host = String(h.host ?? '').toLowerCase();
  const proxied = Object.keys(h).filter((k) => PROXY_HEADER.test(k));
  const tailHost = config.tailnetHost ? (config.tailnetPort === 443 ? config.tailnetHost : `${config.tailnetHost}:${config.tailnetPort}`) : '';
  // Both, never one alone: a login header with any other host is no way in, nor is the host without the owner's login.
  if (tailHost && host === tailHost) {
    if (!config.owner) return { ok: false, code: 403, why: 'tailnet access is not enabled' };
    if (h['tailscale-user-login'] !== config.owner) return { ok: false, code: 403, why: 'not the owner' };
    if (!proxied.every((k) => TAILSCALE_HEADER.test(k))) return { ok: false, code: 403, why: 'came through another proxy' };
    return { ok: true, origin: `https://${tailHost}`, via: 'tailnet' };
  }
  // Only direct loopback requests are the box itself; anything proxied for another host is refused.
  if (proxied.length) return { ok: false, code: 403, why: 'proxied request for an unknown host' };
  const local = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];
  if (!local.includes(host)) return { ok: false, code: 421, why: 'unknown host' };
  return { ok: true, origin: `http://${host}`, via: 'local' };
}

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

// The one place response headers are decided: every reply, whatever its route or status, carries them. A refusal is never kept.
const headersFor = (g: Gate): Record<string, string> => (g.ok ? SECURITY_HEADERS : { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });

/** A refusal written straight onto an upgrade socket, with the headers every other reply gets. */
function refuse(socket: Duplex, g: Gate, status: string) {
  const lines = Object.entries(headersFor(g)).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${lines}\r\n`);
}

function send(res: http.ServerResponse, code: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}

function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new UserError('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req: http.IncomingMessage, limit = 1 << 20): Promise<any> {
  const raw = await readRaw(req, limit);
  try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new UserError('Bad JSON'); }
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.resolve(config.webDist, `.${rel}`);
  if (!file.startsWith(config.webDist + path.sep) || !fs.existsSync(file)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  const immutable = rel.startsWith('/assets/');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': immutable ? 'private, max-age=31536000, immutable' : 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const filesDir = path.join(config.dataDir, 'files');

// healthSig: the health reading it was sent last, so it hears only of changes to what it shows.
type Client = watch.Watcher & { ws: WebSocket; healthSig?: string; alive: boolean; via: Via };
const PAGE = 300;
const HEALTH_MS = 150; // changes this close together go out as one health reading
const MAX_TIMER = 2 ** 31 - 1;
/** What a worker is held to, as a page shows it (worker-policy.ts). No tool servers: --strict-mcp-config with none named. */
const SANDBOX = { version: WORKER_POLICY, tools: [...WORKER_TOOLS], mcpServers: 0 };

/** An answer to a question that is not the chat's open one any more (`expectedRef`). Nothing was sent. */
class AnsweredError extends UserError {
  alreadyAnswered = true;
  constructor() { super('That question was already answered.'); }
}
type SheetHooks = { syncRules?: () => void; refreshRules?: () => { bytes: number; sum: string } | Promise<{ bytes: number; sum: string }>; previewRules?: () => RulesPreview };
/** The Gemini rule sheet's hooks (gemini-rules.ts rulesMonitor): look at it again, rewrite it, and show it beside its sources. codexRules: the same for Codex's sheet. retryHealth: the board's line for workers tried again (crew.ts WorkerRetrier); without one the server claims its own. */
export type RulesHooks = SheetHooks & { codexRules?: SheetHooks; retryHealth?: HealthEntry };

/** `shutdown`: ends the server in order. Nothing new is taken on, what is under way gets up to `timeoutMs`, and what does not finish stays on record for the next start. */
export function startServer(catalog: Catalog, engine: Engine, own: Ownership, passedEffects?: Effects, health: HealthBoard = new HealthBoard(), rules: RulesHooks = {}): http.Server & { shutdown(timeoutMs?: number): Promise<void> } {
  const effects = passedEffects ?? new Effects(undefined, health);
  const clients = new Set<Client>();
  let closing = false;
  /** The master switch: who runs every chat made from now on. Until it is first flipped, whoever SB_DEFAULT_BOSS names, else Claude. */
  const boss = (): Boss => { const b = meta.get('boss'); return isBoss(b) ? b : config.defaultBoss; };
  router.followBoss(boss);
  const broadcast = (msg: object, only?: (c: Client) => boolean) => {
    const s = JSON.stringify(msg);
    for (const c of clients) {
      if (c.ws.readyState !== WebSocket.OPEN || (only && !only(c))) continue;
      c.ws.send(s);
    }
  };
  const groupList = () => groups.all().map((g) => ({ id: g.id, name: g.name, sort: g.sort, n: g.n }));

  /** A turn runs, a message waits for one, or (no connection right now) neither can be seen. */
  const atWork = (rt: Runtime) => rt.turn || rt.inFlight > 0 || rt.userCids.size > 0 || rt.conn === null;

  catalog.on('session', (id: string, s: unknown) => broadcast({ t: 'session', id, s }));
  catalog.on('groups', () => broadcast({ t: 'groups', groups: groupList() })); // one the filer made
  catalog.on('conv', (id: string, ch: any) => {
    // A branch carries its cut on every items push: a fork's inherited prefix streams in line by
    // line, so the boundary may only be reached after the first (reset-triggering) read.
    const msg = ch.reset ? { t: 'reset', id }
      : { t: 'items', id, append: ch.append ?? [], upsert: ch.upsert ?? [], ...(prefs.get(id)?.branch_of ? { cut: catalog.cutFor(id) } : {}) };
    broadcast(msg, (c) => watch.watches(c, id));
  });
  engine.on('overlay', (id: string, o: unknown) => broadcast({ t: 'overlay', id, o }, (c) => watch.watches(c, id)));
  engine.on('accepted', (id: string, uuid: string) => broadcast({ t: 'accepted', id, uuid }, (c) => watch.watches(c, id)));
  engine.on('interactions', (id: string, list: unknown) => broadcast({ t: 'interactions', id, list }, (c) => watch.watches(c, id)));
  engine.on('bg', (id: string, tasks: unknown) => broadcast({ t: 'bg', id, tasks }, (c) => watch.watches(c, id)));
  engine.on('rate', (rate: unknown) => broadcast({ t: 'rate', rate }));
  engine.on('notice', (id: string, level: string, text: string) => broadcast({ t: 'notice', id, level, text }));
  engine.on('turn', (id: string, t: crew.WorkerTurn) => {
    // Pages hear of turns that answered a message, never of one Claude began by itself. What broke it is for crewTurn alone.
    if (!t.autonomous || t.uuids?.length) broadcast({ t: 'turn', id, uuids: t.uuids, text: t.text?.slice(0, 8000), error: t.error, stopped: t.stopped });
    crewTurn(id, t);
  });
  engine.on('turnStart', (id: string) => crewSafe(id, () => settler.onTurnStart(id)));
  engine.on('bg', (id: string, tasks: unknown) => crewSafe(id, () => settler.onBgChanged(id, tasks)));
  engine.on('interactions', (id: string, list: Interaction[]) => crewSafe(id, () => crewInteractions(id, list)));
  engine.on('fable_limit', (at: number, error: string) => router.noteLimit(at, error));

  // ---- The health board, pushed to every page ----
  const crashes = new CrashTracker();
  const ownRetryHealth = rules.retryHealth || health.claimed('worker_retries') ? undefined : health.claim('worker_retries', { state: 'ready', detail: 'Idle', at: Date.now() });
  // Every chat as last told ('session'), with the ones the engine moved since read again: a full list reads a file per chat,
  // too much to do for each reading while chats are at work.
  let views: Map<string, SessionView> | null = null;
  const moved = new Set<string>();
  const remember = (list: SessionView[]) => { views = new Map(list.map((s) => [s.id, s])); moved.clear(); return list; };
  const sessionsNow = (): SessionView[] => {
    if (!views) return remember(catalog.list());
    for (const id of moved) {
      let v: SessionView | null;
      try { v = catalog.view(id); } catch { break; } // the database does not answer: these stand as last known, and are read next time
      if (v) views.set(id, v); else views.delete(id);
      moved.delete(id);
    }
    return [...views.values()];
  };
  let healthTimer: NodeJS.Timeout | null = null;
  let expiryTimer: NodeJS.Timeout | null = null;
  let outboxDown: number | null = null; // since when the outbox cannot be read
  const takeHealth = (now = Date.now()): { snap: HealthSnapshot; sig: string } => {
    const owed = effects.readList(); // before the board is read: a failure is said there
    const entries = health.snapshot();
    outboxDown = owed.ok ? null : outboxDown ?? now;
    // An outbox with no line of its own on the board still never passes for an empty, healthy one.
    if (!owed.ok && !Object.entries(entries).some(([k, v]) => k.startsWith('outbox:') && v.state === 'error')) entries.outbox = { state: 'error', detail: `Database error: ${owed.error}`, at: outboxDown! };
    const sessions = sessionsNow(), heartbeats = crew.heartbeats.entries();
    const snap = buildHealthSnapshot({ entries, effects: owed.ok ? owed.rows : [], sessions, heartbeats, crashes: crashes.list(now), now });
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    const next = closing ? null : nextHealthExpiry({ sessions, heartbeats, crashExpiry: crashes.nextExpiry(now), now });
    if (next !== null) expiryTimer = setTimeout(() => { expiryTimer = null; scheduleHealth(); }, Math.min(next - now + 50, MAX_TIMER)).unref();
    return { snap, sig: healthSignature(snap) };
  };
  /** A reading somebody asked for. It may be the first to see a change (one the clock made, whose timer it just replaced): pages that show an older one get theirs. */
  const healthSnap = () => {
    const h = takeHealth();
    if ([...clients].some((c) => c.ws.readyState === WebSocket.OPEN && c.healthSig !== undefined && c.healthSig !== h.sig)) scheduleHealth();
    return h;
  };
  /** The reading as it is now, to one page that just came. */
  const healthFor = (c: Client): HealthSnapshot => { const { snap, sig } = healthSnap(); c.healthSig = sig; return snap; };
  /** Something changed: a fixed moment later every page that shows an older reading gets the new one. Never put off by more changes. */
  const scheduleHealth = () => {
    if (closing || healthTimer) return;
    healthTimer = setTimeout(() => {
      healthTimer = null;
      if (closing || !clients.size) return; // nobody to tell: a page that comes gets its own reading
      try {
        const { snap, sig } = takeHealth();
        broadcast({ t: 'health', health: snap }, (c) => { if (c.healthSig === sig) return false; c.healthSig = sig; return true; });
      } catch (e) { console.error(`health: ${(e as Error).message}`); }
    }, HEALTH_MS).unref();
  };
  const onExit = (id: string, info: ExitInfo) => {
    crewSafe(id, () => retrier.onStopped(id, retrySettle(id)));
    crewSafe(id, () => settler.onExit(id, !info.expected, !!info.unfinished));
    crewSafe(id, () => dropAttention(id));
    if (info.expected || prefs.get(id)?.archived) return;
    const tail = (info.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 200);
    crashes.record(id, `Stopped unexpectedly (${info.signal ?? `code ${info.code}`})${tail ? `: ${tail}` : ''}`, Date.now());
    moved.add(id);
    scheduleHealth();
  };
  const onEngineState = (id: string) => {
    if (id === '*') views = null;
    else { moved.add(id); if (engine.runtimes.has(id)) crashes.clear(id); } // it runs again
    scheduleHealth();
  };
  const onCatalogSession = (id: string, s: SessionView | null) => {
    if (s) views?.set(id, s); else views?.delete(id);
    moved.delete(id);
    if (!s || s.archived || s.status !== 'closed') crashes.clear(id); // put away, or running again, here or in a terminal
    scheduleHealth();
  };
  const onBoardChange = () => scheduleHealth();
  engine.on('exit', onExit);
  engine.on('state', onEngineState);
  catalog.on('session', onCatalogSession);
  health.on('change', onBoardChange);
  const offEffects = effects.onChange(() => {
    scheduleHealth();
    for (const w of Object.keys(crew.retries.all())) catalog.touch(w); // a retry put off, or put back, is due at another time now
  });
  const offWorkerState = crew.onWorkerState((w) => { catalog.touch(w); scheduleHealth(); });
  const endHealth = () => {
    if (healthTimer) clearTimeout(healthTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    healthTimer = expiryTimer = null;
    engine.off('exit', onExit);
    engine.off('state', onEngineState);
    catalog.off('session', onCatalogSession);
    health.off('change', onBoardChange);
    offEffects();
    offWorkerState();
    ownRetryHealth?.release();
    if (!passedEffects) effects.dispose(); // one passed in is its maker's to end
  };
  // ---- REST: metadata edits, each returns an undo token ----
  async function api(req: http.IncomingMessage, res: http.ServerResponse, g: Extract<Gate, { ok: true }>) {
    const url = new URL(req.url ?? '/', 'http://x');
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    if (req.method === 'GET' && parts[1] === 'state') return send(res, 200, { sessions: catalog.list(), groups: groupList(), rate: engine.rate });
    if (req.method === 'GET' && parts[1] === 'health' && parts.length === 2) return send(res, 200, healthSnap().snap);
    if (req.method === 'GET' && parts[1] === 'rules' && parts[2] === 'preview' && parts.length === 3) {
      // ?boss=codex: that sheet; Gemini's when it does not say.
      const which = url.searchParams.get('boss') ?? 'gemini';
      if (which !== 'gemini' && which !== 'codex') return send(res, 400, { error: 'boss must be gemini or codex' });
      if (which === 'codex') return send(res, 200, rules.codexRules?.previewRules ? rules.codexRules.previewRules() : previewCodexRules(config.codexRules));
      return send(res, 200, rules.previewRules ? rules.previewRules() : previewGeminiRules(config.geminiRules));
    }
    if (req.method === 'GET' && parts[1] === 'contexts') {
      // What a new session can be started with. A command that fails means no picker, not an error page.
      return send(res, 200, { contexts: await context.choices().catch((e) => { console.error(`context list: ${e.code ?? e.message}`); return null; }) });
    }
    if (req.method === 'GET' && parts[1] === 'context') {
      // Where a link to one pick leads (#/new?context=<id>): the session already started with
      // it, else its name for a new one. Looking never starts anything.
      // SHORTCUT: the newest session wins; two windows that both send a first message for the
      // same pick make two sessions. Create-or-reuse inside 'new' if that ever happens.
      const id = url.searchParams.get('id') ?? '';
      if (!context.ID.test(id)) return send(res, 200, { session: null, context: null });
      const had = prefs.all().filter((p) => p.context_id === id && !p.archived && catalog.view(p.session_id))
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
      if (had) return send(res, 200, { session: had.session_id, context: { id, name: had.context_name } });
      return send(res, 200, { session: null, context: await context.resolve(id).catch(() => null) });
    }
    if (req.method === 'GET' && parts[1] === 'usage') {
      // What the usage panel adds to the plan limits (those travel with the list): the week's
      // Claude work by model, and the owner's other tools. Only ever read.
      const [byModel, others] = await Promise.all([usage.byModel(engine.rate), usage.others(url.searchParams.get('fresh') === '1')]);
      return send(res, 200, { byModel, others });
    }
    if (req.method === 'GET' && parts[1] === 'fleet') {
      // The Fleet screen: what the owner's other systems did, as their own command reports it,
      // and when the owner's sessions here were at work. Only ever read.
      const own = new Set(catalog.list().filter((v) => !v.automation).map((v) => v.id));
      return send(res, 200, { fleet: await fleet.reading(url.searchParams.get('fresh') === '1', (id) => own.has(id)) });
    }
    if (req.method === 'GET' && parts[1] === 'search') {
      return send(res, 200, { sessions: search((url.searchParams.get('q') ?? '').slice(0, 200)), indexing: searchPending() });
    }
    if (req.method === 'GET' && parts[1] === 'sessions' && parts[3] === 'image') {
      // A picture in a conversation: /api/sessions/<session>/image/<entry>/<n>. Only ever read,
      // and never stored by a browser: its name is its place in the transcript, not its content.
      const named = parts.length === 6 && validId(parts[2]) && validId(parts[4]) && /^\d{1,3}$/.test(parts[5]);
      const pic = named ? await catalog.picture(parts[2], parts[4], Number(parts[5])) : null;
      if (!pic) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': pic.type, 'Content-Length': pic.bytes.length, 'Cache-Control': 'no-store' });
      res.end(pic.bytes);
      return;
    }
    if (req.method === 'GET' && parts[1] === 'files') {
      // A file attached to a message: /api/files/<session>/<file id>/<name>. Always a download,
      // never shown on this origin (an attached page could carry script).
      const f = parts.length === 5 ? files.find(filesDir, parts[2], parts[3]) : null;
      if (!f) return send(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'Content-Security-Policy': 'sandbox; default-src \'none\'',
      });
      // A file gone since the lookup, or a cancelled download, ends the response and closes the file.
      await pipeline(fs.createReadStream(f.path), res).catch(() => {});
      return;
    }
    if (req.method === 'GET' && parts[1] === 'swear' && parts.length === 2) return send(res, 200, { on: swearOn(), available: hasPersona() });
    if (req.method === 'GET' && parts[1] === 'boss' && parts.length === 2) return send(res, 200, { boss: boss() });
    if (req.method === 'GET' && parts[1] === 'setups' && parts.length === 2) return send(res, 200, { setups: crew.setups.list() });
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
    if (parts[1] === 'sessions' && parts[3] === 'files' && parts.length === 4) {
      // One attached file, the raw body: saved before the message is sent (a new session's id is
      // chosen by the page, so this works before the session exists).
      if (!validId(parts[2])) return send(res, 400, { error: 'Bad session id' });
      try {
        const f = await files.save(filesDir, parts[2], url.searchParams.get('name') ?? '', Number(req.headers['content-length'] ?? -1), req);
        return send(res, 200, { ok: true, file: { id: f.id, name: f.name, size: f.size } });
      } catch (e: any) {
        if (e instanceof files.FileError) { send(res, e.status, { error: e.message }, { Connection: 'close' }); req.resume(); return; }
        throw e;
      }
    }
    const body = await readJson(req);
    const done = (token: string, touched: string[] = [], groupsChanged = false) => {
      for (const id of touched) catalog.touch(id);
      if (groupsChanged) broadcast({ t: 'groups', groups: groupList() });
      send(res, 200, { ok: true, undo: token });
    };

    // The master switch: who runs every chat made from now on. Chats that exist keep the boss they started with.
    if (parts[1] === 'boss' && parts.length === 2) {
      if (!isBoss(body.boss)) throw new UserError('boss must be claude, gemini or codex');
      meta.set('boss', body.boss);
      broadcast({ t: 'boss', boss: boss() });
      rules.syncRules?.(); rules.codexRules?.syncRules?.(); // no usable rule sheet matters more while its boss has the switch
      if (boss() === 'gemini') void refreshGemini();
      return send(res, 200, { ok: true, boss: boss() });
    }
    // Saved setups (crew.ts): the launch choices used together, under a name.
    if (parts[1] === 'setups' && (parts.length === 2 || (parts[2] === 'delete' && parts.length === 3))) {
      if (parts[2] === 'delete') crew.setups.remove(String(body.id ?? '')); else crew.setups.save(body.setup);
      broadcast({ t: 'setups', setups: crew.setups.list() });
      return send(res, 200, { ok: true });
    }
    // One call from a Gemini-run chat's boss tools (scripts/boss-mcp.mjs). The token proves which chat is calling;
    // only a chat the owner started under Gemini may call, never a worker.
    if (parts[1] === 'crew' && parts.length === 2) {
      const sid = String(body.sid ?? '');
      if (g.via !== 'local' || !validId(sid) || !crew.tokenOk(sid, body.token)) return send(res, 403, { error: 'This call does not come from a chat on this hub.' });
      if (readProviderState(config.dataDir, sid).provider !== 'gemini' || prefs.get(sid)?.worker_of) return send(res, 403, { error: 'These tools belong to a chat Gemini runs as boss.' });
      return send(res, 200, { ok: true, result: await crewCall(sid, String(body.tool ?? ''), body.args ?? {}) });
    }
    if (parts[1] === 'swear' && parts.length === 2) {
      if (typeof body.on !== 'boolean') throw new UserError('on must be true or false');
      return send(res, 200, { ok: true, on: setSwear(body.on) });
    }
    // Everything closed, unpinned and untouched for N days goes to Archived as one undoable edit.
    // Never one that is mid-move (status starting) or open on someone's screen right now.
    if (parts[1] === 'sessions' && parts[2] === 'archive-idle') {
      const days = Math.min(365, Math.max(1, Math.floor(Number(body.days)) || 7));
      const cut = Date.now() - days * 86400_000;
      const ids = catalog.list()
        .filter((v) => !v.archived && !v.pinned && !v.automation && v.where === 'closed' && v.status === 'closed' && !catalog.viewing(v.id) && v.lastAt > 0 && v.lastAt < cut)
        .map((v) => v.id);
      if (body.dry) return send(res, 200, { ok: true, count: ids.length });
      if (!ids.length) throw new UserError(`Nothing has been idle for ${days} days.`);
      const token = mutate(`Archived ${ids.length} idle session${ids.length > 1 ? 's' : ''}`,
        ids.map((x) => ['prefs', x, ['archived']] as ['prefs', string, string[]]),
        () => { for (const x of ids) prefs.set(x, { archived: 1 }); });
      for (const x of ids) catalog.touch(x);
      return send(res, 200, { ok: true, undo: token, count: ids.length });
    }
    if (parts[1] === 'sessions' && validId(parts[2])) {
      const id = parts[2];
      switch (parts[3]) {
        case 'name': {
          const name = String(body.name ?? '').trim().slice(0, 120) || null;
          return done(mutate(name ? `Renamed to “${name}”` : 'Name cleared', [['prefs', id, ['name']]], () => prefs.set(id, { name })), [id]);
        }
        case 'group': {
          const gid = body.groupId ? String(body.groupId) : null;
          if (gid && !groups.get(gid)) throw new UserError('No such group');
          const label = gid ? `Moved to ${groups.get(gid)!.name}` : 'Removed from group';
          // Set by hand: the filer never moves it again (filing.ts).
          return done(mutate(label, [['prefs', id, ['group_id', 'group_by']]], () => prefs.set(id, { group_id: gid, group_by: 'owner' })), [id]);
        }
        case 'pin':
          return done(mutate(body.pinned ? 'Pinned' : 'Unpinned', [['prefs', id, ['pinned']]], () => prefs.set(id, { pinned: body.pinned ? 1 : 0 })), [id]);
        case 'archive':
          return done(mutate(body.archived ? 'Archived' : 'Restored', [['prefs', id, ['archived']]], () => prefs.set(id, { archived: body.archived ? 1 : 0 })), [id]);
        case 'done': {
          // Holds until something new happens in the chat (its last activity passes the mark).
          const at = catalog.view(id)?.lastAt;
          if (body.done && !at) throw new UserError('No such session');
          return done(mutate(body.done ? 'Marked done' : 'Marked not done', [['prefs', id, ['done_at']]], () => prefs.set(id, { done_at: body.done ? at! : null })), [id]);
        }
        case 'answer': {
          // A tap on one of the lettered options under a reply (web/src/Conversation.tsx).
          const { ref, letter, uuid } = body ?? {};
          if (!validId(ref) || typeof letter !== 'string' || !/^[A-H]$/.test(letter) || !validId(uuid)) return send(res, 400, { ok: false, text: 'Bad answer.' });
          engine.noteUser(id);
          const still = () => { if (closing) throw new UserError('Restarting. Try again in a moment.'); };
          let r: { ok: boolean; text: string; alreadyAnswered?: boolean; uncertain?: boolean };
          try {
            r = await answer(id, ref, letter, uuid, {
              stateDir: path.join(config.dataDir, 'answers'),
              file: () => transcriptOf(id),
              view: () => catalog.view(id),
              send: async (sending) => {
                try {
                  await own.exclusive(id, async () => { still(); await sendInto(id, { uuid, text: letter, images: [] }, { ref, sending }, still); });
                  return { ok: true };
                } catch (e) {
                  if (!(e instanceof UserError)) { console.error(e); throw e; }
                  return { ok: false, error: e.message, ambiguous: e.ambiguous, alreadyAnswered: e instanceof AnsweredError };
                }
              },
            });
          } catch (e) { r = { ok: false, text: (e as Error).message }; }
          if (r.ok) return send(res, 200, r);
          if (r.alreadyAnswered || r.uncertain) return send(res, 409, r);
          return send(res, 400, r);
        }
      }
    }
    if (parts[1] === 'groups') {
      if (parts.length === 2) {
        const name = String(body.name ?? '').trim().slice(0, 60);
        if (!name) throw new UserError('Name the group');
        const gid = crypto.randomBytes(6).toString('base64url');
        const token = mutate(`Created group ${name}`, [['groups', gid, ['deleted']]], () => { groups.insert(gid, name); });
        broadcast({ t: 'groups', groups: groupList() });
        return send(res, 200, { ok: true, undo: token, id: gid });
      }
      if (parts[2] === 'order' && Array.isArray(body.ids)) {
        const ids = body.ids.map(String).filter((x: string) => groups.get(x));
        return done(mutate('Reordered groups', ids.map((x: string) => ['groups', x, ['sort']] as ['groups', string, string[]]), () => {
          ids.forEach((x: string, i: number) => groups.update(x, { sort: i + 1 }));
        }), [], true);
      }
      const gr = groups.get(parts[2]);
      if (!gr) throw new UserError('No such group');
      if (parts[3] === 'name') {
        const name = String(body.name ?? '').trim().slice(0, 60);
        if (!name) throw new UserError('Name the group');
        return done(mutate(`Renamed group to ${name}`, [['groups', gr.id, ['name']]], () => groups.update(gr.id, { name })), [], true);
      }
      if (parts[3] === 'delete') {
        // Sessions keep their group id; a deleted group just stops showing, so undo is exact.
        const members = prefs.all().filter((p) => p.group_id === gr.id).map((p) => p.session_id);
        return done(mutate(`Deleted group ${gr.name}`, [['groups', gr.id, ['deleted']]], () => groups.update(gr.id, { deleted: 1 })), members, true);
      }
    }
    if (parts[1] === 'undo') {
      const r = undo(String(body.token ?? ''));
      if (!r.ok) throw new UserError(r.why);
      for (const id of r.sessions) catalog.touch(id);
      broadcast({ t: 'groups', groups: groupList() });
      return send(res, 200, { ok: true, label: r.label, redo: r.token });
    }
    send(res, 404, { error: 'not found' });
  }

  const server = http.createServer(async (req, res) => {
    const g = gate(req);
    for (const [k, v] of Object.entries(headersFor(g))) res.setHeader(k, v);
    if (!g.ok) { res.writeHead(g.code); res.end(g.why); return; }
    if (closing) { send(res, 503, { error: 'Restarting. Try again in a moment.' }, { Connection: 'close' }); return; }
    let pathname: string;
    try { pathname = new URL(req.url ?? '/', 'http://x').pathname; } catch { res.writeHead(400); res.end('bad request'); return; }
    try {
      if (pathname.startsWith('/api/')) {
        if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'cross-site' });
        await api(req, res, g);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res);
      } else {
        send(res, 405, { error: 'method' });
      }
    } catch (e: any) {
      if (!res.headersSent) send(res, e instanceof UserError ? 400 : 500, { error: e.message });
      if (!(e instanceof UserError)) console.error(e);
    }
  });

  // The web build on disk: sent with hello, and to every open page when a new one lands (web/src/reload.ts).
  // Read again on every hello too, so a page that connects inside the 10s window is never told the old one.
  let currentBuild = readBuild(config.webDist);
  const syncBuild = () => {
    const next = readBuild(config.webDist);
    if (next && next !== currentBuild) { currentBuild = next; broadcast({ t: 'build', build: currentBuild }); }
  };
  const buildWatch = setInterval(syncBuild, 10_000).unref();

  // ---- WebSocket: live list, conversations, session actions ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 << 20, perMessageDeflate: { threshold: 1024 } }); // the chat list can be over 1 MB
  // A malformed handshake (bad key or version) would get the library's own bare reply; with
  // a listener it is ours to answer.
  wss.on('wsClientError', (_e, socket, req) => refuse(socket, gate(req), '400 Bad Request'));
  server.on('upgrade', (req, socket, head) => {
    const g = gate(req);
    if (closing) { refuse(socket, g, '503 Service Unavailable'); return; }
    let url: URL | null = null;
    try { url = new URL(req.url ?? '/', 'http://x'); } catch { /* refused below */ }
    if (!g.ok || req.headers.origin !== g.origin || url?.pathname !== '/ws') {
      refuse(socket, g, '403 Forbidden');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onClient(ws, g.via));
  });

  function onClient(ws: WebSocket, via: Via) {
    const c: Client = { ws, sub: null, peek: null, alive: true, via };
    syncBuild(); // before this page joins: the others hear of a new build, and its hello carries the one on disk now
    clients.add(c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('close', () => { clients.delete(c); watch.dropAll(c, catalog); });
    const list = remember(catalog.list());
    ws.send(JSON.stringify({ t: 'hello', health: healthFor(c), workerPolicy: SANDBOX, sessions: list, groups: groupList(), rate: engine.rate, defaultCwd: config.defaultCwd, guide: currentGuide(), via, compact: { pct: config.compactPct, tokens: config.compactTokens, quietMin: config.compactQuietMs / 60_000 }, router: config.routerCmd.length > 0, boss: boss(), names: { claude: config.claudeName, gemini: config.geminiName, codex: config.codexName }, setups: crew.setups.list(), gemini: crew.gemini.families(), codexModels: codexModels(), build: currentBuild }));
    ws.on('message', async (data) => {
      if (closing) return; // unanswered: the page asks again, under the same ids, once it is back
      let m: any;
      try { m = JSON.parse(String(data)); } catch { return; }
      const reply = (body: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: 'res', rid: m.rid, ...body }));
      try {
        reply({ ok: true, ...(await handle(c, m)) });
      } catch (e: any) {
        reply({
          ok: false, error: e instanceof UserError ? e.message : `Internal error: ${e.message}`,
          ambiguous: e instanceof UserError && e.ambiguous, ...(e instanceof AnsweredError ? { alreadyAnswered: true } : {}), confirm: e instanceof ConfirmError ? e.message : undefined,
        });
        if (!(e instanceof UserError)) console.error(e);
      }
    });
  }

  /** Launch settings for a session (null = default), as stored. */
  const launchOf = (sid: string): Launch => {
    const p = prefs.get(sid);
    return { model: p?.model ?? null, effort: p?.effort ?? null, mode: storedMode(p?.perm_mode), ...(p?.worker_of ? { worker: true } : {}) };
  };
  /** How to start this session here: folder, name to hand to Claude, and its launch settings. */
  const startOpts = (sid: string): StartOpts => {
    const v = catalog.view(sid);
    const p = prefs.get(sid);
    const has = !!catalog.transcriptPath(sid);
    return {
      resume: has, cwd: v?.cwd ?? p?.cwd ?? config.defaultCwd,
      name: p?.name && p.name !== v?.claudeTitle ? p.name : null, launch: launchOf(sid),
      // A branch with no transcript yet starts as a copy of its parent; again, should the
      // process have died before the copy was written.
      fork: !has && p?.branch_of && p.branch_at ? { from: p.branch_of, at: p.branch_at } : null,
      extra: () => extraFor(sid, !has),
    };
  };
  /** Every note a launch gives Claude, as one: what a branch is, then the background pointer. */
  const extraFor = async (sid: string, forking: boolean): Promise<Extra> => {
    const x = await context.launchExtra(sid);
    const parent = prefs.get(sid)?.branch_of;
    const claude = sessionBoss(readProviderState(config.dataDir, sid)) === 'claude';
    // A saved setup's extra instruction: here for a Claude-run chat; one Gemini or Codex runs gets it after its rule sheet (engine.ts launch).
    const setup = prefs.get(sid)?.setup_prompt && claude ? crew.setupNote(prefs.get(sid)!.setup_prompt!) : null;
    return { note: [parent ? branchNote(parent, forking) : null, setup, x.note].filter(Boolean).join('\n\n') || null, env: x.env };
  };
  /** The file a chat is read from: the hub's own record of one another provider has answered in is the whole chat, else Claude's transcript. */
  const transcriptOf = (id: string): string | null => { const journal = journalPath(config.dataDir, id); return fs.existsSync(journal) ? journal : catalog.transcriptPath(id); };
  /**
   * Inside the session gate: a message of the owner's goes into this chat. `still` throws once it may no longer go; asked again
   * after every wait. `answers`: it answers the question in transcript entry `ref`, and goes only while that is the chat's open one; `sending` is
   * called right before it goes.
   */
  const sendInto = async (id: string, msg: { uuid: string; text: string; images: Image[] }, answers?: { ref: string; sending?: () => void }, still: () => void = () => {}): Promise<{ duplicate?: true }> => {
    // Read from the file itself, the one the catalog goes by. A message just sent may not be in it yet: then the chat is at work.
    const open = () => {
      if (!answers) return;
      const rt = engine.runtimes.get(id);
      if (rt && atWork(rt)) throw new UserError('That chat is working right now. Try again when it stops.');
      const file = transcriptOf(id);
      if (!file || openQuestion(file)?.ref !== answers.ref) throw new AnsweredError();
    };
    const conv = catalog.transcriptPath(id) ? await catalog.conv(id) : null;
    still(); // reading the transcript was a wait
    if (conv?.has(msg.uuid)) return { duplicate: true }; // a retry that already arrived
    open(); // before a process is started for it
    await route(id, conv?.list ?? [], msg.text, msg.images.length, still);
    still(); // switching the model was a wait
    // Right before it is written, its process up.
    const goes = () => { still(); open(); answers?.sending?.(); };
    const say = () => engine.send(id, msg, startOpts(id), goes);
    // To a worker that waits to be tried again: this message takes over. A command (/compact) does none of the work.
    await (msg.text.trim().startsWith('/') ? say() : retrier.handOffToFollowUp(id, msg.uuid, retrySettle(id), say));
    prefs.seen(id, Date.now());
    return {};
  };
  /** A model or effort for this session: to the running process first (once claude confirms), then the launch settings. */
  const setLaunch = async (sid: string, what: 'model' | 'effort', v: string | null) => {
    const save = () => { prefs.set(sid, what === 'model' ? { model: v } : { effort: v }); catalog.touch(sid); };
    if (engine.runtimes.has(sid)) {
      await engine.control(sid, what === 'model' ? { subtype: 'set_model', ...(v ? { model: v } : {}) } : { subtype: 'apply_flag_settings', settings: { effortLevel: v } }, save);
    }
    save();
  };

  /** A Gemini family as a chat stores it: one Google's tool lists (or an old short name); anything else is null, the default. */
  const geminiFamily = (v: unknown): string | null => (typeof v === 'string' && (Object.hasOwn(GEMINI_MODELS, v) || crew.gemini.families().some((f) => f.id === v)) ? v : null);
  /** A Codex model and effort from a client, checked together: none picked is Codex's default, and an effort the model does not have is refused. */
  const codexPick = (model: unknown, effort: unknown): { model: string | null; effort: string | null } => {
    const id = crew.pickCodexModel(model), level = pick(CODEX_EFFORTS, effort, 'effort'), runs = id ?? (config.codexModel || CODEX_DEFAULT_MODEL);
    if (level && !codexModelEfforts(runs).includes(level)) throw new UserError(`${runs} has no ${level} effort. Set the effort to one it has: ${codexModelEfforts(runs).join(', ')}.`);
    return { model: id, effort: level };
  };
  const famOf = (v: string | null | undefined) => crew.gemini.families().find((f) => f.id === (v && Object.hasOwn(GEMINI_MODELS, v) ? GEMINI_MODELS[v] : v));

  // ---- A Gemini-run chat's boss tools (crew.ts): workers, their finish notices, heartbeats ----
  /** A message the hub wrote, sent through the same gate and launch settings as one the owner typed. Never into an archived chat. What it is goes on record under its message id first. */
  const inject = (id: string, text: string, origin: MessageOrigin, uuid: string = crypto.randomUUID()) => own.exclusive(id, async () => {
    if (prefs.get(id)?.archived) throw new UserError('That chat is archived.');
    origins.put({ uuid, session_id: id, kind: origin.kind, source_session: origin.sourceSession ?? null, task_id: origin.taskId ?? null });
    await retrier.handOffToFollowUp(id, uuid, retrySettle(id), () => engine.send(id, { uuid, text, images: [] }, startOpts(id)));
  });
  /** The coder's model and effort: the model sheet's executor stage, read fresh; with no sheet set, the two settings. Never guessed. */
  const executor = async () => {
    if (!config.policyResolver) {
      if (!(MODELS as readonly string[]).includes(config.workerModel) || !(EFFORTS as readonly string[]).includes(config.workerEffort)) throw new UserError('SB_WORKER_MODEL or SB_WORKER_EFFORT is not one Claude offers, so no worker was started.');
      return { model: config.workerModel, effort: config.workerEffort };
    }
    let main: any = null;
    try { main = JSON.parse(await usage.runTool([config.nodeBin, config.policyResolver, 'stage', 'executor'], 15_000)).main; } catch { /* refused below */ }
    if (main?.provider !== 'claude' || !(MODELS as readonly string[]).includes(main.alias) || !(EFFORTS as readonly string[]).includes(main.effort)) throw new UserError('The model sheet gave no Claude model for the executor stage, so no worker was started.');
    return { model: main.alias as string, effort: main.effort as string };
  };
  const workerRows = (parent: string): Prefs[] => prefs.all().filter((p) => p.worker_of === parent && !p.archived);
  const ownWorker = (parent: string, id: unknown): string => {
    if (!validId(id) || prefs.get(id as string)?.worker_of !== parent) throw new UserError('That is not one of this chat\'s workers. list_workers shows them.');
    return id as string;
  };
  /** Hands a worker a task. The task is on record before it is sent, so its finish is never missed. */
  const hand = async (worker: string, parent: string, text: string) => {
    const uuid = crypto.randomUUID();
    crew.dues.add({ worker, parent, uuid, at: Date.now() });
    // An uncertain send may have arrived: its record stays, so a finish is still reported.
    try { await inject(worker, text, { kind: 'worker_assignment', sourceSession: parent, taskId: uuid }, uuid); } catch (e) { if (!(e instanceof UserError && e.ambiguous)) crew.dues.remove(uuid); throw e; }
  };
  const FRESH_REVIEW = path.resolve(import.meta.dirname, '..', 'scripts', 'fresh-review.mjs');
  const NO_CLAUDE = 'Claude Code is not installed on this computer (SB_CLAUDE_BIN names no command that can run), so no Claude worker can be started. Do the work yourself or with your own subagents.';
  async function crewCall(sid: string, tool: string, a: any): Promise<unknown> {
    const said = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    switch (tool) {
      case 'list_setups': {
        const claude = isRunnable(config.claudeBin), coder = claude ? await executor().catch((e) => ({ unavailable: (e as Error).message })) : { unavailable: NO_CLAUDE };
        return {
          setups: crew.setups.list().map((s) => ({ name: s.name, runs_on: s.boss, model: s.model, effort: s.effort, when_to_use: s.notes, has_extra_instruction: !!s.prompt })),
          claude_available: claude,
          workers: [{ who: 'claude', does: 'Writes code and nothing else: reviews never go to a worker. Its model and effort come from the hub\'s own settings, never from a setup.', ...coder }],
          also: `Astra is not a worker chat: reach it through the codex tools (codex_review, codex_run, codex_second_opinion). ${claude ? `When this chat has no codex tools, reviews, plan checks and fact checks go to a fresh, read-only Claude Opus pass, never to a worker: node ${FRESH_REVIEW} --provider claude --kind <plan|code|fact> --cwd <folder>`
            : `Without Claude, write the code yourself or with your own subagents. Reviews, plan checks and fact checks go to Astra, or, with no Codex either, to: node ${FRESH_REVIEW} --provider gemini --kind <plan|code|fact> --cwd <folder>`}`,
        };
      }
      case 'start_worker': {
        if (a.who !== 'claude') throw new UserError('Only a Claude worker can be started: who must be "claude".');
        if (!isRunnable(config.claudeBin)) throw new UserError(NO_CLAUDE);
        const task = said(a.task, 100_000);
        if (!task) throw new UserError('Give the worker its task.');
        const setup = a.setup ? crew.setups.list().find((s) => s.boss === 'claude' && s.name.toLowerCase() === said(a.setup, 60).toLowerCase()) : null;
        if (a.setup && !setup) throw new UserError(`No Claude setup is named "${said(a.setup, 60)}". list_setups shows them.`);
        const { model, effort } = await executor();
        // Counted and created with no wait between, so two starts at once cannot both slip under the limit.
        if (workerRows(sid).length >= crew.MAX_WORKERS) throw new UserError(`This chat already has ${crew.MAX_WORKERS} workers. Archive one before starting another.`);
        const parent = prefs.get(sid);
        const id = crypto.randomUUID();
        const cwd = parent?.cwd || config.defaultCwd;
        const title = (said(a.title, 100) || task.split('\n')[0].slice(0, 100));
        prefs.set(id, { created_by: 'ui', created_at: Date.now(), seen_at: Date.now(), cwd, name: title, group_id: parent?.group_id ?? null,
          model, effort, route_pin: 1, perm_mode: storedMode(parent?.perm_mode), worker_of: sid, setup_prompt: setup?.prompt || null });
        catalog.addDir(projectDirFor(cwd));
        catalog.touch(id); catalog.touch(sid);
        try { await hand(id, sid, crew.workerBrief(task)); } catch (e) {
          // A worker that definitely never started is tucked away, as a new chat is (the 'new' handler below).
          if (!(e instanceof UserError && e.ambiguous) && !engine.runtimes.has(id) && !catalog.transcriptPath(id)) { prefs.set(id, { archived: 1 }); catalog.touch(id); }
          throw e;
        }
        return { id, title, model, effort, note: 'Started. A note arrives in this chat when it finishes its turn; do not poll.' };
      }
      case 'message_worker': {
        const w = ownWorker(sid, a.id);
        const text = said(a.text, 100_000);
        if (!text) throw new UserError('Say what to tell the worker.');
        await hand(w, sid, crew.workerFollowUp(text));
        return { ok: true, note: 'Sent. A note arrives in this chat when it finishes that turn.' };
      }
      case 'list_workers':
        return crew.fitWorkersPayload(await Promise.all(workerRows(sid).map(async (p) => {
          const v = catalog.view(p.session_id);
          const last = [...((await catalog.conv(p.session_id))?.list ?? [])].reverse().find((i) => i.k === 'text');
          const id = p.session_id, rt = engine.runtimes.get(id), transcript = catalog.transcriptPath(id);
          const reply = crew.clipWorkerText(last?.text ?? '', crew.LIST_REPLY_MAX, transcript ? 'See transcript_path for the rest.' : '');
          const retrying = retrier.statusOf(id);
          return {
            id, title: v?.title ?? p.name, status: v?.status ?? 'closed', model: v?.model ?? p.model, effort: v?.effort || p.effort,
            settling: settler.isSettling(id), open_tasks: crew.openTasks(id).length, ...(retrying ? { retrying } : {}),
            // Its process is from before today's limits: it takes no new work until it has restarted (engine.ts send).
            ...(v?.workerPolicy != null && v.workerPolicy < WORKER_POLICY ? { worker_policy: v.workerPolicy, restart_needed: true } : {}),
            ...crew.atMost('bg_tasks', working(rt?.bgTasks).map((t) => ({ id: t.task_id, what: crew.taskLabel(t), type: t.task_type ?? null })), crew.LIST_BG_MAX),
            ...crew.atMost('waiting_for', [...(rt?.pending.values() ?? [])].map(crew.summarizeInteraction), crew.LIST_WAITING_MAX),
            last_reply: reply.text, last_reply_truncated: reply.truncated, last_reply_chars: reply.total, transcript_path: transcript,
          };
        })));
      case 'stop_worker': {
        const w = ownWorker(sid, a.id), rt = engine.runtimes.get(w);
        // A worker that waits to be tried again may have no process. A stop that is refused leaves nothing on record.
        if (!rt && crew.retries.get(w)?.state !== 'waiting') throw new UserError('Not running here.');
        const report = rt ? settler.onStopping(w) : null; // a finish that waits is told as stopped, never as done. First: when it cannot be put on record, nothing is stopped
        let cancelled: { cancelled_retry: true } | null;
        try { cancelled = retrier.cancelStopped(w, retrySettle(w)) ? { cancelled_retry: true } : null; } catch (e) { report?.(null); throw e; }
        if (!rt) return { ok: true, stopped_turn: false, ...cancelled, bg_stop_requested: [], bg_stop_failed: [] };
        // Also a message, or a retry, that is on its way to the process and not confirmed yet.
        const turning = () => rt.turn || rt.inFlight > 0 || rt.userCids.size > 0 || crew.retries.get(w)?.state === 'in_flight';
        let stopped_turn = false;
        // A refusal counts for nothing when the turn ended by itself meanwhile.
        if (turning()) { try { await engine.interrupt(w); stopped_turn = true; } catch (e) { if (turning()) { report?.(null); throw e; } } }
        const tasks = working(rt.bgTasks);
        const asked = await Promise.allSettled(tasks.map(async (t) => engine.control(w, { subtype: 'stop_task', task_id: t.task_id })));
        const which = (status: string) => tasks.filter((_, i) => asked[i].status === status).map(crew.taskLabel);
        const requested = which('fulfilled'), failed = which('rejected');
        report?.({ turn: stopped_turn, tasks: { requested, failed } });
        return { ok: true, stopped_turn, ...cancelled, bg_stop_requested: requested, bg_stop_failed: failed };
      }
      case 'set_heartbeat': {
        // Behind the chat's gate, as the beats are: one that is just going out is of the old heartbeat, and the last of it.
        const hb = await own.exclusive(sid, async () => tx(() => { effects.cancel('heartbeat', sid); return crew.heartbeats.set(sid, a); }));
        catalog.touch(sid);
        scheduleHealth();
        return { ok: true, every_minutes: hb.every, until: new Date(hb.until).toISOString() };
      }
      case 'clear_heartbeat': return { ok: true, was_set: await own.exclusive(sid, async () => endBeat(sid)) };
      default: throw new UserError('No such tool.');
    }
  }
  // ---- What the hub owes a chat, delivered by effects.ts until it is there ----
  /** The chat's conversation as its file stands now, also when that file has only just appeared: an uncertain send may have landed in it. */
  const freshConv = async (id: string) => {
    await catalog.refresh?.(id); // `?.`: a stand-in catalog may have no files to read
    return catalog.conv(id);
  };
  const told = (id: string) => { const p = prefs.get(id); return !!p && !p.archived; };
  const quiet = (id: string) => { const v = catalog.view(id); return !!v && !v.archived && (v.status === 'idle' || v.status === 'closed'); };
  /** Is the question a note is about still open? Asked again after every wait. A worker still starting has not said yet. */
  const stillAsked = (p: { worker: string; requestId?: string }) => {
    if (!p.requestId) return true;
    const rt = engine.runtimes.get(p.worker);
    if (rt?.state === 'starting') throw new Later('Worker runtime starting');
    return rt?.state === 'running' && rt.pending.has(p.requestId) && told(p.worker);
  };
  /** The question was answered, or its worker ended, while the parent's process was starting. */
  class AttentionStale extends Error {}
  /** A worker's notice to its parent: a turn that finished, or a question it waits on. One message id for good: a retry after an uncertain send finds it in the parent's record and sends nothing. A parent that is gone or archived is told nothing. */
  effects.handle('worker_result', async (p) => {
    if (!told(p.parent) || !stillAsked(p)) return;
    await own.exclusive(p.parent, async () => {
      if (!told(p.parent)) return;
      if ((await freshConv(p.parent))?.has(p.nid) || !told(p.parent) || !stillAsked(p)) return;
      origins.put({ uuid: p.nid, session_id: p.parent, kind: 'worker_result', source_session: p.worker || null, task_id: p.taskId });
      // Starting the parent can take a while: a question is looked at once more right before the note goes.
      const check = p.requestId ? () => { if (!told(p.parent) || !stillAsked(p)) throw new AttentionStale(); } : undefined;
      try { await engine.send(p.parent, { uuid: p.nid, text: p.notice, images: [] }, startOpts(p.parent), check); }
      catch (e) { if (!(e instanceof AttentionStale)) throw e; }
    });
  }, { limit: () => 4, retry: [2_000, 60_000], group: (p) => p.parent });
  /** One beat, into a quiet chat. It is dropped when its heartbeat was cleared, set anew (rev) or ran out while it waited. */
  effects.handle('heartbeat', async (p) => {
    await own.exclusive(p.sid, async () => {
      if ((await freshConv(p.sid))?.has(p.uuid)) { crew.heartbeats.postpone(p.sid, p.rev, Date.now()); return; }
      const hb = crew.heartbeats.get(p.sid); // read after the wait: from here to the send there is none
      if (!told(p.sid) || !hb || (hb.rev ?? '') !== p.rev || Date.now() >= p.until) return;
      if (!quiet(p.sid)) throw new Later('Session is busy');
      origins.put({ uuid: p.uuid, session_id: p.sid, kind: 'heartbeat' });
      await engine.send(p.sid, { uuid: p.uuid, text: p.text, images: [] }, startOpts(p.sid));
      crew.heartbeats.postpone(p.sid, p.rev, Date.now());
    });
  }, { limit: () => 4, retry: [5_000, 60_000], group: (p) => p.sid });
  /** Ends a chat's heartbeat, with a beat of it that still waits to go out. */
  const endBeat = (sid: string): boolean => {
    const had = tx(() => { effects.cancel('heartbeat', sid); return crew.heartbeats.clear(sid); });
    catalog.touch(sid);
    scheduleHealth();
    return had;
  };
  /** The worker as a process outside this hub has it (a terminal, a headless or background one), when none of the hub's does. The engine starts none beside it. */
  const heldOutside = (id: string) => { const v = engine.runtimes.has(id) ? null : catalog.view(id); return v && v.where !== 'here' && v.where !== 'closed' ? v : null; };
  /** A turn runs, or a message waits for one. Also outside this hub. */
  const isBusy = (id: string) => {
    const rt = engine.runtimes.get(id), v = heldOutside(id);
    return rt ? rt.turn || rt.inFlight > 0 : v?.status === 'busy' || v?.status === 'waiting';
  };
  const workingBg = (id: string) => working(engine.runtimes.get(id)?.bgTasks);
  const hasExternalBg = (id: string) => (heldOutside(id)?.bgTasks ?? 0) > 0;
  const titleOf = (id: string) => catalog.view(id)?.title ?? 'worker';
  /** When a worker's finish is told: at the end of its turn, or once its background tasks are done (crew.ts). */
  const settler = new crew.WorkerSettler({
    settle: (id, uuids, title, info) => { crew.settleWorkerTasks(effects, id, uuids, title, info); retrier.syncHealth(); },
    stopTask: (id, taskId) => engine.control(id, { subtype: 'stop_task', task_id: taskId }),
    workingBg, isBusy, hasExternalBg,
    reconcile: async (id, held, atKey) => {
      await catalog.refresh(id).catch(() => {});
      const conv = await catalog.snapshot(id);
      if (!conv) return null;
      const open = new Set(crew.openTasks(id));
      const answered = held.length ? held : [...open].filter((u) => crew.recoverWorkerReply(conv, u, open));
      return crew.recoverSettledReply(conv, answered, atKey);
    },
    openUuids: crew.openTasks,
    titleOf,
    transcriptOf: (id) => catalog.transcriptPath(id),
  });
  /** A worker's turn that a temporary error cut off is tried again before its boss hears of it (crew.ts). */
  const retrier = new crew.WorkerRetrier({ effects, isLive: told, titleOf, health: rules.retryHealth ?? ownRetryHealth });
  const retrySettle = (id: string): crew.RetrySettle => (uuids, info) => { crew.settleWorkerTasks(effects, id, uuids, titleOf(id), { transcriptPath: catalog.transcriptPath(id), ...info }); };
  /** The retry was called off, or a message took over, while the worker's process was starting. */
  class RetryStale extends Error {}
  /** One retry, into a quiet worker. Its message id is fixed: one that arrived although its sending ended uncertain is not sent again. */
  effects.handle('worker_retry', async (p) => {
    const mine = () => { const r = crew.retries.get(p.worker); return r?.rev === p.rev && r.state === 'waiting' && told(p.worker) && told(p.parent) ? r : null; };
    await own.exclusive(p.worker, async () => {
      if (!mine()) return;
      const landed = (await freshConv(p.worker))?.has(p.attemptUuid);
      const r = mine(); // reading was a wait
      if (!r) return;
      if (landed) { retrier.markInFlight(p.worker, p.rev); return; }
      const free = () => { if (heldOutside(p.worker)) throw new Later('Worker is held by another process'); };
      free();
      const rt = engine.runtimes.get(p.worker);
      if (isBusy(p.worker) || rt?.pending.size || rt?.state === 'starting' || rt?.state === 'stopping') throw new Later('Worker is busy');
      // Background tasks are waited for as a finish waits for them, and no longer: one that never ends must not hold the retry back for good.
      if (workingBg(p.worker).length && Date.now() < r.nextAt + crew.BG_SETTLE_MS) throw new Later('Worker is busy');
      origins.put({ uuid: p.attemptUuid, session_id: p.worker, kind: 'worker_assignment', source_session: p.parent, task_id: r.taskUuids[0] });
      // Marked right before it is written: whoever stops the worker from then on stops a turn, not a retry that waits.
      const check = () => { if (!mine()) throw new RetryStale(); retrier.markInFlight(p.worker, p.rev); };
      try { await engine.send(p.worker, { uuid: p.attemptUuid, text: p.text, images: [] }, startOpts(p.worker), check); }
      catch (e) {
        if (e instanceof RetryStale) return;
        if (mine()) free(); // not written, as another process took the worker meanwhile
        if (!(e instanceof UserError && e.ambiguous)) { retrier.onDeliveryFailed(p.worker, p.rev, e, retrySettle(p.worker)); return; }
      }
      retrier.markInFlight(p.worker, p.rev);
    });
  }, { limit: () => 4, retry: [2_000, 60_000], group: (p) => p.worker });
  /** What an engine event sets off here. Nothing while closing: it stays on record, and the next start goes on from there. */
  function crewSafe(id: string, fn: () => void) {
    if (closing) return;
    try { fn(); } catch (e) { console.error(`crew: ${id.slice(0, 8)}: ${(e as Error).message}`); }
  }
  function crewTurn(id: string, t: crew.WorkerTurn) {
    crewSafe(id, () => {
      let turn = t;
      if (prefs.get(id)?.worker_of && told(id) && !settler.isDecided(id)) {
        try {
          const next = retrier.onTurn(id, t, crew.openTasks(id));
          // Nobody is told of this turn. A finish held from before it goes on waiting for its background tasks.
          if (next.action === 'scheduled') { settler.onBgChanged(id, workingBg(id)); return; }
          turn = next.turn;
        } catch (e) { console.error(`crew: ${id.slice(0, 8)}: no retry, it could not be put on record: ${(e as Error).message}`); }
      }
      settler.onTurn(id, turn);
      retrier.syncHealth();
    });
  }
  /** The questions of each worker its boss was told of, or is about to be, while they are open. */
  const relayedAttn = new Map<string, Set<string>>();
  /** A worker's open questions changed: its boss is owed one note for each new one, and none any more for those answered. */
  function crewInteractions(id: string, list: Interaction[]) {
    const parent = prefs.get(id)?.worker_of;
    if (!parent) return;
    const open = told(id) && told(parent) ? list : [];
    const ids = new Set(open.map((i) => i.requestId));
    for (const reqId of relayedAttn.get(id) ?? []) if (!ids.has(reqId)) effects.cancel('worker_result', crew.attentionKey(id, reqId));
    if (ids.size) relayedAttn.set(id, ids); else relayedAttn.delete(id);
    for (const inter of open) {
      const key = crew.attentionKey(id, inter.requestId), nid = crew.attentionUuid(id, inter.requestId);
      if (origins.row(nid) || effects.pending('worker_result', key)) continue; // told already, also before a restart
      tx(() => {
        origins.put({ uuid: nid, session_id: parent, kind: 'worker_result', source_session: id, task_id: inter.requestId });
        effects.enqueue('worker_result', key, { taskId: inter.requestId, worker: id, parent, nid, requestId: inter.requestId, notice: crew.attentionNote(catalog.view(id)?.title ?? 'worker', id, [inter]) });
      });
    }
  }
  /** Its process is gone, and its questions with it. */
  function dropAttention(id: string) {
    relayedAttn.delete(id);
    if (!prefs.get(id)?.worker_of) return;
    for (const row of effects.list('worker_result')) if (row.key.startsWith(crew.attentionKey(id, ''))) effects.cancel('worker_result', row.key);
  }
  /** Questions that were open before this hub listened, or whose note could not be written. */
  const relayOpen = () => { for (const [id, rt] of engine.runtimes) if (rt.pending?.size) crewSafe(id, () => crewInteractions(id, [...rt.pending.values()])); };
  /** The end of a retry the hub missed, or of the message that took over from it: read from that message on, never from the turn that broke, with the tasks that joined it. It goes the way of one heard live. */
  const recoverRetry = async (id: string, r: crew.WorkerRetry) => {
    if (r.state === 'waiting') return; // the outbox has it
    const uuid = r.state === 'handed_off' ? r.followUpUuid! : r.attemptUuid, late = () => Date.now() - (r.sentAt ?? r.nextAt) > 120_000;
    const ready = () => !closing && quiet(id) && (!engine.runtimes.has(id) || late()) && !hasExternalBg(id) && crew.retries.get(id)?.rev === r.rev;
    if (!ready()) return;
    await catalog.refresh(id).catch(() => {});
    const conv = await catalog.snapshot(id);
    if (!ready()) return;
    const rec = conv && crew.recoverWorkerReply(conv, uuid, new Set([...crew.openTasks(id), uuid]));
    if (rec) crewTurn(id, { ...rec, ...(rec.error ? { why: crew.recoverWorkerError(conv, rec.uuids) } : {}) });
    else if (late() || (crew.retries.get(id)?.stopping && !engine.runtimes.has(id))) retrier.onNoAnswer(id, r.rev, retrySettle(id)); // stopped, and its process gone: no answer comes
  };
  /** A finish the hub missed (a restart) is read from the worker's transcript. */
  const recoverDue = async (d: crew.Due) => {
    if (d.notice) { crew.migrateSettledDues(effects); return; } // before the rest: the work is done, whatever became of the worker since
    if (!told(d.worker)) { crew.dues.remove(d.uuid); return; }
    const retry = crew.retries.get(d.worker);
    if (retry) { await recoverRetry(d.worker, retry); return; }
    if (settler.hasReply(d.worker)) return; // it waits for background tasks, with its words on record
    if (!engine.runtimes.has(d.worker) && (catalog.view(d.worker)?.bgTasks ?? 0) > 0) return; // open in a terminal, with tasks still running
    if (!quiet(d.worker) || (engine.runtimes.has(d.worker) && Date.now() - d.at <= 120_000)) return;
    await catalog.refresh(d.worker).catch(() => {});
    if (closing || !quiet(d.worker)) return;
    const conv = await catalog.snapshot(d.worker);
    if (closing || !quiet(d.worker)) return;
    if (crew.retries.get(d.worker)) return; // its live end came during those waits, and is tried again
    // Read again: the live turn may have settled it during those waits.
    const open = new Set(crew.dues.list().filter((x) => x.worker === d.worker && !x.notice).map((x) => x.uuid));
    const rec = conv && open.has(d.uuid) ? crew.recoverWorkerReply(conv, d.uuid, open) : null;
    const held = crew.settling.get(d.worker);
    if (rec?.error && held?.held?.includes(d.uuid) && !held.error) return; // no broken turn is ever held: that one was tried again since
    if (!conv || !rec) {
      if (open.has(d.uuid) && crew.dues.stoppingTasks(d.worker).includes(d.uuid) && !engine.runtimes.has(d.worker) && !heldOutside(d.worker) && !settler.hasReply(d.worker)) {
        retrier.onStopped(d.worker, retrySettle(d.worker));
      }
      return;
    }
    // As if seen live: tried again after a temporary error, held while its background tasks run. A finish that is held already is only told.
    if (held && (!held.held?.length || rec.uuids.some((u) => held.held!.includes(u)))) settler.onTurn(d.worker, rec);
    else crewTurn(d.worker, { ...rec, ...(rec.error ? { why: crew.recoverWorkerError(conv, rec.uuids) } : {}) });
  };
  /** A heartbeat that ran out, or whose chat is gone, ends; one that is due in a quiet chat is owed one beat, and its next moves on with it. */
  const beat = async (sid: string, hb: crew.Heartbeat) => {
    const over = (x: crew.Heartbeat) => Date.now() >= x.until || !told(sid);
    const due = (x: crew.Heartbeat) => Date.now() >= x.next && quiet(sid) && !effects.pending('heartbeat', sid);
    if (!over(hb) && !due(hb)) return;
    await own.exclusive(sid, async () => {
      const cur = crew.heartbeats.get(sid); // the gate was a wait
      if (closing || !cur) return;
      if (over(cur)) { endBeat(sid); return; }
      if (!due(cur)) return;
      tx(() => {
        const uuid = crypto.randomUUID(), rev = cur.rev ?? '';
        origins.put({ uuid, session_id: sid, kind: 'heartbeat' });
        effects.enqueue('heartbeat', sid, { sid, uuid, text: crew.beatNote(cur), every: cur.every, until: cur.until, rev });
        crew.heartbeats.advance(sid, rev, Date.now() + cur.every * 60_000);
      });
      scheduleHealth();
    });
  };
  /** Every 30 s, one pass at a time. What fails for one chat is tried at the next pass and holds up no other. */
  let ticking = false;
  const crewTick = async () => {
    if (closing || ticking) return;
    ticking = true;
    try {
      relayOpen();
      retrier.restore();
      for (const d of crew.dues.list()) {
        if (closing) return;
        await recoverDue(d).catch((e) => console.error(`crew: task of ${d.worker.slice(0, 8)} not read: ${(e as Error).message}`));
      }
      if (closing) return;
      await Promise.all(crew.heartbeats.entries().map(([sid, hb]) => beat(sid, hb).catch((e) => console.error(`heartbeat for ${sid.slice(0, 8)}: ${(e as Error).message}`))));
    } finally { ticking = false; }
  };
  const crewTimer = setInterval(() => void crewTick().catch((e) => console.error('crew tick', e)), 30_000).unref();
  /** Google's own list of models, read when Gemini is the boss: at start and at each flip to it. */
  const refreshGemini = async () => {
    try { if (crew.gemini.store(await usage.runTool([config.geminiBin, 'models'], 30_000))) broadcast({ t: 'gemini', gemini: crew.gemini.families() }); }
    catch (e) { console.error(`gemini models not read: ${(e as Error).message}`); }
  };
  if (boss() === 'gemini') void refreshGemini();
  /**
   * A chat pinned to Fable that its process moved to Opus (Fable's own window used up, see
   * provider.ts) goes back to its pin, at the pinned effort, once Fable is seen to have room:
   * checked right before a message goes out, by the reading or the check the auto-pick uses.
   */
  const backToPin = async (sid: string, at: () => { model: string; effort: string | null }, settled: () => boolean, standing: () => Promise<router.FableState>, live: () => void) => {
    if (!router.offPin(prefs.get(sid), at().model)) return;
    const fable = await standing();
    live(); // the check was a wait
    if (!settled()) return;
    const steps = router.returnToPin(prefs.get(sid), at(), fable);
    const tag = `fable-pin ${sid.slice(0, 8)}`;
    if (!steps) { console.log(`${tag}: stays on ${at().model || 'default'}; ${fable.why}`); return; }
    const effort = steps.find((s) => s.what === 'effort');
    const level = effort ? (effort.value ? ` at effort ${effort.value}` : ', at its default effort') : '';
    try {
      for (const s of steps) await setLaunch(sid, s.what, s.value);
      broadcast({ t: 'notice', id: sid, level: 'info', text: `Fable has room again (${fable.why}). This chat is back on Fable${level}.` });
      console.log(`${tag}: back on ${steps.at(-1)!.value}${level}; ${fable.why}`);
    } catch (e) {
      broadcast({ t: 'notice', id: sid, level: 'error', text: `Fable has room again, but the switch back failed: ${(e as Error).message} It is tried again with the next message.` });
      console.log(`${tag}: the switch back failed: ${(e as Error).message}`);
    }
  };
  /** Puts auto-pick's choice in force, says so in the log and keeps it as the chat's note. A switch that fails is only said: the message goes out on what the chat runs. */
  const switchTo = async (sid: string, cur: { model: string; effort: string | null }, d: { model: string; effort: string; why: string }, same: boolean, detail: string) => {
    let note = `${d.model} · ${d.effort}: ${d.why}`;
    try {
      if (!same) await setLaunch(sid, 'model', d.model);
      if (cur.effort !== d.effort) await setLaunch(sid, 'effort', d.effort);
    } catch (e) {
      note = `Auto-pick chose ${d.model} · ${d.effort} but the switch failed: ${(e as Error).message}`;
    }
    console.log(`auto-pick ${sid.slice(0, 8)}: ${cur.model || 'default'}/${cur.effort ?? 'default'} -> ${d.model}/${d.effort}${detail}`);
    prefs.set(sid, { route_note: note });
    catalog.touch(sid);
  };
  /**
   * Auto-pick, inside the session gate right before a message goes out: the judge's model and
   * effort become the session's (see router.ts). Leaves the session alone when the owner picked
   * by hand, Codex stands in there for Claude, it is held by a terminal or busy (a message sent mid-turn joins the running
   * turn), or the judge cannot say. Never holds the message back: it goes out on whatever claude confirmed.
   * A chat Gemini runs stays on Neon and gets only its level picked (router.ts decideGemini), one Codex runs stays on its model and
   * gets only its effort (decideCodex).
   */
  const route = async (sid: string, items: Item[], text: string, pictures: number, live: () => void) => {
    const p = prefs.get(sid), v = catalog.view(sid);
    const gemini = v?.provider === 'gemini', codex = v?.boss === 'codex';
    if ((!gemini && !codex && (v?.provider ?? 'claude') !== 'claude') || v?.where === 'terminal' || text.trim().startsWith('/')) return;
    const settled = () => !engine.runtimes.has(sid) || engine.isSettled(sid);
    if (!settled()) return;
    const at = () => {
      const q = prefs.get(sid), rt = engine.runtimes.get(sid);
      // The process reports the model's id; the launch setting is what says 1M window.
      const model = rt?.model || q?.model || '';
      return { model: /\[1m\]/i.test(q?.model ?? '') && !/\[1m\]/i.test(model) ? `${model}[1m]` : model, effort: rt ? rt.effort : q?.effort ?? null };
    };
    const standing = () => router.fableState(engine.rate, (info, t) => engine.noteRate(info, t));
    // A pin is the owner's: the one thing done for it is to undo the Fable fallback once Fable has room.
    if (p?.route_pin && codex) return;
    if (p?.route_pin) { await backToPin(sid, at, settled, standing, live); return; }
    const judged = config.routerCmd.length > 0;
    if (gemini || codex) {
      const pk = judged ? await router.judge(router.promptFor(items, text, pictures)) : null;
      live(); // the judge was a wait
      if (prefs.get(sid)?.route_pin || !settled()) return;
      // The stored family: the process reports a full id, level included.
      const cur = { model: prefs.get(sid)?.model ?? '', effort: at().effort };
      const d = codex ? router.decideCodex(pk, cur, { text, defaultModel: config.codexModel }) : router.decideGemini(pk, cur, { text });
      await switchTo(sid, cur, d, cur.model === d.model, pk ? ` (rated ${pk.model}/${pk.effort})` : ' (no rating)');
      return;
    }
    if (!judged) return;
    const pk = await router.judge(router.promptFor(items, text, pictures));
    live(); // the judge was a wait
    if (!pk) { prefs.set(sid, { route_note: 'Auto-pick could not decide: sent on the current model.' }); catalog.touch(sid); return; }
    // Fable's standing matters for every pick (ROLE lands them on it), unless nothing may land there.
    const fable = router.fableBarred() ? null : await standing();
    live();
    // Waits are over: the owner may have pinned the chat, or a turn started, meanwhile.
    if (prefs.get(sid)?.route_pin || !settled()) return;
    const rt = engine.runtimes.get(sid), cur = at();
    // Tokens the chat holds by a current reading; 0 only for a chat with nothing in it yet (a branch inherits its parent's).
    const ctx = rt ? (rt.ctx && !rt.ctxStale ? rt.ctx.used : null) : catalog.transcriptPath(sid) || p?.branch_of ? null : 0;
    // Then the ceiling (router.CEILING): the most auto-pick may choose, whatever the message was rated.
    const d = router.cap(router.decide(pk, cur, { text, ctx, fable }), pk);
    await switchTo(sid, cur, d, router.sameModel(cur.model, d.model), `, context ${ctx ?? '?'} tokens (judge said ${pk.model}/${pk.effort}${fable ? `; ${fable.why}` : ''})`);
  };

  async function handle(c: Client, m: any): Promise<object> {
    const id = m.id;
    const gated = <T>(fn: () => Promise<T>) => own.exclusive(id, fn);
    if (m.t === 'ping') return { pong: true }; // a page back from sleep asks whether its line still works (web/src/store.ts)
    // The System health panel: one owed delivery tried now, a worker's retry called off, one crash taken off the list, and a rule sheet rewritten.
    if (m.t === 'healthRetry' || m.t === 'healthCancelRetry' || m.t === 'healthDismiss' || m.t === 'healthRefreshRules') {
      if (m.t === 'healthRefreshRules') {
        const sheet = m.boss === 'codex' ? { name: 'Codex', refresh: rules.codexRules?.refreshRules } : { name: 'Gemini', refresh: rules.refreshRules };
        if (!sheet.refresh) throw new UserError(`${sheet.name} rules refresh is not configured on this server.`);
        try {
          const done = await sheet.refresh();
          broadcast(guideMessage()); // the sheet is there now, whatever the guide said
          return { ...done };
        } catch (e) { throw e instanceof UserError ? e : new UserError(`${sheet.name} rules were not refreshed: ${(e as Error).message}`); }
        finally { scheduleHealth(); }
      }
      const named = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 120;
      if (m.t === 'healthRetry') {
        if ((m.kind !== 'worker_result' && m.kind !== 'heartbeat' && m.kind !== 'worker_retry') || !named(m.key)) throw new UserError('Bad delivery');
        const status = effects.retryNow(m.kind, m.key);
        if (m.kind === 'worker_retry') catalog.touch(m.key);
        scheduleHealth();
        return { status };
      }
      if (m.t === 'healthCancelRetry') {
        if (!validId(m.key)) throw new UserError('Bad retry');
        const status = retrier.cancelRetry(m.key, retrySettle(m.key));
        if (status === 'missing') return { status };
        // It went out just before: stopped as a turn. The stop is on record, so its end starts no other.
        if (status === 'stopping' && engine.runtimes.has(m.key)) await engine.interrupt(m.key).catch(() => {});
        catalog.touch(m.key);
        scheduleHealth();
        return { status };
      }
      if (!named(m.id)) throw new UserError('Bad health item');
      const dismissed = crashes.clear(m.id.replace(/^crash:/, ''));
      if (dismissed) scheduleHealth();
      return { dismissed };
    }
    if (m.t !== 'takeoverAll' && !validId(id)) throw new UserError('Bad session id');
    // Anything beyond looking counts as the owner being active on that session.
    if (!['sub', 'unsub', 'peek', 'unpeek', 'more', 'seen', 'takeoverAll'].includes(m.t)) engine.noteUser(id);
    switch (m.t) {
      case 'sub':
      case 'peek': {
        // peek: a worker in the drawer beside the open chat, watched on its own reference (watch.ts).
        const opened = m.t === 'sub' ? watch.setSub(c, id, catalog) : watch.setPeek(c, id, catalog);
        const conv = await (opened ?? catalog.conv(id));
        const list = conv?.list ?? [];
        // A search hit opens far enough back to show that message, with everything after it.
        // SHORTCUT: the whole stretch from the hit to the end goes out in one reply;
        // page in both directions if that gets slow for long conversations.
        const hit = typeof m.at === 'string' ? list.findIndex((it) => it.key === m.at) : -1;
        const start = Math.max(0, Math.min(list.length - PAGE, hit < 0 ? list.length : hit - 20));
        const rt = engine.runtimes.get(id);
        // Which of the client's unsent message ids are already anywhere in the transcript.
        const check: unknown[] = Array.isArray(m.check) ? m.check.slice(0, 200) : [];
        const arrived = conv ? check.filter((u): u is string => typeof u === 'string' && conv!.has(u)) : [];
        const cut = prefs.get(id)?.branch_at;
        return {
          items: list.slice(start), start, total: list.length, overlay: rt?.overlay ?? null, arrived, found: hit >= 0,
          // A branch: the key of the last item it inherited from its parent (null = none shown, or no transcript yet).
          cut: conv && cut ? conv.cutKey(cut) : null,
          interactions: rt ? [...rt.pending.values()] : [], bg: rt?.bgTasks ?? [],
          commands: rt && rt.provider !== 'claude' ? [] : rt?.slash.length ? rt.slash : engine.lastSlash,
        };
      }
      case 'unsub':
        watch.setSub(c, null, catalog);
        return {};
      case 'unpeek':
        watch.clearPeek(c, catalog);
        return {};
      case 'more': {
        const conv = await catalog.conv(id);
        const before = Math.max(0, Math.min(Number(m.before) || 0, conv?.list.length ?? 0));
        const start = Math.max(0, before - PAGE);
        return { items: conv?.list.slice(start, before) ?? [], start };
      }
      case 'seen':
        if (!catalog.view(id)) return {}; // never create a row for a session that does not exist yet
        prefs.seen(id, Date.now());
        catalog.touch(id);
        return {};
      case 'send':
      case 'new': {
        const text = typeof m.text === 'string' ? m.text.slice(0, 400_000) : '';
        const images: Image[] = (Array.isArray(m.images) ? m.images : []).slice(0, 8).map((im: any) => {
          if (!IMAGE_TYPES.has(im?.media_type) || typeof im.data !== 'string') throw new UserError('Unsupported image');
          if (im.data.length > 7_000_000) throw new UserError('Image over 5 MB');
          return { media_type: im.media_type, data: im.data };
        });
        const attached = (Array.isArray(m.files) ? m.files : []).slice(0, files.MAX_FILES).map((x: any) => {
          const fid = String(x?.id ?? '');
          const f = files.find(filesDir, id, fid) ?? (validId(x?.sid) && x.sid !== id ? files.adopt(filesDir, x.sid, fid, id) : null);
          if (!f) throw new UserError('An attached file is no longer there. Remove it and attach it again.');
          return f;
        });
        if (!text.trim() && !images.length && !attached.length) throw new UserError('Nothing to send');
        // The files go as lines naming where each one is saved (files.ts); the conversation shows them as cards.
        const sent = [text, files.fileNote(attached)].filter(Boolean).join('\n\n');
        // /clear moves the process to a brand-new conversation id; New does the same thing visibly.
        if (/^\/clear\b/.test(text.trim())) throw new UserError('/clear starts a new conversation. Use New instead; this one stays in the list.');
        if (!validId(m.uuid)) throw new UserError('Bad message id');
        if (m.expectedRef !== undefined && !validId(m.expectedRef)) throw new UserError('Bad question id');
        if (origins.get(m.uuid)) throw new UserError('That message id is reserved.'); // one Switchboard sent under: their words never pass as a notice
        // The client picks the session id for a new session, so an uncertain first send can
        // be retried under the same id; creating twice is a no-op.
        let fresh = false;
        if (m.t === 'new' && prefs.get(id)?.created_by !== 'ui') {
          if (catalog.view(id)) throw new UserError('That session id is already in use');
          // The background this session starts with is fixed here, for good: see context.ts.
          const ctx = await context.pick(m.contextId); // a wait
          // Looked up again: during that wait the same new session may have arrived a second
          // time, and the first one in decides what it is (its background above all).
          if (prefs.get(id)?.created_by !== 'ui') {
            const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 120) : null;
            const gid = m.groupId && groups.get(String(m.groupId)) ? String(m.groupId) : null;
            const by = bossFor(boss(), m.boss, canPickBoss(c.via, m.contextId), called(text)); // who runs this chat, for good
            if (by === 'codex' && m.mode === 'auto') throw new UserError(crew.NO_CODEX_AUTO);
            // Named in its words, by a page that did not know that and filled in the other boss's model: their own default, Auto, which
            // takes no level along. A model that is their own was picked for them, and is kept with its level.
            const his = m.model === 'auto' || (by === 'gemini' ? geminiFamily(m.model) !== null : by === 'codex' ? codexModel(m.model) !== null : (MODELS as readonly string[]).includes(m.model));
            const model = by !== boss() && by !== m.boss && !his ? 'auto' : m.model;
            // Left to auto-pick: asked for, or nothing picked where auto-pick runs.
            const auto = model === 'auto' || (!model && !m.effort && config.routerCmd.length > 0);
            prefs.set(id, {
              created_by: 'ui', created_at: Date.now(), cwd: config.defaultCwd, name, group_id: gid, seen_at: Date.now(),
              group_by: m.groupId && gid ? 'owner' : null, // picked on New session = their own choice
              // Auto (per message) leaves model and effort to auto-pick; anything chosen here pins them.
              // Under Gemini the pick is one of its families and levels; anything else (a Claude name from an older page or another app) means its default.
              // Under Codex a model is any name Codex may know; Claude's and Gemini's never count as one.
              ...(by === 'gemini' ? auto ? { model: router.NEON, effort: null, route_pin: 0 } : { model: geminiFamily(model), effort: GEMINI_EFFORTS.includes(m.effort) ? m.effort : null, route_pin: 1 }
                : by === 'codex' ? auto ? { model: null, effort: null, route_pin: 0 } : { ...codexPick(model, m.effort), route_pin: 1 }
                : model === 'auto' ? { model: null, effort: null, route_pin: 0 } : { model: pick(MODELS, model, 'model'), effort: pick(EFFORTS, m.effort, 'effort'), route_pin: 1 }),
              perm_mode: pick(MODES, m.mode, 'permission mode'),
              context_id: ctx?.id ?? null, context_name: ctx?.name ?? null,
              // Started from a saved setup (crew.ts): its extra instruction stays with the chat.
              setup_prompt: (typeof m.setupId === 'string' && crew.setups.list().find((s) => s.id === m.setupId && s.boss === by)?.prompt) || null,
            });
            // Made under Gemini as boss, or called by its name: this chat is Gemini's for good (engine.ts launch reads this record).
            if (by === 'gemini') atomicJson(statePath(config.dataDir, id), { provider: 'gemini' });
            // Codex's says who the boss is too: a record with the provider alone is a Claude chat Codex stands in on.
            if (by === 'codex') atomicJson(statePath(config.dataDir, id), { provider: 'codex', boss: 'codex' });
            catalog.addDir(projectDirFor(config.defaultCwd));
            catalog.touch(id);
            fresh = true;
          }
        }
        try {
          // One gate per session for the whole send, so a move to or from a terminal can
          // never interleave with it.
          return await gated(async () => {
            // A new chat's page hears who runs it, as recorded: the switch may have moved since it asked.
            const runs = m.t === 'new' ? { boss: sessionBoss(readProviderState(config.dataDir, id)) } : {};
            return { ...await sendInto(id, { uuid: m.uuid, text: sent, images }, m.expectedRef ? { ref: m.expectedRef } : undefined), ...runs };
          });
        } catch (e) {
          // A new session that definitely never started is tucked away under Archived.
          if (fresh && !(e instanceof UserError && e.ambiguous) && !engine.runtimes.has(id) && !catalog.transcriptPath(id)) {
            prefs.set(id, { archived: 1 });
            catalog.touch(id);
          }
          throw e;
        }
      }
      case 'branch': {
        // A new session that starts knowing everything said in this one up to a point (now, or one
        // of Claude's replies), then goes its own way. Claude copies the history when the branch's
        // first message is sent (--fork-session, see startOpts); this session is never touched.
        if (!validId(m.newId)) throw new UserError('Bad session id');
        const v = catalog.view(id);
        if (!v || !catalog.transcriptPath(id)) throw new UserError('Nothing to branch from yet.');
        const conv = await catalog.conv(id);
        const fromNow = typeof m.at !== 'string';
        if (fromNow) {
          // From now cuts at the settled end. The final entries of the last turn can reach disk just
          // after Claude reports idle, so read them in first; but only for an already settled session,
          // and reject if another turn ran meanwhile, so the end is never one reply stale.
          const settled = () => { const s = catalog.view(id)?.status; return s === 'idle' || s === 'closed'; };
          if (!settled()) throw new UserError('Let it finish first, then branch.');
          const gen = engine.runtimes.get(id)?.turnGen;
          await catalog.refresh(id);
          if (!settled() || engine.runtimes.get(id)?.turnGen !== gen) throw new UserError('Let it finish first, then branch.');
        }
        // Everything below runs with no await between, so a send that slipped in shows above as a busy
        // status or a changed turn, and never races the end, the cut or the id check.
        if (catalog.view(m.newId) || prefs.get(m.newId)) throw new UserError('That session id is already in use');
        const at = fromNow ? conv?.endCut() : m.at.split(':')[0];
        if (!at || !validId(at) || !conv?.cutOk(at, !fromNow)) throw new UserError('Cannot branch there: that message is no longer one of Claude\'s replies in the conversation, or a call around it is still open.');
        const p = prefs.get(id);
        const now = Date.now();
        // Made archived, then restored as the edit on record, so undoing it tucks the branch away
        // (the parent is untouched, and transcripts are Claude's files).
        prefs.set(m.newId, {
          created_by: 'ui', created_at: now, seen_at: now, cwd: v.cwd, group_id: v.groupId, archived: 1,
          model: p?.model ?? null, effort: p?.effort ?? null, perm_mode: storedMode(p?.perm_mode),
          context_id: p?.context_id ?? null, context_name: p?.context_name ?? null, branch_of: id, branch_at: at, route_pin: p?.route_pin ?? null,
          setup_prompt: p?.setup_prompt ?? null,
        });
        // A branch of a Gemini or Codex chat is that boss's too: its own record (never the parent's session with the tool), so it does not start on Claude.
        if (v.provider === 'gemini') atomicJson(statePath(config.dataDir, m.newId), { provider: 'gemini' });
        if (v.boss === 'codex') atomicJson(statePath(config.dataDir, m.newId), { provider: 'codex', boss: 'codex' });
        const token = mutate(`Branched from “${v.title}”`, [['prefs', m.newId, ['archived']]], () => prefs.set(m.newId, { archived: 0 }));
        catalog.addDir(projectDirFor(v.cwd));
        catalog.touch(m.newId);
        return { undo: token };
      }
      case 'interrupt': {
        const rt = engine.runtimes.get(id);
        if (!rt && crew.retries.get(id)?.state !== 'waiting') { await engine.interrupt(id); return {}; } // refused there, with nothing put on record
        const cancelled = retrier.cancelStopped(id, retrySettle(id));
        if (!cancelled || (rt && (rt.turn || rt.inFlight > 0 || rt.userCids.size > 0))) await engine.interrupt(id);
        return {};
      }
      case 'retryClaude':
        await gated(async () => {
          if (engine.runtimes.has(id)) await engine.control(id, { subtype: 'switchboard_retry_claude' });
          else {
            const state = readProviderState(config.dataDir, id);
            if (!isCodexFallback(state)) throw new UserError('Codex does not stand in for Claude in this chat, so there is nothing to switch back.');
            state.retryAt = 0; atomicJson(statePath(config.dataDir, id), state);
          }
          catalog.touch(id);
        });
        return {};
      case 'stop':
        await gated(async () => {
          const ran = engine.runtimes.has(id), report = ran ? settler.onStopping(id) : null; // told with the end of its process (onExit). First: when it cannot be put on record, nothing is stopped
          try { retrier.cancelStopped(id, retrySettle(id)); } catch (e) { report?.(null); throw e; } // else the retry would start it again
          const r = crew.retries.get(id);
          const tasks = working(engine.runtimes.get(id)?.bgTasks).map(crew.taskLabel);
          // One that has not gone was asked to all the same.
          try { await engine.stop(id); } catch (e) { report?.({ turn: true, tasks: { requested: tasks, failed: [] } }); throw e; }
          // One under way ended with the process. Without one here, what came of it is in the transcript.
          if (ran) retrier.onStopped(id, retrySettle(id)); else if (r) await recoverRetry(id, r);
        });
        return {};
      case 'takeover': {
        await own.takeover(id, () => startOpts(id), catalog.view(id)?.bgTasks ?? 0, m.force === true);
        return {};
      }
      case 'takeoverAll': {
        // Every terminal session that is idle and has nothing running in the background.
        const taken: string[] = [];
        const skipped: { id: string; title: string; why: string }[] = [];
        for (const v of catalog.list().filter((x) => x.where === 'terminal' && !x.archived && (!config.takeoverScope || x.cwd.startsWith(config.takeoverScope)))) {
          if (v.status !== 'idle') { skipped.push({ id: v.id, title: v.title, why: v.status === 'busy' ? 'working' : 'needs an answer' }); continue; }
          if (v.bgTasks) { skipped.push({ id: v.id, title: v.title, why: `${v.bgTasks} background task${v.bgTasks > 1 ? 's' : ''} running` }); continue; }
          try {
            await own.takeover(v.id, () => startOpts(v.id), 0, false);
            taken.push(v.id);
          } catch (e: any) {
            skipped.push({ id: v.id, title: v.title, why: e.message });
          }
        }
        return { taken, skipped };
      }
      case 'respond': {
        const r = m.response;
        const ok = r && ((r.behavior === 'allow' && r.updatedInput && typeof r.updatedInput === 'object')
          || (r.behavior === 'deny' && typeof r.message === 'string'));
        if (!ok || typeof m.requestId !== 'string') throw new UserError('Bad answer');
        await engine.respond(id, m.requestId, r.behavior === 'allow' ? { behavior: 'allow', updatedInput: r.updatedInput } : { behavior: 'deny', message: r.message.slice(0, 4000) });
        return {};
      }
      // Model, effort and permission mode: stored for the next launch, and applied to the
      // running process first. Stored only once claude confirms, so the two never disagree.
      case 'model': {
        const codex = catalog.view(id)?.boss === 'codex';
        if (!codex && catalog.view(id)?.provider === 'codex') throw new UserError('Claude model settings return when the chat switches back to Claude.');
        const gem = catalog.view(id)?.provider === 'gemini';
        const model = gem ? geminiFamily(m.model) : codex ? crew.pickCodexModel(m.model) : pick(MODELS, m.model, 'model');
        if (codex) codexPick(model, prefs.get(id)?.effort); // refused when the effort it runs at is not one the model has
        if (gem) {
          if (!model) throw new UserError(`Unknown model: ${String(m.model).slice(0, 40)}`);
          const f = famOf(model); const lvl = prefs.get(id)?.effort;
          if (f?.efforts.length && lvl && !f.efforts.includes(lvl)) throw new UserError(`${f.name} has no ${lvl} level. Set the effort to one it has first: ${f.efforts.join(', ')}.`);
        }
        // A pick by hand is the owner's: auto-pick leaves this session alone from now on.
        await gated(async () => { await setLaunch(id, 'model', model); prefs.set(id, { route_pin: 1 }); });
        catalog.touch(id);
        return {};
      }
      case 'effort': {
        const codex = catalog.view(id)?.boss === 'codex';
        if (!codex && catalog.view(id)?.provider === 'codex') throw new UserError('Claude effort settings return when the chat switches back to Claude.');
        const gem = catalog.view(id)?.provider === 'gemini';
        const effort = codex ? codexPick(prefs.get(id)?.model, m.effort).effort : pick(gem ? GEMINI_EFFORTS : EFFORTS, m.effort, 'effort');
        const f = gem ? famOf(prefs.get(id)?.model) : undefined;
        if (f && effort && !f.efforts.includes(effort)) throw new UserError(f.efforts.length ? `${f.name} has no ${effort} level.` : `${f.name} has no thinking levels.`);
        await gated(async () => { await setLaunch(id, 'effort', effort); prefs.set(id, { route_pin: 1 }); });
        catalog.touch(id);
        return {};
      }
      case 'autoroute':
        if (!catalog.view(id)) throw new UserError('No such session');
        prefs.set(id, { route_pin: m.on ? 0 : 1 });
        catalog.touch(id);
        return {};
      case 'mode': {
        // Plan mode is a live toggle only: claude leaves it by itself once a plan is approved.
        const codex = catalog.view(id)?.boss === 'codex';
        if (codex && m.mode === 'plan') throw new UserError('Codex has no plan mode. Ask it for a plan in a message, or use manual permissions.');
        if (codex && m.mode === 'auto') throw new UserError(crew.NO_CODEX_AUTO);
        if (m.mode === 'plan') {
          await gated(() => engine.control(id, { subtype: 'set_permission_mode', mode: 'plan' }));
          return {};
        }
        const mode = pick(MODES, m.mode, 'permission mode') ?? DEFAULT_MODE;
        await gated(async () => {
          const save = () => { prefs.set(id, { perm_mode: mode === DEFAULT_MODE ? null : mode }); catalog.touch(id); };
          if (engine.runtimes.has(id)) await engine.control(id, { subtype: 'set_permission_mode', mode: mode === 'manual' ? 'default' : mode }, save);
          save();
        });
        catalog.touch(id);
        return {};
      }
      case 'heartbeat':
        // The owner cancels a chat's heartbeat from its header. Setting one is the boss's tool (crewCall).
        if (!catalog.view(id)) throw new UserError('No such session');
        await gated(async () => endBeat(id));
        return {};
      case 'autocompact':
        if (!catalog.view(id)) throw new UserError('No such session');
        prefs.set(id, { no_compact: m.on === false ? 1 : null });
        catalog.touch(id);
        return {};
      case 'stopTask': {
        if (typeof m.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.taskId)) throw new UserError('Bad task id');
        const task = working(engine.runtimes.get(id)?.bgTasks).find((x) => x.task_id === m.taskId);
        const report = task ? settler.onTaskStopping(id, task.task_id, crew.taskLabel(task)) : null;
        try { await engine.control(id, { subtype: 'stop_task', task_id: m.taskId }); report?.(false); }
        catch (e) { report?.(!(e instanceof UnconfirmedError || (e instanceof UserError && e.ambiguous))); throw e; } // no answer is no refusal: it may still stop
        return {};
      }
      case 'terminal': {
        if (fs.existsSync(journalPath(config.dataDir, id))) throw new UserError('Continue this mixed-provider conversation here so its full handoff history is preserved.');
        const v = catalog.view(id);
        // The cut (--resume-session-at) exists in headless mode only: a branch opens in a terminal once it has a transcript of its own.
        if (prefs.get(id)?.branch_of && !catalog.transcriptPath(id)) throw new UserError('Send one message here first; then it can open in a terminal.');
        await own.openInTerminal(id, v?.cwd ?? config.defaultCwd, () => launchOf(id), () => extraFor(id, false));
        return {};
      }
    }
    throw new UserError(`Unknown action ${m.t}`);
  }

  // Drop dead sockets (a computer asleep closes none).
  const pingTimer = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }, 30_000).unref();

  /** Everything that starts work by itself. */
  const stopTimers = () => {
    for (const t of [crewTimer, buildWatch, pingTimer]) clearInterval(t);
    settler.dispose();
    effects.stop();
  };
  server.on('close', () => { closing = true; stopTimers(); endHealth(); });
  const end = async (timeoutMs: number) => {
    const until = Date.now() + timeoutMs;
    closing = true;
    stopTimers();
    const closed = new Promise<void>((done) => server.close(() => done()));
    for (const c of clients) c.ws.close(1001, 'restarting');
    server.closeIdleConnections();
    // A page that does not answer the goodbye (its computer asleep) is not waited for.
    const goodbye = setTimeout(() => { for (const c of clients) c.ws.terminate(); }, Math.min(1000, timeoutMs));
    if (!await effects.drain(timeoutMs)) console.error('shutdown: some deliveries did not finish in time; they are looked at again at the next start');
    endHealth();
    // Same for a connection that hangs, once the time is up; then the wait ends whatever happens.
    const force = setTimeout(() => { for (const c of clients) c.ws.terminate(); server.closeAllConnections(); }, Math.max(0, until - Date.now()));
    let giveUp: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((done) => { giveUp = setTimeout(done, Math.max(0, until - Date.now()) + 500); })]);
    for (const t of [goodbye, force, giveUp]) clearTimeout(t);
  };
  let ended: Promise<void> | null = null;
  const shutdown = (timeoutMs = 5000) => (ended ??= end(timeoutMs));

  crew.migrateSettledDues(effects);
  settler.restore();
  retrier.restore();
  relayOpen();
  effects.start();
  server.listen(config.port, config.bind, () => console.log(`switchboard on http://localhost:${config.port}`));
  return Object.assign(server, { shutdown });
}
