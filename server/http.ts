// HTTP + WebSocket front door. Every session runs with --dangerously-skip-permissions, so
// this is a remote shell: loopback bind only, a Host allowlist (DNS rebinding), an exact
// Origin match on every write and on the socket upgrade (CSRF), no CORS.
// Three ways in:
//   local   direct loopback request for localhost:PORT, no proxy headers: the box itself.
//   public  the Cloudflare tunnel hostname: nothing but the sign-in page without a passkey
//           session; open sockets die the moment their session ends.
//   tailnet tailscale serve, owner's Tailscale login required (off unless configured).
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
import { atomicJson, codexModel, codexModelEfforts, isBoss, isCodexFallback, readProviderState, sessionBoss, statePath, journalPath, CODEX_DEFAULT_MODEL, CODEX_EFFORTS, CODEX_MODELS, GEMINI_MODELS, GEMINI_EFFORTS, type Boss, type ProviderState } from './provider-state.ts';
import type { Prefs } from './db.ts';
import { prefs, groups, voiceGroup, mutate, undo, authDb, pushDb, meta, origins, tx } from './db.ts';
import * as auth from './auth.ts';
import QRCode from 'qrcode';
import { UserError, UnconfirmedError, ConfirmError, validId, branchNote, working, type Engine, type ExitInfo, type Extra, type Image, type Interaction, type Runtime, type StartOpts } from './engine.ts';
import { called } from '../web/src/called.ts';
import { answer, openQuestion } from './answer.ts';
import { MODES, EFFORTS, MODELS, DEFAULT_MODE, LOCKED, bossFor, canPickBoss, pick, storedMode, type Launch } from './launch.ts';
import type { Catalog, SessionView } from './catalog.ts';
import { IMAGE_TYPES, type Item, type MessageOrigin } from './transcript.ts';
import type { Ownership } from './ownership.ts';
import { search, pending as searchPending } from './search.ts';
import * as push from './push.ts';
import * as context from './context.ts';
import * as inbox from './inbox.ts';
import * as usage from './usage.ts';
import * as fleet from './fleet.ts';
import * as router from './router.ts';
import * as files from './files.ts';
import * as voice from './voice.ts';
import * as afterspeech from './afterspeech.ts';
import * as crew from './crew.ts';
import { Effects, Later } from './effects.ts';
import { defaultRulesSources, previewCodexRules, previewGeminiRules, type RulesPreview } from './gemini-rules.ts';
import { isRunnable } from './platform.ts';
import { resolveGuidePaths } from './guide.ts';
import { WORKER_POLICY, WORKER_TOOLS } from './worker-policy.ts';
import { HealthBoard, CrashTracker, buildHealthSnapshot, healthSignature, nextHealthExpiry, type HealthEntry, type HealthSnapshot } from './health.ts';
import * as watch from './watch.ts';
import { VoiceElevation, clearPasscode, lockedUntil, passcodeRev, setPasscode, status as passcodeStatus, verifyPasscode } from './voice-passcode.ts';
import { Readable } from 'node:stream';

/** Where the owner's files live, as they stand now. Paths of this computer: never for a locked phone. */
const currentGuide = () => resolveGuidePaths({
  repoRoot: path.resolve(import.meta.dirname, '..'), claudeMd: defaultRulesSources().claudeMd, geminiRules: config.geminiRules, codexRules: config.codexRules, policyResolver: config.policyResolver,
  dataDir: config.dataDir, workerModel: config.workerModel, workerEffort: config.workerEffort,
});
/** The Codex models a chat may be set to, each with the reasoning efforts it takes: the known ones, and the one the settings name. */
const codexModels = () => [...new Set([...CODEX_MODELS, ...(config.codexModel ? [config.codexModel] : [])])].map((id) => ({ id, efforts: codexModelEfforts(id) }));
const guideMessage = () => ({ t: 'guide', guide: currentGuide(), defaultCwd: config.defaultCwd });

type Via = 'local' | 'public' | 'tailnet';
type Gate = { ok: true; origin: string; via: Via; ip: string } | { ok: false; code: number; why: string };

const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'tailscale-user-login', 'tailscale-user-name'];

function gate(req: http.IncomingMessage): Gate {
  const h = req.headers;
  const host = String(h.host ?? '').toLowerCase();
  // The public hostname is the least trusted way in: a passkey session decides, so it does not
  // matter who sent the request (the tunnel, or a local process faking the Host header).
  if (config.publicHost && host === config.publicHost) {
    return { ok: true, origin: config.publicOrigin, via: 'public', ip: String(h['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '?') };
  }
  const tailHost = config.tailnetHost ? (config.tailnetPort === 443 ? config.tailnetHost : `${config.tailnetHost}:${config.tailnetPort}`) : '';
  if (tailHost && (host === tailHost || 'tailscale-user-login' in h)) {
    if (!config.owner) return { ok: false, code: 403, why: 'tailnet access is not enabled' };
    if (h['tailscale-user-login'] !== config.owner) return { ok: false, code: 403, why: 'not the owner' };
    return { ok: true, origin: `https://${tailHost}`, via: 'tailnet', ip: 'tailnet' };
  }
  // Only direct loopback requests are the box itself; anything proxied for another host is refused.
  if (PROXY_HEADERS.some((k) => k in h)) return { ok: false, code: 403, why: 'proxied request for an unknown host' };
  const local = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];
  if (!local.includes(host)) return { ok: false, code: 421, why: 'unknown host' };
  return { ok: true, origin: `http://${host}`, via: 'local', ip: 'local' };
}

// Public pages reachable without a session: the sign-in page, what an install prompt needs, and the licenses of what these pages are built from.
const PUBLIC_FILES = new Set(['/auth/', '/auth/index.html', '/auth/auth.js', '/auth/webauthn.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/icon-talk-192.png', '/manifest.webmanifest', '/THIRD-PARTY-LICENSES.txt']);

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8',
};

// Over the public hostname nothing may be cached by Cloudflare or anyone else, and nothing indexed.
const PUBLIC_HEADERS: Record<string, string> = { 'Cache-Control': 'no-store', 'Strict-Transport-Security': 'max-age=31536000', 'X-Robots-Tag': 'noindex, nofollow' };

// The one place response headers are decided: every reply, whatever its route or status, carries
// them. Anything not known to be the box itself or the tailnet is treated as public.
const headersFor = (g: Gate): Record<string, string> =>
  g.ok && g.via !== 'public' ? SECURITY_HEADERS : { ...SECURITY_HEADERS, ...PUBLIC_HEADERS };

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
  if (rel === '/auth' || rel === '/auth/') rel = '/auth/index.html';
  else if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.resolve(config.webDist, `.${rel}`);
  if (!file.startsWith(config.webDist + path.sep) || !fs.existsSync(file)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  const immutable = rel.startsWith('/assets/');
  // Over the public hostname the no-store set for the whole request stays.
  if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', immutable ? 'private, max-age=31536000, immutable' : 'no-cache');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const filesDir = path.join(config.dataDir, 'files');

// subAt: when this client last opened or looked at its chat (the desk key talks into the one looked at last).
// peek: the worker open in the drawer beside that chat. physLocked: this page says its phone is locked. locked, voiceUntil: how it
// was last told it stands, locked or not, a spoken passcode counted in (syncPages). What is allowed is asked of clientLocked alone.
// healthSig: the health reading it was sent last, so it hears only of changes to what it shows.
type Client = watch.Watcher & { ws: WebSocket; physLocked: boolean; voiceUntil: number | null; subAt?: number; healthSig?: string; alive: boolean; via: Via; auth: auth.AuthSession | null };
const PAGE = 300;
const HEALTH_MS = 150; // changes this close together go out as one health reading
const MAX_TIMER = 2 ** 31 - 1;
const PROMPT_MS = 90_000; // how long they have to say the passcode a locked chat asked for
const RESUME_WAIT_MS = 5000; // how long what they asked waits, once they said it, for the reply that asked them to end
/** What a worker is held to, as a page shows it (worker-policy.ts). No tool servers: --strict-mcp-config with none named. */
const SANDBOX = { version: WORKER_POLICY, tools: [...WORKER_TOOLS], mcpServers: 0 };

/** What a chat is told it can and cannot do while it answers the locked phone. */
export const LOCKED_NOTE = 'The owner\'s phone is locked, so this turn is limited: you can talk, and use the few tools you were given for a locked phone. ' +
  'You cannot run commands, read files, search or reach other work. For anything else, call the request_unlock tool when you have one: the owner is asked for their voice passcode, and you do it once they have said it. Without that tool, or when no passcode is set, tell them in one short sentence to unlock the phone and ask again.';
/** What a locked phone may ask of a chat: to look at it and to talk. Stopping has a rule of its own (handle). */
const LOCKED_OK = new Set(['sub', 'unsub', 'unpeek', 'more', 'seen', 'new', 'send']);
/** An answer to a question that is not the chat's open one any more (`expectedRef`). Nothing was sent. */
class AnsweredError extends UserError {
  alreadyAnswered = true;
  constructor() { super('That question was already answered.'); }
}
const LOCKED_CHANGE = 'Unlock your phone to change that.';
/** Its plain requests that write: talking (speech to text, a reply read out), and this device's alerts, which its page puts back under the
 *  current sign-in at every connect. The background link and the sign-in have doors of their own. Everything else waits for the unlock (api). */
const LOCKED_POSTS = /^\/api\/(voice\/(transcribe|speak|route|ended)|push\/subscribe)$/;
/** The rest, as the refusal names it: "Unlock your phone to ...". */
const LOCKED_NO: Record<string, string> = { peek: 'open a worker', branch: 'branch a chat', terminal: 'open a terminal', takeover: 'take over a chat', takeoverAll: 'take over chats', mode: 'change permissions',
  model: 'change the model', effort: 'change the effort', autoroute: 'change auto-pick', autocompact: 'change auto-compact', retryClaude: 'try Claude again', respond: 'answer this', heartbeat: 'end the heartbeat', stopTask: 'stop a task' };

/** What Codex cannot do for a locked phone, as each refusal says it. */
const NO_LOCKED_CODEX = 'Codex cannot be held to a locked phone\'s limits. Unlock your phone, or switch to Claude or Gemini.';
/** Why a locked phone may not write in this chat now: Codex would answer, its own or standing in for Claude. Null when it may. */
const lockedCodex = (st: ProviderState): string | null => (sessionBoss(st) === 'codex' ? NO_LOCKED_CODEX
  : isCodexFallback(st) && (st.retryAt ?? Infinity) > Date.now() ? 'Codex runs this chat until Claude\'s limit resets, and it cannot be held to a locked phone\'s limits. Unlock your phone to use it, or start a new chat.' : null);
type SheetHooks = { syncRules?: () => void; refreshRules?: () => { bytes: number; sum: string } | Promise<{ bytes: number; sum: string }>; previewRules?: () => RulesPreview };
/** The Gemini rule sheet's hooks (gemini-rules.ts rulesMonitor): look at it again, rewrite it, and show it beside its sources. codexRules: the same for Codex's sheet. retryHealth: the board's line for workers tried again (crew.ts WorkerRetrier); without one the server claims its own. */
export type RulesHooks = SheetHooks & { codexRules?: SheetHooks; retryHealth?: HealthEntry };

/** `shutdown`: ends the server in order. Nothing new is taken on, what is under way gets up to `timeoutMs`, and what does not finish stays on record for the next start. */
export function startServer(catalog: Catalog, engine: Engine, own: Ownership, passedEffects?: Effects, health: HealthBoard = new HealthBoard(), rules: RulesHooks = {}): http.Server & { shutdown(timeoutMs?: number): Promise<void> } {
  const effects = passedEffects ?? new Effects(undefined, health);
  const clients = new Set<Client>();
  let closing = false;
  const polls = new Set<http.ServerResponse>(); // requests held open on purpose (the phone's link): ended first at a shutdown
  /** The master switch: who runs every chat made from now on. Until it is first flipped, whoever SB_DEFAULT_BOSS names, else Claude. */
  const boss = (): Boss => { const b = meta.get('boss'); return isBoss(b) ? b : config.defaultBoss; };
  router.followBoss(boss);
  /** Who runs a chat, for the desktop talk keys; null when its state file cannot be read, so a damaged one never fails the key. */
  const chatBoss = (id: string): Boss | null => {
    try {
      const st = readProviderState(config.dataDir, id);
      return st && typeof st === 'object' ? sessionBoss(st) : null;
    } catch { return null; }
  };
  const broadcast = (msg: object, only?: (c: Client) => boolean) => {
    const s = JSON.stringify(msg);
    const now = Date.now();
    for (const c of clients) {
      if (c.ws.readyState !== WebSocket.OPEN || (only && !only(c))) continue;
      if (c.auth && c.auth.expiresAt <= now) { c.ws.close(4401, 'signed out'); continue; }
      c.ws.send(s);
    }
  };
  const groupList = () => groups.all().map((g) => ({ id: g.id, name: g.name, sort: g.sort, n: g.n }));

  // Sign-ins whose phone is locked. Kept apart from the sockets: a phone that drops its line is still locked, for its next
  // socket and for its plain requests, until it says otherwise. While one is in here, every open socket of it is locked too.
  const lockedAuth = new Set<string>();
  // Those of them open for a while by the spoken passcode (voice-passcode.ts). The phone itself is still locked then.
  const elevation = new VoiceElevation();
  const physicallyLocked = (c: Client) => c.physLocked || (!!c.auth && lockedAuth.has(c.auth.id));
  const clientLocked = (c: Client) => physicallyLocked(c) && !(c.auth && elevation.isActive(c.auth.id));

  // ---- A locked chat asks for the passcode, and goes on by itself once they have said it ----
  /** The message each locked chat is answering, by the sign-in that sent it. `ambiguous`: others were queued with it, so nobody can say which one a tool call is for. */
  const activeLockedTurns = new Map<string, { uuid: string; authId: string; text: string; at: number; ambiguous: boolean }>();
  /** The passcode a sign-in is asked for, one at a time, with the request it is for. `resuming`: they said it, and that request is on its way. */
  type PasscodePrompt = { id: string; sid: string; authId: string; originUuid: string; text: string; reason: string; expiresAt: number; resuming: boolean; timer: NodeJS.Timeout;
    resumed?: Promise<Resumed> }; // resumed: how that went, also for the same passcode said twice
  type Resumed = { voiceUntil: number | null; resumed: boolean; sid?: string; resumeUuid?: string; resumeError?: string; resumeUnknown?: true };
  const pendingPrompts = new Map<string, PasscodePrompt>();
  /** As its pages hear of it: never what they had asked. */
  const publicPrompt = (p: PasscodePrompt | undefined) => (p ? { id: p.id, sid: p.sid, reason: p.reason, expiresAt: p.expiresAt } : null);
  const pushPrompt = (authId: string) => broadcast({ t: 'passcodePrompt', prompt: publicPrompt(pendingPrompts.get(authId)) }, (c) => c.auth?.id === authId);
  /** `id`: only that one, not one asked for since. */
  const clearPrompt = (authId: string, id?: string) => {
    const p = pendingPrompts.get(authId);
    if (!p || (id !== undefined && p.id !== id)) return;
    clearTimeout(p.timer);
    pendingPrompts.delete(authId);
    pushPrompt(authId);
  };
  /** What this chat asked the passcode for was stopped, or its process is gone. One they have said it for goes on: its locked process makes way for that. */
  const dropPromptsOf = (sid: string) => { for (const p of [...pendingPrompts.values()]) if (p.sid === sid && !p.resuming) clearPrompt(p.authId, p.id); };
  const clearPrompts = () => { for (const a of [...pendingPrompts.keys()]) clearPrompt(a); };
  /** A turn runs, a message waits for one, or (no connection right now) neither can be seen. */
  const atWork = (rt: Runtime) => rt.turn || rt.inFlight > 0 || rt.userCids.size > 0 || rt.conn === null;
  /** Waits for this chat's process to finish what it is at, `ms` at most. False when it had not by then. */
  const quietWithin = (sid: string, ms: number) => new Promise<boolean>((done) => {
    const quiet = () => { const rt = engine.runtimes.get(sid); return !rt || !atWork(rt); };
    if (quiet()) { done(true); return; }
    const events = ['turn', 'exit', 'state']; // state: also a turn that ends without a word of whose it was
    const end = (ok: boolean) => { clearTimeout(timer); for (const e of events) engine.off(e, look); done(ok); };
    const look = (id: string) => { if (id === sid && quiet()) end(true); };
    const timer = setTimeout(() => end(false), ms);
    for (const e of events) engine.on(e, look);
  });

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
    // Whichever message it answered: one still queued behind it cannot be told apart, so it asks for nothing, nor does a call of this one that comes late.
    const rt = activeLockedTurns.get(id)?.ambiguous ? engine.runtimes.get(id) : null;
    if (rt) rt.lockedToken = null;
    activeLockedTurns.delete(id);
    crewTurn(id, t);
  });
  engine.on('turnStart', (id: string) => crewSafe(id, () => settler.onTurnStart(id)));
  engine.on('bg', (id: string, tasks: unknown) => crewSafe(id, () => settler.onBgChanged(id, tasks)));
  engine.on('interactions', (id: string, list: Interaction[]) => crewSafe(id, () => crewInteractions(id, list)));
  engine.on('fable_limit', (at: number, error: string) => router.noteLimit(at, error));

  // ---- The health board, pushed to every page that is not on a locked phone ----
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
    if ([...clients].some((c) => c.ws.readyState === WebSocket.OPEN && !clientLocked(c) && c.healthSig !== undefined && c.healthSig !== h.sig)) scheduleHealth();
    return h;
  };
  /** The reading as it is now, to one page (its first, or the one after its phone was unlocked). */
  const healthFor = (c: Client): HealthSnapshot => { const { snap, sig } = healthSnap(); c.healthSig = sig; return snap; };
  /** Something changed: a fixed moment later every page that shows an older reading gets the new one. Never put off by more changes. */
  const scheduleHealth = () => {
    if (closing || healthTimer) return;
    healthTimer = setTimeout(() => {
      healthTimer = null;
      if (closing || ![...clients].some((c) => !clientLocked(c))) return; // nobody to tell: a page that comes gets its own reading
      try {
        const { snap, sig } = takeHealth();
        broadcast({ t: 'health', health: snap }, (c) => { if (clientLocked(c) || c.healthSig === sig) return false; c.healthSig = sig; return true; });
      } catch (e) { console.error(`health: ${(e as Error).message}`); }
    }, HEALTH_MS).unref();
  };
  const onExit = (id: string, info: ExitInfo) => {
    activeLockedTurns.delete(id);
    dropPromptsOf(id);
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
  /** Is this sign-in held to a locked phone's limits? Its page says so on its socket; its other requests carry only the sign-in. */
  const isLockedAuth = (id: string | undefined) => !!id && lockedAuth.has(id) && !elevation.isActive(id);
  /** Tells these pages how they stand now, where that changed. One that locks is told so at once; one that was locked gets the unlock, the workers' limits, the guide, the list and the health as they are now. */
  const syncPages = (pages: Client[]) => {
    const opened: Client[] = [];
    for (const x of pages) {
      const on = clientLocked(x), voiceUntil = on ? null : elevation.until(x.auth?.id), was = x.locked;
      if (on === was && voiceUntil === x.voiceUntil) continue;
      watch.setLocked(x, on, catalog);
      x.voiceUntil = voiceUntil;
      if (on) x.healthSig = undefined;
      x.ws.send(JSON.stringify({ t: 'lock', on, voiceUntil }));
      if (was && !on) opened.push(x);
    }
    if (!opened.length) return;
    const sessions = remember(catalog.list()), guide = JSON.stringify(guideMessage());
    for (const x of opened) {
      x.ws.send(JSON.stringify({ t: 'policy', workerPolicy: SANDBOX }));
      x.ws.send(guide);
      x.ws.send(JSON.stringify({ t: 'sessions', sessions }));
      x.ws.send(JSON.stringify({ t: 'health', health: healthFor(x) }));
    }
  };
  /** The same for every page of a sign-in. */
  const syncAuth = (authId: string) => syncPages([...clients].filter((x) => x.auth?.id === authId));
  /** Passcodes being checked, each with its sign-in. One taken out before its answer opens nothing. */
  const checking = new Map<symbol, string>();
  const endVoice = (authId: string): boolean => {
    clearPrompt(authId);
    for (const [k, a] of checking) if (a === authId) checking.delete(k);
    return elevation.revoke(authId);
  };
  /** A phone said it is locked, or no longer: that goes for its sign-in, so for every page of it. Either way what the passcode opened is over. */
  const setAuthLocked = (id: string, on: boolean) => {
    if (on) lockedAuth.add(id); else lockedAuth.delete(id);
    endVoice(id);
    for (const x of clients) if (x.auth?.id === id) x.physLocked = on;
    syncAuth(id);
  };
  /** The passcode was set, changed or cleared, here or by the command (looked at with the web build): what the last one opened is locked again. */
  let passcodeNow = passcodeRev();
  const syncPasscode = () => {
    if (passcodeRev() === passcodeNow) return;
    passcodeNow = passcodeRev();
    checking.clear();
    clearPrompts();
    for (const id of elevation.revokeAll()) syncAuth(id);
    broadcast({ t: 'voicePasscode', configured: passcodeStatus().configured });
  };

  // ---- REST: metadata edits, each returns an undo token ----
  async function api(req: http.IncomingMessage, res: http.ServerResponse, g: Extract<Gate, { ok: true }>) {
    const url = new URL(req.url ?? '/', 'http://x');
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    if (parts[1] === 'link') {
      // The phone app's background link (inbox.ts): signed in from outside only, like the app itself.
      if (g.via !== 'public') return send(res, 403, { error: 'Only the phone app' });
      if (req.method === 'GET' && parts.length === 2) {
        let cancel = () => {};
        polls.add(res);
        res.on('close', () => { polls.delete(res); cancel(); });
        const started = performance.now();
        const got = await inbox.linkWait(50_000, (c) => { cancel = c; }, req.headers['x-switchboard-link-caps']);
        if (res.destroyed) { if (!res.headersSent) inbox.linkRequeue(got); return; }  // once an answer is on its way, never again
        const now = Date.now(), heldMs = Math.max(0, Math.round(performance.now() - started));
        // heldMs: the phone tells from it how much of ttlMs was spent on the way (LinkPolicy.deadline).
        return send(res, 200, { heldMs, asks: got.map(({ op, kind, args, deadline }) => ({ op, kind, args, ttlMs: deadline - now })) });
      }
      if (req.method === 'POST' && parts[2] === 'answer' && parts.length === 3) {
        if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
        inbox.linkAnswer(await readJson(req, 1 << 20));
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    }
    if (parts[1] === 'inbox') {
      // The phone's messages, read and answered by Claude on this box (a command of the owner's own). Never from outside.
      if (g.via !== 'local') return send(res, 403, { error: 'Only from this computer' });
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, inbox.list());
      if (req.method === 'POST' && parts.length === 3) {
        // Same page check as every other write: a page on another local port must not text or call as the owner.
        if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
        const b = await readJson(req, 16 << 10);
        if (parts[2] === 'refresh') return send(res, 200, await inbox.refreshMessages());
        if (parts[2] === 'reply') return send(res, 200, await inbox.reply(b.id, b.text));
        if (parts[2] === 'contacts') return send(res, 200, await inbox.contacts(b.name));
        if (parts[2] === 'send') return send(res, 200, await inbox.send(b.channel, b.number, b.text));
        if (parts[2] === 'instagram') return send(res, 200, await inbox.instagram(b.text));
        if (parts[2] === 'call') return send(res, 200, await inbox.call(b.number));
        if (parts[2] === 'alarm') return send(res, 200, await inbox.alarm(b.times));
        if (parts[2] === 'timer') return send(res, 200, await inbox.timer(b.seconds));
        if (parts[2] === 'agenda') return send(res, 200, await inbox.agenda());
        if (parts[2] === 'texts') return send(res, 200, await inbox.texts(b.number, b.days));
        if (parts[2] === 'recent') return send(res, 200, await inbox.recent(b.hours, b.limit));
        if (parts[2] === 'alarmvolume') return send(res, 200, await inbox.alarmVolume(b.percent));
        if (parts[2] === 'status') return send(res, 200, await inbox.phoneStatus());
        if (parts[2] === 'setting') return send(res, 200, await inbox.phoneSetting(b.key, b.value));
        if (parts[2] === 'navigate') return send(res, 200, await inbox.navigate(b.destination, b.mode));
        if (parts[2] === 'open') return send(res, 200, await inbox.openApp(b.name));
        if (parts[2] === 'notifications') return send(res, 200, await inbox.notifications(b.limit));
      }
      return send(res, 404, { error: 'not found' });
    }
    // A chat answering the locked phone was asked for something that needs the unlock (scripts/unlock-mcp.mjs request_unlock): the owner
    // is asked for the passcode, and the message it is answering goes on once they have said it. Its token stands in for a page's origin,
    // and says which process asks: it is no good any more once a call of another turn could come in under it (engine.ts Runtime.lockedToken).
    if (req.method === 'POST' && parts[1] === 'locked' && parts[2] === 'request-unlock' && parts.length === 3) {
      if (g.via !== 'local') return send(res, 403, { error: 'Only from this computer' });
      const b = await readJson(req, 16 << 10), sid = b?.sid, reason = typeof b?.reason === 'string' ? b.reason.trim() : '';
      const rt = validId(sid) && engine.lockedTokenOk(sid, b.token) ? engine.runtimes.get(sid) : undefined;
      if (!rt) return send(res, 403, { error: 'This call does not come from a chat on this hub.' });
      if (!reason || reason.length > 160 || /[\x00-\x1f\x7f]/.test(b.reason)) return send(res, 400, { error: 'Bad reason' });
      const no = (message: string) => send(res, 200, { armed: false, message });
      rt.sawUnlockTool = true;
      syncPasscode();
      if (!passcodeStatus().configured) return no('No voice passcode is set yet. Tell the owner in one short sentence to unlock their phone and ask again.');
      const turn = activeLockedTurns.get(sid);
      if (closing || !turn) return no('No active locked request to unlock for. Ask the owner to repeat their request.');
      if (turn.ambiguous) return no('Multiple locked messages were queued together. Tell the owner to unlock their phone and ask again.');
      if (!lockedAuth.has(turn.authId) || elevation.isActive(turn.authId)) return no('Phone is already unlocked.');
      const id = crypto.randomUUID(), { authId } = turn;
      clearTimeout(pendingPrompts.get(authId)?.timer);
      const timer = setTimeout(() => { if (!pendingPrompts.get(authId)?.resuming) clearPrompt(authId, id); }, PROMPT_MS).unref();
      pendingPrompts.set(authId, { id, sid, authId, originUuid: turn.uuid, text: turn.text, reason, expiresAt: Date.now() + PROMPT_MS, resuming: false, timer });
      pushPrompt(authId);
      return send(res, 200, { armed: true, message: 'Passcode prompt armed. Ask the owner in one short sentence to say their passcode (no prefix needed) and tell them you will handle it as soon as they do.' });
    }
    if (req.method === 'GET' && parts[1] === 'state') return send(res, 200, { sessions: catalog.list(), groups: groupList(), rate: engine.rate });
    /** Does this request come from a locked phone? Its sign-in says so, or the request itself. */
    const fromLocked = () => (g.via === 'public' && isLockedAuth(auth.sessionFrom(req.headers.cookie)?.id)) || url.searchParams.get('locked') === '1';
    /** The same for the phone itself, also while the spoken passcode has it open: that never changes the passcode. */
    const isPhysicallyLockedReq = () => {
      const id = g.via === 'public' ? auth.sessionFrom(req.headers.cookie)?.id : undefined;
      return (!!id && (lockedAuth.has(id) || elevation.isActive(id))) || url.searchParams.get('locked') === '1';
    };
    if (req.method === 'GET' && parts[1] === 'health' && parts.length === 2) {
      // It names chats, so a locked phone does not get it here either.
      if (fromLocked()) return send(res, 403, { error: 'Unlock your phone to view system health.' });
      return send(res, 200, healthSnap().snap);
    }
    if (req.method === 'GET' && parts[1] === 'rules' && parts[2] === 'preview' && parts.length === 3) {
      if (fromLocked()) return send(res, 403, { error: 'Unlock your phone to view rules.' });
      // ?boss=codex: that sheet; Gemini's when it does not say.
      const which = url.searchParams.get('boss') ?? 'gemini';
      if (which !== 'gemini' && which !== 'codex') return send(res, 400, { error: 'boss must be gemini or codex' });
      if (which === 'codex') return send(res, 200, rules.codexRules?.previewRules ? rules.codexRules.previewRules() : previewCodexRules(config.codexRules));
      return send(res, 200, rules.previewRules ? rules.previewRules() : previewGeminiRules(config.geminiRules));
    }
    if (req.method === 'GET' && parts[1] === 'devices') return send(res, 200, { publicOrigin: config.publicOrigin, devices: authDb.devices(), via: g.via });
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
      return send(res, 200, { byModel, others, phone: inbox.use() });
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
    if (req.method === 'GET' && parts[1] === 'voice' && parts[2] === 'viewing' && parts.length === 3) {
      // The chat open on this computer's own screen (a local client, not the phone), most recently
      // opened or looked at: a push-to-talk key on the computer sends into it.
      // `boss`: who runs that chat, null when none is open, it does not exist yet or that cannot be read. `master`: who runs a new one.
      if (g.via !== 'local') return send(res, 403, { error: 'This computer only' });
      let best: Client | null = null;
      for (const c of clients) if (c.via === 'local' && c.sub && (!best || (c.subAt ?? 0) > (best.subAt ?? 0))) best = c;
      const v = best?.sub ? catalog.view(best.sub) : null;
      return send(res, 200, { id: best?.sub ?? null, name: v?.name ?? v?.title ?? null, boss: best?.sub && v ? chatBoss(best.sub) : null, master: boss() });
    }
    if (req.method === 'GET' && parts[1] === 'voice-passcode' && parts.length === 2) return send(res, 200, passcodeStatus());
    if (req.method === 'GET' && parts[1] === 'swear' && parts.length === 2) return send(res, 200, { on: swearOn(), available: hasPersona() });
    if (req.method === 'GET' && parts[1] === 'boss' && parts.length === 2) return send(res, 200, { boss: boss() });
    if (req.method === 'GET' && parts[1] === 'setups' && parts.length === 2) return send(res, 200, { setups: crew.setups.list() });
    if (req.method === 'GET' && parts[1] === 'voice' && parts.length === 2) {
      return send(res, 200, { available: voice.available(), voices: voice.VOICES, voice: voice.DEFAULT_VOICE });
    }
    if (req.method === 'GET' && parts[1] === 'voice' && parts[2] === 'audio' && parts.length === 4) {
      // Speech asked for a moment ago by POST /api/voice/speak: single use, streamed as it is made.
      const p = voice.take(parts[3]);
      if (!p) return send(res, 404, { error: 'not found' });
      const stop = new AbortController();
      res.on('close', () => stop.abort());
      try {
        const body = await voice.speech(p.text, p.voice, stop.signal);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
        await pipeline(Readable.fromWeb(body as any), res).catch(() => {});
      } catch (e: any) {
        if (!res.headersSent) send(res, 502, { error: e instanceof voice.VoiceError ? e.message : 'Text to speech failed.' });
        else res.destroy();
      }
      return;
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
    /** A locked phone changes nothing here. Refused with the rest of the body let go by, so the answer arrives. */
    const lockedOut = () => {
      if (LOCKED_POSTS.test(`/${parts.join('/')}`) || !(parts[1] === 'voice-passcode' ? isPhysicallyLockedReq() : fromLocked())) return false;
      send(res, 403, { error: LOCKED_CHANGE }, { Connection: 'close' });
      req.resume();
      return true;
    };
    if (lockedOut()) return;
    if (parts[1] === 'sessions' && parts[3] === 'files' && parts.length === 4) {
      // One attached file, the raw body: saved before the message is sent (a new session's id is
      // chosen by the page, so this works before the session exists).
      if (!validId(parts[2])) return send(res, 400, { error: 'Bad session id' });
      // Its body can take a while: a device removed, or a phone locked, meanwhile leaves no file.
      const still = () => {
        if (g.via === 'public' && !auth.sessionFrom(req.headers.cookie)) throw new files.FileError('Sign in first', 401);
        if (fromLocked()) throw new files.FileError(LOCKED_CHANGE, 403);
      };
      try {
        const f = await files.save(filesDir, parts[2], url.searchParams.get('name') ?? '', Number(req.headers['content-length'] ?? -1), req, still);
        return send(res, 200, { ok: true, file: { id: f.id, name: f.name, size: f.size } });
      } catch (e: any) {
        if (e instanceof files.FileError) { send(res, e.status, { error: e.message }, { Connection: 'close' }); req.resume(); return; }
        throw e;
      }
    }
    if (parts[1] === 'voice' && parts[2] === 'transcribe' && parts.length === 3) {
      // One recording, the raw body (a phone's MediaRecorder: webm/opus or mp4).
      const type = String(req.headers['content-type'] ?? '');
      if (!/^audio\//.test(type)) return send(res, 400, { error: 'Not audio' });
      const audio = await readRaw(req, 10 << 20);
      if (g.via === 'public' && !auth.sessionFrom(req.headers.cookie)) return send(res, 401, { error: 'Sign in first' });
      if (!audio.length) return send(res, 400, { error: 'Nothing was recorded' });
      try { return send(res, 200, { text: await voice.transcribe(audio, type) }); } catch (e: any) {
        if (e instanceof voice.VoiceError) return send(res, 502, { error: e.message });
        throw e;
      }
    }
    const body = await readJson(req);
    // The body arrived after a wait: a device removed meanwhile must not get its edit in.
    if (g.via === 'public' && !auth.sessionFrom(req.headers.cookie)) return send(res, 401, { error: 'Sign in first' });
    if (lockedOut()) return; // nor one from a phone locked meanwhile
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
    // The spoken passcode. Whatever a change of it finds open by voice is locked again (syncPasscode).
    if (parts[1] === 'voice-passcode' && parts.length === 2) {
      if (body?.clear === true) clearPasscode();
      else {
        // Hashing is a wait too.
        const signedOut = () => g.via === 'public' && !auth.sessionFrom(req.headers.cookie);
        try { await setPasscode(body?.phrase, body?.ttlMin, () => { if (signedOut() || isPhysicallyLockedReq()) throw new UserError(LOCKED_CHANGE); }); }
        catch (e) {
          if (signedOut()) return send(res, 401, { error: 'Sign in first' });
          if (lockedOut()) return;
          throw e;
        }
      }
      syncPasscode();
      return send(res, 200, { ok: true, ...passcodeStatus() });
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
    if (parts[1] === 'voice' && parts[2] === 'speak' && parts.length === 3) {
      if (!voice.available()) throw new UserError('Voice is not set up on this computer.');
      const text = voice.speakable(String(body.text ?? '').slice(0, 20_000));
      if (!text) throw new UserError('Nothing to read out');
      const sid = typeof body.sid === 'string' && validId(body.sid) ? body.sid : null;
      // A reply from a chat Gemini or Codex runs is read in that boss's own voice, when it has one; every other one in the voice picked on the page.
      const id = voice.queue(text, (sid && voice.ownVoice(chatBoss(sid))) || body.voice);
      // a routine armed for this chat goes once this reply has been heard (afterspeech.ts)
      afterspeech.claim(id, sid);
      return send(res, 200, { ok: true, id });
    }
    if (parts[1] === 'voice' && parts[2] === 'route' && parts.length === 3) {
      // Push-to-talk keys ask who their words are for before they send them: words that open with a boss's name
      // go to a chat of that boss, and one breath can call both. `here`: the chat open on that computer.
      // `to`: the chat a part goes to, null for a new one. `who`: who answers it: claude, gemini or codex.
      const here = typeof body.here === 'string' && validId(body.here) && catalog.view(body.here) ? body.here : null;
      const open = here ? chatBoss(here) : null;
      // `last`: the chat of each boss those keys last sent to. A part for a boss who does not run the open chat goes back
      // there while it is still its own and not archived; else it starts a new one (to: null).
      const known = (b: Boss) => {
        const id = body.last?.[b], v = typeof id === 'string' && validId(id) ? catalog.view(id) : null;
        return v && !v.archived && chatBoss(id) === b ? (id as string) : null;
      };
      return send(res, 200, { parts: voice.spokenPlan(String(body.text ?? '').slice(0, 20_000), open, boss()).map(({ here: stay, ...p }) => ({ ...p, to: stay ? here : p.boss ? known(p.boss) : null })) });
    }
    if (parts[1] === 'voice' && parts[2] === 'ended' && parts.length === 3) {
      // The page finished or stopped playing a reply: whatever waited on it goes now.
      return send(res, 200, { ok: true, fired: typeof body.id === 'string' && afterspeech.ended(body.id) });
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
          // They may wait for another answer, the chat's gate and its process: what let them in is asked again right before the letter goes.
          const signedOut = () => g.via === 'public' && !auth.sessionFrom(req.headers.cookie);
          const still = () => {
            if (closing) throw new UserError('Restarting. Try again in a moment.');
            if (signedOut()) throw new UserError('Sign in first');
            if (fromLocked()) throw new UserError(LOCKED_CHANGE);
          };
          const authId = g.via === 'public' ? auth.sessionFrom(req.headers.cookie)?.id : undefined;
          let r: { ok: boolean; text: string; alreadyAnswered?: boolean; uncertain?: boolean };
          try {
            r = await answer(id, ref, letter, uuid, {
              stateDir: path.join(config.dataDir, 'answers'),
              file: () => transcriptOf(id),
              view: () => catalog.view(id),
              send: async (sending) => {
                try {
                  await own.exclusive(id, async () => { still(); await sendInto(id, { uuid, text: letter, images: [] }, false, still, authId, { ref, sending }); });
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
          return send(res, signedOut() ? 401 : fromLocked() ? 403 : 400, r);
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
    if (parts[1] === 'devices') {
      // Adding a device only from the box itself; removing one from anywhere signed in.
      if (parts[2] === 'pair') {
        if (g.via !== 'local') throw new UserError('New devices can only be added from the computer.');
        if (!config.publicOrigin) throw new UserError('Public access is not configured.');
        const p = auth.createPairing();
        const qr = await QRCode.toString(p.url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
        return send(res, 200, { ok: true, ...p, qr });
      }
      if (parts[3] === 'remove' && typeof parts[2] === 'string') {
        authDb.revokeCredential(parts[2]);
        closeSockets((a) => a.credentialId === parts[2]);
        return send(res, 200, { ok: true });
      }
    }
    if (parts[1] === 'push') {
      // Alerts with the app closed, switched on and off per device. Whose sign-in a
      // subscription belongs to comes from the request itself, never from its body.
      const session = g.via === 'public' ? auth.sessionFrom(req.headers.cookie) : null;
      if (parts[2] === 'subscribe') {
        const s = push.checkSub(body);
        pushDb.put(s.endpoint, s.p256dh, s.auth, session?.id ?? null, String(req.headers['user-agent'] ?? '').slice(0, 200));
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'unsubscribe') {
        pushDb.remove(String(body.endpoint ?? ''));
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'test') return send(res, 200, { ok: true, status: await push.testAlert(String(body.endpoint ?? '')) });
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

  // ---- passkey sign-in (public hostname only) ----
  async function signIn(req: http.IncomingMessage, res: http.ServerResponse, g: Extract<Gate, { ok: true }>, path_: string) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
    if (path_ === '/auth/api/logout') {
      // Never throttled, and the session's open sockets close with it.
      const sid = auth.signOut(req.headers.cookie);
      if (sid) { closeSockets((a) => a.id === sid); pushDb.removeForSession(sid); }
      return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(null) });
    }
    if (auth.limited(g.ip)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes.' });
    const body = await readJson(req, 64 << 10);
    const client = { ip: g.ip, ua: String(req.headers['user-agent'] ?? '') };
    // One journal line per sign-in step (never codes or tokens), so failures can be traced.
    const step = path_.replace('/auth/api/', '');
    res.on('finish', () => console.log(`auth ${step} ${res.statusCode} from ${g.ip} (${client.ua.slice(0, 60)})`));
    const signedIn = (token: string) => send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token) });
    switch (path_) {
      case '/auth/api/login/options': return send(res, 200, await auth.loginOptions());
      case '/auth/api/login/verify': return signedIn(await auth.loginVerify(body.ceremony, body.response, client));
      case '/auth/api/pair/options': return send(res, 200, await auth.pairOptions(body.code));
      case '/auth/api/pair/verify': {
        const token = await auth.pairVerify(body.ceremony, body.response, String(body.name ?? ''), client);
        // Every pairing is visible everywhere: an unexpected one stands out.
        const name = String(body.name ?? 'A device').slice(0, 60);
        console.log(`paired new device "${name}" from ${g.ip}`);
        broadcast({ t: 'notice', level: 'info', text: `New device paired: ${name}. Remove it under Phone and other devices if that was not you.` });
        return signedIn(token);
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = http.createServer(async (req, res) => {
    const g = gate(req);
    for (const [k, v] of Object.entries(headersFor(g))) res.setHeader(k, v);
    if (!g.ok) { res.writeHead(g.code); res.end(g.why); return; }
    if (closing) { send(res, 503, { error: 'Restarting. Try again in a moment.' }, { Connection: 'close' }); return; }
    const pub = g.via === 'public';
    let pathname: string;
    try { pathname = new URL(req.url ?? '/', 'http://x').pathname; } catch { res.writeHead(400); res.end('bad request'); return; }
    try {
      if (pub && pathname.startsWith('/auth/api/')) return await signIn(req, res, g, pathname);
      // Lets the Android app use this site's passkeys (Credential Manager reads it, signed in or not).
      if (pub && pathname === '/.well-known/assetlinks.json' && config.androidCertSha256 && (req.method === 'GET' || req.method === 'HEAD')) {
        return send(res, 200, [{ relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'], target: { namespace: 'android_app', package_name: config.androidPackage, sha256_cert_fingerprints: [config.androidCertSha256] } }]);
      }
      if (pub && !auth.sessionFrom(req.headers.cookie)) {
        // No session: only the sign-in page and install assets.
        if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_FILES.has(pathname === '/auth' ? '/auth/' : pathname)) return serveStatic(req, res);
        if (req.method === 'GET' && !pathname.startsWith('/api/') && (!path.extname(pathname) || pathname.endsWith('.html'))) {
          res.writeHead(302, { Location: `/auth/?next=${encodeURIComponent(pathname)}` });
          res.end();
          return;
        }
        return send(res, 401, { error: 'Sign in first' });
      }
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

  /** Close every public socket whose session matches (device removed, signed out, expired). */
  function closeSockets(match: (a: auth.AuthSession) => boolean) {
    for (const c of clients) if (c.auth && match(c.auth)) c.ws.close(4401, 'signed out');
    for (const id of lockedAuth) if (!auth.stillValid({ id, credentialId: '', expiresAt: 0 })) { lockedAuth.delete(id); endVoice(id); } // a sign-in that ended opens nothing any more
  }
  const authTimer = setInterval(() => closeSockets((a) => !auth.stillValid(a)), 60_000).unref();

  // The web build on disk: sent with hello, and to every open page when a new one lands (web/src/reload.ts).
  // Read again on every hello too, so a page that connects inside the 10s window is never told the old one.
  let currentBuild = readBuild(config.webDist);
  const syncBuild = () => {
    const next = readBuild(config.webDist);
    if (next && next !== currentBuild) { currentBuild = next; broadcast({ t: 'build', build: currentBuild }); }
  };
  const buildWatch = setInterval(() => { syncBuild(); syncPasscode(); }, 10_000).unref();

  // ---- WebSocket: live list, conversations, session actions ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 << 20, perMessageDeflate: { threshold: 1024 } }); // the chat list is over 1 MB and goes to phones
  // A malformed handshake (bad key or version) would get the library's own bare reply; with
  // a listener it is ours to answer.
  wss.on('wsClientError', (_e, socket, req) => refuse(socket, gate(req), '400 Bad Request'));
  server.on('upgrade', (req, socket, head) => {
    const g = gate(req);
    if (closing) { refuse(socket, g, '503 Service Unavailable'); return; }
    const session = g.ok && g.via === 'public' ? auth.sessionFrom(req.headers.cookie) : null;
    let url: URL | null = null;
    try { url = new URL(req.url ?? '/', 'http://x'); } catch { /* refused below */ }
    if (!g.ok || req.headers.origin !== g.origin || url?.pathname !== '/ws' || (g.via === 'public' && !session)) {
      refuse(socket, g, '403 Forbidden');
      return;
    }
    // ?locked=1: the phone app's page, its phone locked (web/src/store.ts connect), so not even hello carries what a locked phone may not have.
    const locked = url.searchParams.get('locked') === '1';
    wss.handleUpgrade(req, socket, head, (ws) => onClient(ws, g.via, session, locked));
  });

  function onClient(ws: WebSocket, via: Via, session: auth.AuthSession | null, locked: boolean) {
    if (session && locked) setAuthLocked(session.id, true);
    const c: Client = { ws, sub: null, peek: null, physLocked: locked || (!!session && lockedAuth.has(session.id)), locked: false, voiceUntil: elevation.until(session?.id), alive: true, via, auth: session };
    c.locked = clientLocked(c);
    syncBuild(); // before this page joins: the others hear of a new build, and its hello carries the one on disk now
    clients.add(c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('close', () => { clients.delete(c); inbox.gone(c); watch.dropAll(c, catalog); });
    const list = remember(catalog.list());
    ws.send(JSON.stringify({ t: 'hello', locked: clientLocked(c), voicePasscode: passcodeStatus().configured, voiceUntil: c.voiceUntil, passcodePrompt: c.auth ? publicPrompt(pendingPrompts.get(c.auth.id)) : null, health: clientLocked(c) ? null : healthFor(c), workerPolicy: clientLocked(c) ? null : SANDBOX, sessions: list, groups: groupList(), rate: engine.rate, defaultCwd: clientLocked(c) ? '' : config.defaultCwd, guide: clientLocked(c) ? null : currentGuide(), via, publicOrigin: config.publicOrigin, pushKey: push.publicKey, compact: { pct: config.compactPct, tokens: config.compactTokens, quietMin: config.compactQuietMs / 60_000 }, router: config.routerCmd.length > 0, boss: boss(), names: { claude: config.claudeName, gemini: config.geminiName, codex: config.codexName, heard: { claude: config.claudeHeard, gemini: config.geminiHeard, codex: config.codexHeard } }, setups: crew.setups.list(), gemini: crew.gemini.families(), codexModels: codexModels(), build: currentBuild }));
    ws.on('message', async (data) => {
      if (closing) return; // unanswered: the page asks again, under the same ids, once it is back
      // A signed-in socket is only as good as its session, checked on every command.
      if (c.auth && !auth.stillValid(c.auth)) { ws.close(4401, 'signed out'); return; }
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

  /** The locked note plus the owner's routines (config.lockedRoutines, without its header); just the note when there are none. */
  const lockedNote = (): string => {
    let routines = '';
    try { routines = fs.readFileSync(config.lockedRoutines, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim().slice(0, 9000); } catch { /* none */ }
    return routines ? `${LOCKED_NOTE}\n\n${routines}` : LOCKED_NOTE;
  };
  /** Launch settings for a session (null = default), as stored; `runLocked`: with the locked phone's limits, whatever mode it has stored. */
  const launchOf = (sid: string, runLocked = false): Launch => {
    const p = prefs.get(sid);
    return { model: p?.model ?? null, effort: p?.effort ?? null, mode: runLocked ? LOCKED : storedMode(p?.perm_mode), ...(p?.worker_of ? { worker: true } : {}) };
  };
  /** How to start this session here: folder, name to hand to Claude, and its launch settings. `swapped`: what swapRuntime said. */
  const startOpts = (sid: string, runLocked = false, swapped = false): StartOpts => {
    const v = catalog.view(sid);
    const p = prefs.get(sid);
    const has = !!catalog.transcriptPath(sid);
    return {
      resume: has, cwd: v?.cwd ?? p?.cwd ?? config.defaultCwd,
      name: p?.name && p.name !== v?.claudeTitle ? p.name : null, launch: launchOf(sid, runLocked),
      // A branch with no transcript yet starts as a copy of its parent; again, should the
      // process have died before the copy was written.
      fork: !has && p?.branch_of && p.branch_at ? { from: p.branch_of, at: p.branch_at } : null,
      extra: () => extraFor(sid, !has, runLocked, swapped),
    };
  };
  /**
   * Every note a launch gives Claude, as one: what a branch is, then the background pointer. One for the locked phone gets that
   * note alone: no client background, no setup's instruction, none of their environment. `swapped`: the chat's last process had
   * those limits, and this one does not.
   */
  const extraFor = async (sid: string, forking: boolean, runLocked = false, swapped = false): Promise<Extra> => {
    if (runLocked) return { note: lockedNote(), env: {} };
    const x = await context.launchExtra(sid);
    const parent = prefs.get(sid)?.branch_of;
    const claude = sessionBoss(readProviderState(config.dataDir, sid)) === 'claude';
    // Claude resumes with the locked note in its history; Gemini had it in a session of its own (provider.ts startGemini).
    const unlocked = swapped && claude ? 'The phone is now unlocked; full tools are available again.' : null;
    // A saved setup's extra instruction: here for a Claude-run chat; one Gemini or Codex runs gets it after its rule sheet (engine.ts launch).
    const setup = prefs.get(sid)?.setup_prompt && claude ? crew.setupNote(prefs.get(sid)!.setup_prompt!) : null;
    return { note: [unlocked, parent ? branchNote(parent, forking) : null, setup, x.note].filter(Boolean).join('\n\n') || null, env: x.env };
  };
  /**
   * Inside the session gate, before a message goes out: a process that does not run the way the message needs (with the locked
   * phone's limits, or without) is stopped, and the send starts one that does. So is one from before shims said which it is.
   * Refused while it is at work, whichever way: a phone never ends what the desk started, nor the desk what the phone did.
   * True when a locked one made way for an unlocked one.
   */
  const swapRuntime = async (sid: string, runLocked: boolean): Promise<boolean> => {
    const rt = engine.runtimes.get(sid);
    if (!rt) return false;
    if (rt.locked === runLocked) {
      // One that may not ask for the unlock any more makes way for one that may. At work, it takes the message in as ever, and asks for nothing.
      if (runLocked && rt.lockedToken === null && !atWork(rt) && !rt.bgTasks.length) await engine.stop(sid);
      return false;
    }
    // No connection right now: what it is doing cannot be seen.
    if (atWork(rt)) throw new UserError('That chat is busy right now. Wait for the current reply to finish and send again.');
    // They are part of the process and would end with it.
    if (rt.bgTasks.length) throw new UserError(`That chat still has background tasks running, and ${runLocked ? 'answering a locked phone' : 'continuing it'} would stop them. Wait for them to finish and send again.`);
    await engine.stop(sid);
    return rt.locked === true && !runLocked;
  };
  /** The same for a message the hub sends by itself, which always runs unlocked. A process that does not say how it runs is left as it is. */
  const swapForHub = async (sid: string) => engine.runtimes.get(sid)?.locked === true && swapRuntime(sid, false);
  /** The file a chat is read from: the hub's own record of one another provider has answered in is the whole chat, else Claude's transcript. */
  const transcriptOf = (id: string): string | null => { const journal = journalPath(config.dataDir, id); return fs.existsSync(journal) ? journal : catalog.transcriptPath(id); };
  /**
   * Inside the session gate: a message of the owner's goes into this chat, with the locked phone's limits or without, in a
   * process that runs that way. `still` throws once they may no longer send it so; asked again after every wait. `authId`: their sign-in.
   * `answers`: it answers the question in transcript entry `ref`, and goes only while that is the chat's open one; `sending` is
   * called right before it goes.
   */
  const sendInto = async (id: string, msg: { uuid: string; text: string; images: Image[] }, runLocked: boolean, still: () => void, authId?: string, answers?: { ref: string; sending?: () => void }): Promise<{ duplicate?: true }> => {
    // Read from the file itself, the one the catalog goes by. A message just sent may not be in it yet: then the chat is at work.
    const open = () => {
      if (!answers) return;
      const rt = engine.runtimes.get(id);
      if (rt && atWork(rt)) throw new UserError('That chat is working right now. Try again when it stops.');
      const file = transcriptOf(id);
      if (!file || openQuestion(file)?.ref !== answers.ref) throw new AnsweredError();
    };
    const sendCheck = () => {
      still();
      const rt = engine.runtimes.get(id);
      if (rt && rt.locked !== runLocked) throw new UserError('Chat runtime lock state changed. Send again.');
    };
    const conv = catalog.transcriptPath(id) ? await catalog.conv(id) : null;
    still(); // reading the transcript was a wait
    if (conv?.has(msg.uuid)) return { duplicate: true }; // a retry that already arrived
    open(); // before a process is stopped or started for it
    const st = readProviderState(config.dataDir, id);
    const no = runLocked ? lockedCodex(st) : null;
    if (no) throw new UserError(no);
    if (!runLocked && prefs.get(id)?.perm_mode === LOCKED) { prefs.set(id, { perm_mode: null }); catalog.touch(id); } // from before locking was the phone's
    const swapped = await swapRuntime(id, runLocked);
    sendCheck(); // stopping it was a wait
    await route(id, conv?.list ?? [], msg.text, msg.images.length, sendCheck);
    sendCheck(); // switching the model was a wait
    // Right before it is written, its process up: from then on this is the message a locked chat is answering, unless it is not alone.
    const goes = () => {
      sendCheck();
      open();
      answers?.sending?.();
      if (!runLocked) return;
      const had = activeLockedTurns.get(id), rt = engine.runtimes.get(id);
      if (had) had.ambiguous = true;
      else if (authId) activeLockedTurns.set(id, { uuid: msg.uuid, authId, text: msg.text, at: Date.now(), ambiguous: !rt || atWork(rt) });
    };
    const say = () => engine.send(id, msg, startOpts(id, runLocked, swapped), goes);
    // To a worker that waits to be tried again: this message takes over. A command (/compact) does none of the work.
    try { await (msg.text.trim().startsWith('/') ? say() : retrier.handOffToFollowUp(id, msg.uuid, retrySettle(id), say)); }
    catch (e) {
      if (!(e instanceof UserError && e.ambiguous) && activeLockedTurns.get(id)?.uuid === msg.uuid) activeLockedTurns.delete(id); // it never got there
      throw e;
    }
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
    const swapped = await swapForHub(id);
    origins.put({ uuid, session_id: id, kind: origin.kind, source_session: origin.sourceSession ?? null, task_id: origin.taskId ?? null });
    await retrier.handOffToFollowUp(id, uuid, retrySettle(id), () => engine.send(id, { uuid, text, images: [] }, startOpts(id, false, swapped)));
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
          workers: [{ who: 'claude', does: 'Writes code and nothing else, unless its task explicitly asks for a read-only review. Its model and effort come from the hub\'s own settings, never from a setup.', ...coder }],
          also: `Astra is not a worker chat: reach it through the codex tools (codex_review, codex_run, codex_second_opinion).${claude ? '' : ` Without Claude, write the code yourself or with your own subagents. Reviews, plan checks and fact checks go to Astra, or, with no Codex either, to: node ${FRESH_REVIEW} --provider gemini`}`,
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
        // A worker could run commands, so never from a process with the locked phone's limits (it is given no boss tools either,
        // engine.ts), nor from one not known to be without them.
        const limits = engine.runtimes.get(sid)?.locked;
        if (limits !== false) throw new UserError(limits ? 'A chat answering the locked phone cannot start workers.' : 'This chat\'s process does not say whether it runs with the locked phone\'s limits, so it cannot start workers. The next message the owner sends here starts one that does.');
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
      if (engine.runtimes.get(p.parent)?.locked && (isBusy(p.parent) || engine.runtimes.get(p.parent)!.conn === null)) throw new Later('Answering the locked phone');
      const swapped = await swapForHub(p.parent);
      if ((await freshConv(p.parent))?.has(p.nid) || !told(p.parent) || !stillAsked(p)) return;
      origins.put({ uuid: p.nid, session_id: p.parent, kind: 'worker_result', source_session: p.worker || null, task_id: p.taskId });
      // Starting the parent can take a while: a question is looked at once more right before the note goes.
      const check = p.requestId ? () => { if (!told(p.parent) || !stillAsked(p)) throw new AttentionStale(); } : undefined;
      try { await engine.send(p.parent, { uuid: p.nid, text: p.notice, images: [] }, startOpts(p.parent, false, swapped), check); }
      catch (e) { if (!(e instanceof AttentionStale)) throw e; }
    });
  }, { limit: () => 4, retry: [2_000, 60_000], group: (p) => p.parent });
  /** One beat, into a quiet chat. It is dropped when its heartbeat was cleared, set anew (rev) or ran out while it waited. */
  effects.handle('heartbeat', async (p) => {
    await own.exclusive(p.sid, async () => {
      if ((await freshConv(p.sid))?.has(p.uuid)) { crew.heartbeats.postpone(p.sid, p.rev, Date.now()); return; }
      const swapped = quiet(p.sid) && await swapForHub(p.sid);
      const hb = crew.heartbeats.get(p.sid); // read after the wait: from here to the send there is none
      if (!told(p.sid) || !hb || (hb.rev ?? '') !== p.rev || Date.now() >= p.until) return;
      if (!quiet(p.sid)) throw new Later('Session is busy');
      origins.put({ uuid: p.uuid, session_id: p.sid, kind: 'heartbeat' });
      await engine.send(p.sid, { uuid: p.uuid, text: p.text, images: [] }, startOpts(p.sid, false, swapped));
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
      const swapped = await swapForHub(p.worker);
      if (!mine()) return; // stopping it was a wait
      origins.put({ uuid: p.attemptUuid, session_id: p.worker, kind: 'worker_assignment', source_session: p.parent, task_id: r.taskUuids[0] });
      // Marked right before it is written: whoever stops the worker from then on stops a turn, not a retry that waits.
      const check = () => { if (!mine()) throw new RetryStale(); retrier.markInFlight(p.worker, p.rev); };
      try { await engine.send(p.worker, { uuid: p.attemptUuid, text: p.text, images: [] }, startOpts(p.worker, false, swapped), check); }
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
   * gets only its effort (decideCodex); a small spoken command goes with no judge at all in either.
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
      const pk = router.fastLightVoice(text, pictures) ?? (judged ? await router.judge(router.promptFor(items, text, pictures)) : null);
      live(); // the judge was a wait
      if (prefs.get(sid)?.route_pin || !settled()) return;
      // The stored family: the process reports a full id, level included.
      const cur = { model: prefs.get(sid)?.model ?? '', effort: at().effort };
      const d = codex ? router.decideCodex(pk, cur, { text, defaultModel: config.codexModel }) : router.decideGemini(pk, cur, { text });
      await switchTo(sid, cur, d, cur.model === d.model, pk ? ` (rated ${pk.model}/${pk.effort})` : ' (no rating)');
      return;
    }
    if (!judged) return;
    let pk = await router.judge(router.promptFor(items, text, pictures));
    live(); // the judge was a wait
    // Voice has a floor even when the judge cannot say: the current model, raised to it.
    if (!pk && router.isVoice(text)) { const c = at(); pk = { model: router.tierOf(c.model), effort: c.effort === 'max' ? 'max' : 'xhigh', why: 'auto-pick could not decide', staffed: true }; }
    if (!pk) { prefs.set(sid, { route_note: 'Auto-pick could not decide: sent on the current model.' }); catalog.touch(sid); return; }
    // Fable's standing matters for every rated pick (ROLE lands them on it); for a stand-in, when the chat is on it.
    const asks = !router.fableBarred() && (!pk.staffed || pk.model === 'fable' || router.tierOf(at().model) === 'fable');
    const fable = asks ? await standing() : null;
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
    const signedIn = () => { if (c.auth && !auth.stillValid(c.auth)) { c.ws.close(4401, 'signed out'); throw new UserError('Signed out'); } };
    // A locked phone sees every chat and may talk to any; what it says there runs with its limits ('send'). It changes
    // nothing else, and stops only what runs with those limits: never a job from the desk, nor one that may be.
    const unlocked = () => {
      if (!clientLocked(c) || LOCKED_OK.has(m.t)) return;
      if (m.t === 'interrupt' || m.t === 'stop') {
        if (engine.runtimes.get(id)?.locked === true) return;
        throw new UserError('Unlock your phone to stop this chat.');
      }
      throw new UserError(`Unlock your phone to ${(Object.hasOwn(LOCKED_NO, m.t) && LOCKED_NO[m.t]) || 'do that'}.`);
    };
    // Re-checked after every wait and right before anything happens: a queued command from a device removed
    // meanwhile, or from a phone locked meanwhile, never runs.
    const live = () => { signedIn(); unlocked(); };
    const gated = <T>(fn: () => Promise<T>) => own.exclusive(id, async () => { live(); return fn(); });
    // The page inside the phone app: its message list, and how a reply went (see inbox.ts).
    if (m.t === 'inbox') { signedIn(); return inbox.fromPhone(c, (msg) => c.ws.readyState === WebSocket.OPEN && (c.ws.send(JSON.stringify(msg)), true), m); }
    if (m.t === 'inboxResult') { signedIn(); inbox.result(m); return {}; }
    if (m.t === 'ping') { signedIn(); return { pong: true }; } // a page back from sleep asks whether its line still works (web/src/store.ts)
    // The phone app's page says whether its phone is locked: a locked phone opens no worker drawer and changes nothing
    // (unlocked). What a chat may do for it is held by the LOCKED mode its process runs in, not by this.
    if (m.t === 'lock') {
      signedIn();
      if (c.auth) setAuthLocked(c.auth.id, m.on === true); else { c.physLocked = m.on === true; syncPages([c]); }
      return {};
    }
    // The passcode said to a locked phone's page: it works as if unlocked until its time is up, they say to lock, or the phone reports in again.
    if (m.t === 'voiceUnlock') {
      signedIn();
      const authId = c.auth?.id;
      if (!authId) throw new UserError(c.via === 'public' ? 'Sign in to unlock by voice.' : 'Voice unlock is for signed-in phone sessions.');
      if (!physicallyLocked(c)) throw new UserError('Your phone is not locked.');
      syncPasscode(); // one the command just changed ends what the last one opened, not what this opens
      const ask = Symbol();
      checking.set(ask, authId);
      let ttlMin: number;
      try {
        const v = await verifyPasscode(m.phrase, authId);
        signedIn(); // checking it was a wait
        if (!v.ok) {
          if (lockedUntil(authId)) clearPrompt(authId); // one that cannot be answered any more
          const sec = v.retryAfterSec ?? 0;
          throw new UserError(v.reason === 'unconfigured' ? 'No voice passcode is set. Set one under Phone and other devices.'
            : v.reason === 'locked_out' ? `Too many wrong tries. Try again in ${sec > 90 ? `${Math.ceil(sec / 60)} minutes` : `${sec} seconds`}.`
              : v.reason === 'busy' ? 'Busy, try again.' : 'That passcode is not right.');
        }
        // The phone reported in, the passcode changed or the line dropped meanwhile.
        if (!checking.has(ask) || c.ws.readyState !== WebSocket.OPEN) throw new UserError('The lock changed meanwhile. Say it again.');
        ttlMin = v.ttlMin;
      } finally { checking.delete(ask); }
      const prompt = pendingPrompts.get(authId), open = elevation.until(authId);
      // Said twice (on two pages, say): it is open already, and what they asked is on its way under that. A new unlock would call it off.
      if (prompt?.resuming && open !== null) return prompt.id === m.promptId ? { ...await prompt.resumed, voiceUntil: elevation.until(authId) } : { voiceUntil: open, resumed: false };
      const until = elevation.grant(authId, ttlMin * 60_000, syncAuth), gen = elevation.currentGen(authId);
      syncAuth(authId);
      if (!prompt || prompt.id !== m.promptId || prompt.expiresAt <= Date.now() || !validId(m.resumeUuid) || origins.get(m.resumeUuid)) {
        clearPrompt(authId); // it is open now: nothing is left to ask for
        return { voiceUntil: until, resumed: false };
      }
      // They were asked for it: what they had asked goes on, now without the limits, under the id their page waits for. Only while the
      // phone is open by this very passcode, and in the chat it was asked in, once the reply that asked for it has ended.
      prompt.resuming = true;
      const still = () => {
        signedIn();
        if (elevation.currentGen(authId) !== gen || clientLocked(c)) throw new UserError('Phone locked before continuing.');
        if (pendingPrompts.get(authId) !== prompt) throw new UserError('Unlocked, and the request was cancelled.');
      };
      const goOn = async (): Promise<Resumed> => {
        try {
          engine.noteUser(prompt.sid);
          await own.exclusive(prompt.sid, async () => {
            const quiet = await quietWithin(prompt.sid, RESUME_WAIT_MS);
            still();
            if (!quiet) throw new UserError('Unlocked, but the previous reply is still finishing. Ask again.');
            await sendInto(prompt.sid, { uuid: m.resumeUuid, text: `Phone unlocked by voice passcode. Carry out the owner's previous request now:\n\n${prompt.text}`, images: [] }, false, still);
          });
          return { voiceUntil: until, resumed: true, sid: prompt.sid, resumeUuid: m.resumeUuid };
        } catch (e) {
          if (!(e instanceof UserError)) console.error(e);
          const unknown = e instanceof UserError && e.ambiguous; // it may have arrived: their page goes on waiting for the answer
          return { voiceUntil: elevation.until(authId), resumed: false, ...(unknown ? { resumeUnknown: true, sid: prompt.sid, resumeUuid: m.resumeUuid } : {}), resumeError: e instanceof UserError ? e.message : `Internal error: ${(e as Error).message}` };
        } finally { clearPrompt(authId, prompt.id); }
      };
      return prompt.resumed = goOn();
    }
    if (m.t === 'voiceLock') {
      signedIn();
      if (c.auth && endVoice(c.auth.id)) syncAuth(c.auth.id);
      return { locked: clientLocked(c) };
    }
    // They do not want what the passcode was asked for.
    if (m.t === 'passcodeCancel') {
      signedIn();
      if (c.auth) clearPrompt(c.auth.id, typeof m.promptId === 'string' ? m.promptId : undefined);
      return {};
    }
    // The System health panel: one owed delivery tried now, a worker's retry called off, one crash taken off the list, and a rule sheet rewritten.
    if (m.t === 'healthRetry' || m.t === 'healthCancelRetry' || m.t === 'healthDismiss' || m.t === 'healthRefreshRules') {
      signedIn();
      if (clientLocked(c)) throw new UserError('Unlock your phone to manage system health.');
      if (m.t === 'healthRefreshRules') {
        const sheet = m.boss === 'codex' ? { name: 'Codex', refresh: rules.codexRules?.refreshRules } : { name: 'Gemini', refresh: rules.refreshRules };
        if (!sheet.refresh) throw new UserError(`${sheet.name} rules refresh is not configured on this server.`);
        try {
          const done = await sheet.refresh();
          broadcast(guideMessage(), (x) => !clientLocked(x)); // the sheet is there now, whatever the guide said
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
    unlocked();
    // Anything beyond looking counts as the owner being active on that session.
    if (!['sub', 'unsub', 'peek', 'unpeek', 'more', 'seen', 'takeoverAll'].includes(m.t)) engine.noteUser(id);
    switch (m.t) {
      case 'sub':
      case 'peek': {
        // peek: a worker in the drawer beside the open chat, watched on its own reference (watch.ts).
        if (m.t === 'sub') c.subAt = Date.now();
        const opened = m.t === 'sub' ? watch.setSub(c, id, catalog) : watch.setPeek(c, id, catalog);
        if (opened === false) throw new UserError('Unlock your phone to open a worker.');
        const conv = await (opened ?? catalog.conv(id));
        live(); // reading the transcript was a wait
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
        live(); // reading the transcript was a wait
        const before = Math.max(0, Math.min(Number(m.before) || 0, conv?.list.length ?? 0));
        const start = Math.max(0, before - PAGE);
        return { items: conv?.list.slice(start, before) ?? [], start };
      }
      case 'seen':
        if (!catalog.view(id)) return {}; // never create a row for a session that does not exist yet
        if (c.sub === id) c.subAt = Date.now();
        prefs.seen(id, Date.now());
        catalog.touch(id);
        return {};
      case 'send':
      case 'new': {
        const wasLocked = clientLocked(c);
        const mode = wasLocked ? null : storedMode(m.mode); // being locked is the phone's, never kept with the chat
        const text = typeof m.text === 'string' ? m.text.slice(0, 400_000) : '';
        // First of all: a locked phone that would reach Codex leaves no trace, and the files it brings stay where they are.
        if (wasLocked) {
          const made = m.t === 'send' || prefs.get(id)?.created_by === 'ui'; // a new chat asked for twice is the chat it became
          const no = made ? lockedCodex(readProviderState(config.dataDir, id)) : bossFor(boss(), LOCKED, router.isVoice(text), m.boss, false, called(text)) === 'codex' ? NO_LOCKED_CODEX : null;
          if (no) throw new UserError(no);
        }
        const noCommand = () => { if (text.trim().startsWith('/') && clientLocked(c)) throw new UserError('Commands are off while your phone is locked.'); };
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
        noCommand();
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
          const runsIt = () => bossFor(boss(), wasLocked ? LOCKED : mode, router.isVoice(text), m.boss, canPickBoss(c.via, m.contextId), called(text)); // who runs this chat, for good
          // The background this session starts with is fixed here, for good: see context.ts.
          const ctx = wasLocked ? null : await context.pick(m.contextId); // a locked phone attaches no client background
          live(); // asking for the list was a wait
          // Looked up again: during that wait the same new session may have arrived a second
          // time, and the first one in decides what it is (its background above all).
          if (prefs.get(id)?.created_by !== 'ui') {
            // Asked for unlocked, and the phone locked during that wait: neither that chat nor its background is made now.
            if (!wasLocked && clientLocked(c)) throw new UserError('Phone locked before this chat started. Send again to start it while locked.');
            const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 120) : null;
            let gid = m.groupId && groups.get(String(m.groupId)) ? String(m.groupId) : null;
            const by = runsIt();
            if (by === 'codex' && wasLocked) throw new UserError(NO_LOCKED_CODEX); // the switch moved during that wait
            if (by === 'codex' && mode === 'auto') throw new UserError(crew.NO_CODEX_AUTO);
            // Named in its words, by a page that did not know that and filled in the other boss's model: their own default, Auto, which
            // takes no level along. A model that is their own was picked for them, and is kept with its level.
            const his = m.model === 'auto' || (by === 'gemini' ? geminiFamily(m.model) !== null : by === 'codex' ? codexModel(m.model) !== null : (MODELS as readonly string[]).includes(m.model));
            const model = by !== boss() && by !== m.boss && !his ? 'auto' : m.model;
            // Left to auto-pick: asked for, or nothing picked where auto-pick runs (a spoken chat gets its fast half even without a judge).
            const auto = model === 'auto' || (!model && !m.effort && (config.routerCmd.length > 0 || router.isVoice(text)));
            // A chat that starts by voice gets its own group, unless one was picked for it.
            if (!gid && router.isVoice(text)) {
              const v = voiceGroup(by); // each boss's voice chats go in its own group
              gid = v.id;
              if (v.made) broadcast({ t: 'groups', groups: groupList() });
            }
            prefs.set(id, {
              created_by: 'ui', created_at: Date.now(), cwd: config.defaultCwd, name, group_id: gid, seen_at: Date.now(),
              group_by: m.groupId && gid ? 'owner' : null, // picked on New session = their own choice
              // Auto (per message) leaves model and effort to auto-pick; anything chosen here pins them.
              // Under Gemini the pick is one of its families and levels; anything else (a Claude name from an older page or another app) means its default.
              // Under Codex a model is any name Codex may know; Claude's and Gemini's never count as one.
              ...(by === 'gemini' ? auto ? { model: router.NEON, effort: null, route_pin: 0 } : { model: geminiFamily(model), effort: GEMINI_EFFORTS.includes(m.effort) ? m.effort : null, route_pin: 1 }
                : by === 'codex' ? auto ? { model: null, effort: null, route_pin: 0 } : { ...codexPick(model, m.effort), route_pin: 1 }
                : model === 'auto' ? { model: null, effort: null, route_pin: 0 } : { model: pick(MODELS, model, 'model'), effort: pick(EFFORTS, m.effort, 'effort'), route_pin: 1 }),
              perm_mode: pick(MODES, mode, 'permission mode'),
              context_id: ctx?.id ?? null, context_name: ctx?.name ?? null,
              // Started from a saved setup (crew.ts): its extra instruction stays with the chat. Never from a locked phone.
              setup_prompt: (!wasLocked && typeof m.setupId === 'string' && crew.setups.list().find((s) => s.id === m.setupId && s.boss === by)?.prompt) || null,
            });
            // Made under Gemini as boss, or called by its name (spoken or typed): this chat is Gemini's for good (engine.ts launch reads this record), from a locked phone too.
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
            // The phone as it is now, its turn come, says how this runs. Should that change before the message is written, it is not.
            const runLocked = clientLocked(c);
            noCommand();
            const sameLock = () => { signedIn(); if (clientLocked(c) !== runLocked) throw new UserError('Phone lock state changed before this message was sent. Send again.'); };
            // A new chat's page hears who runs it, as recorded: the switch may have moved since it asked.
            const runs = m.t === 'new' ? { boss: sessionBoss(readProviderState(config.dataDir, id)) } : {};
            return { ...await sendInto(id, { uuid: m.uuid, text: sent, images }, runLocked, sameLock, c.auth?.id, m.expectedRef ? { ref: m.expectedRef } : undefined), ...runs };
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
        live(); // reading the transcript was a wait
        const fromNow = typeof m.at !== 'string';
        if (fromNow) {
          // From now cuts at the settled end. The final entries of the last turn can reach disk just
          // after Claude reports idle, so read them in first; but only for an already settled session,
          // and reject if another turn ran meanwhile, so the end is never one reply stale.
          const settled = () => { const s = catalog.view(id)?.status; return s === 'idle' || s === 'closed'; };
          if (!settled()) throw new UserError('Let it finish first, then branch.');
          const gen = engine.runtimes.get(id)?.turnGen;
          await catalog.refresh(id);
          live();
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
        live();
        const rt = engine.runtimes.get(id);
        if (rt?.locked) { // what was stopped asks for no passcode; what goes on after one they have said already is not stopped by this
          rt.lockedToken = null;
          activeLockedTurns.delete(id);
          dropPromptsOf(id);
        }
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
        await own.takeover(id, () => startOpts(id), catalog.view(id)?.bgTasks ?? 0, m.force === true, live);
        return {};
      }
      case 'takeoverAll': {
        // Every terminal session that is idle and has nothing running in the background.
        const taken: string[] = [];
        const skipped: { id: string; title: string; why: string }[] = [];
        for (const v of catalog.list().filter((x) => x.where === 'terminal' && !x.archived && (!config.takeoverScope || x.cwd.startsWith(config.takeoverScope)))) {
          live(); // each takeover before this one was a wait
          if (v.status !== 'idle') { skipped.push({ id: v.id, title: v.title, why: v.status === 'busy' ? 'working' : 'needs an answer' }); continue; }
          if (v.bgTasks) { skipped.push({ id: v.id, title: v.title, why: `${v.bgTasks} background task${v.bgTasks > 1 ? 's' : ''} running` }); continue; }
          try {
            await own.takeover(v.id, () => startOpts(v.id), 0, false, live);
            taken.push(v.id);
          } catch (e: any) {
            skipped.push({ id: v.id, title: v.title, why: e.message });
          }
        }
        live(); // the last takeover was a wait too: a locked phone is not told these titles
        return { taken, skipped };
      }
      case 'respond': {
        const r = m.response;
        const ok = r && ((r.behavior === 'allow' && r.updatedInput && typeof r.updatedInput === 'object')
          || (r.behavior === 'deny' && typeof r.message === 'string'));
        if (!ok || typeof m.requestId !== 'string') throw new UserError('Bad answer');
        live();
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
        if (m.mode === LOCKED) throw new UserError('Only your phone being locked puts a chat in that mode.');
        // Plan mode is a live toggle only: claude leaves it by itself once a plan is approved.
        // A process that still has the locked phone's limits keeps them to its end: the next message starts another.
        const limited = () => engine.runtimes.get(id)?.locked === true;
        const codex = catalog.view(id)?.boss === 'codex';
        if (codex && m.mode === 'plan') throw new UserError('Codex has no plan mode. Ask it for a plan in a message, or use manual permissions.');
        if (codex && m.mode === 'auto') throw new UserError(crew.NO_CODEX_AUTO);
        if (m.mode === 'plan') {
          if (limited()) throw new UserError('This chat last answered your locked phone. Send it a message first, then switch to plan mode.');
          await gated(() => engine.control(id, { subtype: 'set_permission_mode', mode: 'plan' }));
          return {};
        }
        const mode = pick(MODES, m.mode, 'permission mode') ?? DEFAULT_MODE;
        await gated(async () => {
          const save = () => { prefs.set(id, { perm_mode: mode === DEFAULT_MODE ? null : mode }); catalog.touch(id); };
          if (engine.runtimes.has(id) && !limited()) await engine.control(id, { subtype: 'set_permission_mode', mode: mode === 'manual' ? 'default' : mode }, save);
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
        live();
        prefs.set(id, { no_compact: m.on === false ? 1 : null });
        catalog.touch(id);
        return {};
      case 'stopTask': {
        if (typeof m.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.taskId)) throw new UserError('Bad task id');
        live();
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
        await own.openInTerminal(id, v?.cwd ?? config.defaultCwd, () => launchOf(id), () => extraFor(id, false, false, engine.runtimes.get(id)?.locked === true), live);
        return {};
      }
    }
    throw new UserError(`Unknown action ${m.t}`);
  }

  // Drop dead sockets (phones sleep without closing).
  const pingTimer = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }, 30_000).unref();

  /** Everything that starts work by itself. */
  const stopTimers = () => {
    for (const t of [crewTimer, authTimer, buildWatch, pingTimer]) clearInterval(t);
    settler.dispose();
    clearPrompts();
    elevation.dispose();
    effects.stop();
  };
  server.on('close', () => { closing = true; stopTimers(); endHealth(); });
  const end = async (timeoutMs: number) => {
    const until = Date.now() + timeoutMs;
    closing = true;
    stopTimers();
    const closed = new Promise<void>((done) => server.close(() => done()));
    for (const c of clients) c.ws.close(1001, 'restarting');
    for (const res of polls) res.destroy();
    server.closeIdleConnections();
    // A page that does not answer the goodbye (a phone asleep) is not waited for.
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
