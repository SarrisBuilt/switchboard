// Client state: one WebSocket for the live list and the open conversation, REST for
// edits (each edit returns an undo token). Components read it through useStore().
import { useSyncExternalStore } from 'react';
import type { Fleet } from './tape';
import { applyEvent, openTarget, stillCurrent } from './drawer';
import { DEFAULT_NAMES, fullNameOf, nameOf, setNames } from './called';
import { updateBuildFor } from './reload';
import { createLockGuard, nextLockState, reconcileServerLock } from './lock-guard';
import type { DeliveryIssue, HealthSnapshot } from './health-view';

export type Item = {
  key: string; k: 'user' | 'text' | 'think' | 'tool' | 'note'; at: number;
  text?: string; imgs?: string[]; src?: string; note?: string;
  origin?: { kind: 'heartbeat' | 'worker_result' | 'worker_assignment'; sourceSession?: string; taskId?: string }; // a user message Switchboard wrote, not the owner
  files?: { name: string; size: string; ref: string }[]; // attached to a user message; ref = "<session>/<file id>/<name>"
  name?: string; summary?: string; input?: string; result?: string; isError?: boolean; done?: boolean;
  mid?: string; bi?: number;
};
export type Session = {
  provider?: 'claude' | 'codex' | 'gemini'; retryAt?: number | null; codexThreadId?: string | null;
  id: string; title: string; name: string | null; claudeTitle: string; liveName: string;
  firstPrompt: string; lastPrompt: string; groupId: string | null; pinned: boolean; archived: boolean;
  cwd: string; firstAt: number; lastAt: number; lastAsstAt: number; nPrompts: number;
  where: 'here' | 'terminal' | 'background' | 'headless' | 'closed';
  status: 'busy' | 'idle' | 'waiting' | 'starting' | 'stopping' | 'closed';
  pid: number | null; unread: boolean; error: string | null; automation: boolean; createdHere: boolean;
  hasTranscript: boolean; model: string; mode: string; baseMode: string; effort: string; bgTasks: number; asking: string | null;
  // Context fill in percent (null = not known: it only reports while running here).
  ctx: number | null; ctxUsed: number; ctxMax: number; compacting: boolean; autoCompact: boolean;
  context: string | null; // what the session was started with background on
  branchOf: string | null; // the session this one was branched from
  branchAt: string | null; // the entry it was cut at: the last one it inherited
  autoRoute: boolean | null; // auto-pick chooses model and effort per message (null = auto-pick is off here)
  routeNote: string | null; // its last pick and why
  // How its end reads once it has been quiet a while (null = not read yet, or new activity since).
  progress: { state: 'done' | 'waiting' | 'stalled'; line: string } | null;
  markedDone: boolean; // the owner marked it done, and nothing has happened in it since
  workerOf: string | null; // the chat whose boss started this one as a worker
  heartbeat: { every: number; until: number } | null; // a recurring nudge set in this chat: minutes between beats, and when it ends
  // Optional: an older hub sends none of these.
  askingSummary?: string | null; // what it asks, on one line
  workerPolicy?: number | null; // a worker running here: the limits its process started under; null = the next one gets today's
  settling?: boolean; // a worker whose turn ended: its boss is told once its background tasks are done
  retrying?: { attempt: number; max: number; nextAt: number; state: 'waiting' | 'in_flight'; reason: string } | null; // a worker being tried again after a temporary error
};
// Launch settings ('' = default). Same lists the server validates against.
export const MODELS = ['fable', 'opus', 'sonnet', 'haiku', 'opus[1m]', 'sonnet[1m]', 'fable[1m]', 'opusplan', 'best'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// A Gemini chat's choices: the families Google's tool lists, each with the thinking levels it offers (server/crew.ts).
// This list stands in until the hub sends its own.
export type GeminiFamily = { id: string; name: string; efforts: string[] };
const GEMINI_FALLBACK: GeminiFamily[] = [
  { id: 'gemini-4-neon', name: 'Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gemini-4-carbon', name: 'Carbon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-helium', name: 'Helium', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gemini-4-hydrogen', name: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
];
// The short names chats made on 2026-12-21 stored (server/provider-state.ts GEMINI_MODELS).
const GEMINI_SHORT: Record<string, string> = { neon: 'gemini-4-neon', carbon: 'gemini-4-carbon', helium: 'gemini-helium', hydrogen: 'gemini-4-hydrogen' };
/** What a Gemini chat runs: its family and level, read from its stored pick or its full model id. A family with no levels has effort ''. */
export function geminiOf(s: { model: string; effort: string }, fams: GeminiFamily[]): { fam: GeminiFamily; effort: string } {
  const m = GEMINI_SHORT[s.model] ?? s.model;
  const fam = fams.filter((f) => m === f.id || m.startsWith(`${f.id}-`)).sort((x, y) => y.id.length - x.id.length)[0] ?? fams[0];
  const lvl = /-(low|medium|high|xhigh)$/.exec(m)?.[1] ?? 'high';
  return { fam, effort: !fam.efforts.length ? '' : fam.efforts.includes(s.effort) ? s.effort : fam.efforts.includes(lvl) ? lvl : fam.efforts[fam.efforts.length - 1] };
}
// A saved setup (server/crew.ts): the launch choices used together, an extra instruction, and a note on when to use it.
export type Setup = { id: string; name: string; boss: 'claude' | 'gemini'; model: string | null; effort: string | null; mode: string | null; prompt: string; notes: string };
export const MODES: [string, string][] = [
  ['bypassPermissions', 'Skip permissions'],
  ['auto', 'Auto (Claude judges what is safe)'],
  ['acceptEdits', 'Accept edits, ask for the rest'],
  ['manual', 'Manual approvals'],
];
export const modeLabel = (m: string) => (m === 'plan' ? 'Plan mode' : m === 'locked' ? 'Locked phone: only its own tools' : MODES.find(([k]) => k === m)?.[1] ?? m);
export type Interaction = { requestId: string; tool: string; input: any; at: number };
export type BgTask = { task_id: string; description?: string; task_type?: string };
export type Group = { id: string; name: string; sort: number; n: number };
export type Overlay = { mid: string; idx: number; kind: 'text' | 'think' | 'tool'; text: string; name?: string; done?: boolean };
export type Pending = {
  uuid: string; text: string; images: string[]; at: number; error?: string;
  // unknown: the connection dropped mid-send; it may have arrived. Retries reuse the same uuid.
  state: 'sending' | 'sent' | 'accepted' | 'failed' | 'unknown';
  payload: { media_type: string; data: string }[];
  files?: AttachedFile[]; // already saved on the server, so they survive a reload
  isNew?: { name?: string; groupId?: string; model?: string; effort?: string; mode?: string; contextId?: string; setupId?: string; boss?: 'claude' | 'gemini' }; // first message of a session created here
  imagesLost?: boolean; // its image data did not survive a reload, so it cannot be resent as-is
};
// A search hit to show: the item to scroll to and the searched words to mark in it.
export type Focus = { key: string; words: string[] };
export type Conv = {
  id: string; items: Item[]; start: number; loading: boolean; overlay: Overlay | null;
  interactions: Interaction[]; bg: BgTask[]; commands: string[]; focus?: Focus;
  cut: string | null; // a branch: the key of the last item it inherited from its parent
};
export type Found = { id: string; n: number; hits: { key: string; k: string; at: number; snip: string }[] };
export type CompactRule = { pct: number; tokens: number; quietMin: number };
const NO_RULE: CompactRule = { pct: 0, tokens: 0, quietMin: 0 };
export type Toast = { id: number; text: string; undo?: string; redo?: boolean; level: 'info' | 'error' };
export type AttachedFile = { id: string; name: string; size: number; sid: string }; // sid: the session it was saved under
// A file in the box: uploading until it has an id (key tells it apart meanwhile).
export type DraftFile = { key: string; name: string; size: number; id?: string; sid: string };
export type Draft = { text: string; images: { media_type: string; data: string; url: string }[]; files: DraftFile[] };

// What the usage panel reads beyond the plan limits (those travel with the list as `rate`).
export type ToolUse = { name: string; note: string; used: number | null; limit: number | null; unit: string; resets: number | null; error: string };
export type Usage = {
  byModel: { since: number; rolling: boolean; at: number; models: { model: string; replies: number; tokens: number; out: number }[] };
  others: { items: ToolUse[]; at: number; failed: boolean } | null; // null = this instance reads no other tools
  phone?: { used: number; limit: number; perDay: number; days: number }; // new texts and calls sent through the phone
};

export type Device = { id: string; name: string | null; createdAt: number; lastUsedAt: number | null; activeSessions: number; lastSeenAt: number | null };

export type { HealthState, HealthItem, DeliveryIssue, HealthProblem, HealthSnapshot } from './health-view';

/** What every worker is held to (server/worker-policy.ts). */
export type WorkerPolicyInfo = { version: number; tools: string[]; mcpServers: number };
/** The Gemini rule sheet on disk beside what its sources give now (server/gemini-rules.ts). */
export type RulesPreview = { status: 'current' | 'stale' | 'missing' | 'unreadable'; detail: string; path: string; liveText: string | null; assembledText: string | null; chars: number; sources: string[] };

/** Which list the sidebar shows: everything by group, what is going on now, or all by time. */
export type SidebarTab = 'all' | 'active' | 'recent';

type State = {
  via: 'local' | 'public' | 'tailnet';
  publicOrigin: string;
  pushKey: string; // what a browser subscribes to alerts with
  // Alerts with the app closed, on this device: null = this browser cannot do them.
  alerts: 'on' | 'off' | null;
  compact: CompactRule; // the automatic compaction rule (a limit of 0 = off)
  router: boolean; // auto-pick is set up on the server
  connected: boolean;
  everConnected: boolean;
  loaded: boolean; // the session list has arrived once
  sessions: Record<string, Session>;
  groups: Group[];
  rate: any; // the plan limits as Claude last reported them (limits.ts makes them ready to show)
  health: HealthSnapshot | null; // null = no reading yet, or the phone is locked
  // What the owner's other systems did (the Fleet screen). undefined = not asked yet, null = this instance reads none.
  fleet: Fleet | null | undefined;
  current: string | null; // a session id, a page ('new', 'fleet'), or null
  conv: Conv | null;
  // A worker of the open chat, shown in the drawer beside it (its own live conversation), or null.
  drawerId: string | null;
  drawerConv: Conv | null;
  toasts: Toast[];
  query: string;
  // What the words in the search box matched inside conversations (null = not asked or not back yet).
  hits: { q: string; sessions: Found[]; indexing: number; failed?: boolean } | null;
  sidebarTab: SidebarTab;
  collapsed: Record<string, boolean>;
  showArchived: boolean;
  showOlder: Record<string, boolean>;
  // What a new session can be started with background on (null = this instance offers none).
  contexts: { label: string; items: { id: string; name: string }[] } | null;
  newDraft: { name: string; groupId: string | null; contextId: string | null; model: string; effort: string; mode: string; gmodel: string; geffort: string; setupId: string | null }; // gmodel, geffort: the pick for a chat Gemini runs
  // Background attached by a link (#/new?context=<id>) instead of the picker; linking = still being looked up.
  linked: { id: string; name: string } | null;
  linking: boolean;
  drafts: Record<string, Draft>;
  newId: string; // the id the next new session gets: files attached to its first message are saved under it
  // Messages not yet seen in the transcript, per session. Kept apart from the open
  // conversation so switching sessions or reloading never loses one (or its id).
  outbox: Record<string, Pending[]>;
  // Inside the phone app: the phone is locked (true until the app says otherwise). Then only
  // chats started while locked can be open, and they start in the locked mode (only the tools set up for it).
  phoneLocked: boolean;
  lockGen: number; // how many times the phone has locked or unlocked: what was asked for in an earlier one is not shown
  workerPolicy: WorkerPolicyInfo | null; // null = not told yet, or the phone is locked
  // The master switch: who runs every chat made from now on. The whole screen takes that boss's look.
  boss: 'claude' | 'gemini';
  // What each boss is called (the server's setting). App.tsx watches it; everything else asks called.ts.
  names: Record<'claude' | 'gemini', string>;
  setups: Setup[];
  gemini: GeminiFamily[];
  // A newer web build than this page's own, once the server has one (App.tsx reloads when it is safe).
  updateBuild: string | null;
};

const saved = (() => { try { return JSON.parse(localStorage.getItem('sb.ui') ?? '{}'); } catch { return {}; } })();

let state: State = {
  via: 'local', publicOrigin: '', pushKey: '', alerts: null, compact: NO_RULE, router: false,
  connected: false, everConnected: false, loaded: false, sessions: {}, groups: [], rate: null, health: null, fleet: undefined,
  current: null, conv: null, drawerId: null, drawerConv: null, toasts: [], query: '', hits: null,
  sidebarTab: ['active', 'recent'].includes(saved.sidebarTab) ? saved.sidebarTab : 'all',
  collapsed: saved.collapsed ?? {}, showArchived: false, showOlder: {},
  // The last launch choices stick on this device.
  contexts: null,
  // Auto (per message) is the default from the release that brought it; a choice made after that sticks.
  newDraft: { name: '', groupId: null, contextId: null, model: saved.autoSeen ? saved.launch?.model ?? 'auto' : 'auto', effort: saved.launch?.effort ?? '', mode: saved.launch?.mode ?? 'bypassPermissions', gmodel: GEMINI_SHORT[saved.launch?.gmodel] ?? saved.launch?.gmodel ?? 'gemini-4-neon', geffort: saved.launch?.geffort ?? 'high', setupId: null },
  linked: null, linking: false,
  drafts: {}, outbox: {}, newId: crypto.randomUUID(),
  phoneLocked: !!(window as unknown as { SwitchboardPhone?: unknown }).SwitchboardPhone,
  lockGen: 0, workerPolicy: null,
  boss: 'claude', names: DEFAULT_NAMES, setups: [], gemini: GEMINI_FALLBACK, updateBuild: null,
};
const listeners = new Set<() => void>();
function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}
export const get = () => state;
/** Is this what `current` holds a session, and not a page of the app's own? */
export const isSession = (c: string | null): c is string => !!c && c !== 'new' && c !== 'fleet';
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => sel(state));
}
function persistUi() {
  const { model, effort, mode, gmodel, geffort } = state.newDraft;
  try { localStorage.setItem('sb.ui', JSON.stringify({ sidebarTab: state.sidebarTab, collapsed: state.collapsed, launch: { model, effort, mode, gmodel, geffort }, autoSeen: true })); } catch { /* private mode */ }
}

// ---------- toasts ----------
let toastId = 0;
export function toast(text: string, opts: { undo?: string; redo?: boolean; level?: 'info' | 'error' } = {}) {
  const t: Toast = { id: ++toastId, text, undo: opts.undo, redo: opts.redo, level: opts.level ?? 'info' };
  set((s) => ({ toasts: [...s.toasts.slice(-3), t] }));
  setTimeout(() => dismiss(t.id), t.level === 'error' ? 12_000 : 8_000);
}
export const dismiss = (id: number) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
let lastUndo: string | null = null;

// ---------- socket ----------
let ws: WebSocket | null = null;
let rid = 0;
const waiting = new Map<number, (m: any) => void>();
let backoff = 500;

export function connect() {
  // The phone app's page always connects as locked, and says otherwise once the line is up: should the phone lock while
  // it connects, the server's first word (hello) has already left out what a locked phone may not show.
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${phone ? '?locked=1' : ''}`;
  ws = new WebSocket(url);
  ws.onopen = () => {
    backoff = 500; set({ connected: true, everConnected: true });
    if (phone) void request({ t: 'lock', on: state.phoneLocked }); // before anything opens: until this the server takes the phone for locked
    if (isSession(state.current)) subscribe(state.current, state.conv?.focus);
    // The drawer comes back after the chat, once the list says its worker is still there (restoreDrawer).
  };
  ws.onclose = (ev) => {
    // The server ends a signed-in socket when its session ends: back to the sign-in page.
    if (ev.code === 4401) { location.href = '/auth/'; return; }
    set({ connected: false });
    for (const cb of waiting.values()) cb({ ok: false, error: 'Connection lost', lost: true });
    waiting.clear();
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 8000);
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
}

function request(m: object): Promise<any> {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) { resolve({ ok: false, error: 'Not connected' }); return; }
    const r = ++rid;
    waiting.set(r, resolve);
    ws.send(JSON.stringify({ ...m, rid: r }));
  });
}

/** Rules text is asked for through this: no answer reaches a phone that locked meanwhile. */
const rulesGuard = createLockGuard(() => ({ locked: state.phoneLocked, gen: state.lockGen }));

/** Listeners for what the server says (voice.ts listens for finished turns and questions). */
export const heard = new Set<(m: any) => void>();

// Inside the Android phone app, the app offers window.SwitchboardPhone (only to this site's own
// page): the phone's message alerts come up through it, and Claude's replies go down through it to
// be sent by the app (server/inbox.ts). Anywhere else it does not exist and none of this runs.
type Bridge = { postMessage(s: string): void; onmessage: ((e: { data: string }) => void) | null };
const phone = (window as unknown as { SwitchboardPhone?: Bridge }).SwitchboardPhone;
/** What the app says besides the inbox (voice.ts listens for the power button). */
export const phoneSaid = new Set<(m: any) => void>();
export const toPhone = (m: object) => phone?.postMessage(JSON.stringify(m));
/** Running inside the phone app. */
export const inPhoneApp = !!phone;
/** Chats this page started while the phone was locked, before the server's list shows them. */
const lockedIds = new Set<string>();
/** Where they were when the phone locked, or the address asked for while the page still took it for locked: opened again
 *  once the app says it is unlocked, unless they started a chat while it was locked. */
let lockedAway: string | null = null;
/** A chat started on the locked phone. */
export const isLockedSession = (id: string | null): boolean => !!id && (lockedIds.has(id) || state.sessions[id]?.baseMode === 'locked');
/** What may be open while the phone is locked: New, and chats started locked. */
const openWhileLocked = (id: string | null) => id === 'new' || isLockedSession(id);
/** Shared lock transition for both the native phone bridge and server-pushed lock updates to sibling pages of the same sign-in. */
function applyPhoneLock(locked: boolean, notifyServer: boolean) {
  const next = nextLockState({ locked: state.phoneLocked, gen: state.lockGen }, locked);
  set({ phoneLocked: next.locked, lockGen: next.gen, ...(locked ? { health: null, workerPolicy: null } : {}) });
  if (locked) { rulesGuard.abortAll(); closeDrawer(); }
  if (notifyServer) void request({ t: 'lock', on: state.phoneLocked }); // unlocked, the server answers with what it kept back ('lock', 'policy', 'sessions', 'health')
  // Locking used to leave them on New for good: every open of the app after a lock showed a new chat.
  if (state.phoneLocked && !openWhileLocked(state.current)) { lockedAway ??= location.hash || '#/'; select('new'); }
  else if (!state.phoneLocked && lockedAway) {
    const h = lockedAway; lockedAway = null;
    if (state.current === 'new') { history.replaceState(null, '', h); routeFromHash(); }
  }
}
if (phone) setTimeout(() => toPhone({ op: 'lock?' }));  // the app answers with { op: 'lock', locked }
if (phone) phone.onmessage = (e) => {
  let r: any;
  try { r = JSON.parse(e.data); } catch { return; }
  if (r?.op === 'lock') { applyPhoneLock(r.locked !== false, true); return; }
  for (const f of phoneSaid) f(r);
  if (r?.op === 'items') void request({ t: 'inbox', phone: r.phone, listening: r.listening, items: r.items });
  else if (r?.op === 'result') void request({ t: 'inboxResult', op: r.id, err: r.err ?? null, data: r.data, unknown: r.unknown === true });
};

/** The server's web build: other than the one this bundle was made by means an update is waiting; the same one clears a stale wait. */
function noteBuild(build: unknown) {
  const next = updateBuildFor(typeof __SB_BUILD__ === 'string' ? __SB_BUILD__ : null, build);
  if (next !== undefined && next !== state.updateBuild) set({ updateBuild: next });
}

const byId = (list: Session[]): Record<string, Session> => Object.fromEntries(list.map((s) => [s.id, s]));

/** The drawer of a chat open before the line dropped: back, unless its worker went away meanwhile. */
function restoreDrawer() {
  if (!state.drawerId) return;
  const w = state.sessions[state.drawerId];
  if (w && !w.archived && !state.phoneLocked) void peek(state.drawerId); else closeDrawer();
}

function onMessage(m: any) {
  for (const f of heard) f(m);
  switch (m.t) {
    case 'res': waiting.get(m.rid)?.(m); waiting.delete(m.rid); return;
    case 'inboxSend': phone?.postMessage(JSON.stringify({ op: 'reply', id: m.op, phone: m.phone, item: m.id, text: m.text })); return;
    case 'phoneAsk': phone?.postMessage(JSON.stringify({ ...m.args, op: m.kind, id: m.op })); return;
    case 'hello': {
      const n = { claude: String(m.names?.claude || DEFAULT_NAMES.claude), gemini: String(m.names?.gemini || DEFAULT_NAMES.gemini) };
      setNames(n.claude, n.gemini, m.names?.heard);
      // A browser page that disconnected before a sibling locked learns the sign-in's authoritative lock state on reconnect.
      if (!phone && typeof m.locked === 'boolean') applyPhoneLock(m.locked, false);
      // An unlocked phone's hello lists only what a locked one may see (connect); the whole list is right behind it
      // ('sessions'). Until then the page keeps the one it had.
      const whole = !phone || state.phoneLocked;
      set({ ...(whole ? { loaded: true, sessions: byId(m.sessions) } : {}), health: whole ? (m.health ?? null) : null, workerPolicy: state.phoneLocked ? null : (m.workerPolicy ?? null), groups: m.groups, rate: m.rate, via: m.via ?? 'local', publicOrigin: m.publicOrigin ?? '', pushKey: m.pushKey ?? '', compact: { ...NO_RULE, ...(m.compact ?? {}) }, router: !!m.router, boss: m.boss === 'gemini' ? 'gemini' : 'claude', names: n, setups: Array.isArray(m.setups) ? m.setups : [], gemini: Array.isArray(m.gemini) && m.gemini.length ? m.gemini : GEMINI_FALLBACK });
      if (whole) restoreDrawer();
      void syncAlerts();
      void loadFleet();
      phone?.postMessage(JSON.stringify({ op: 'hello' }));  // the app answers with the phone's whole list
      noteBuild(m.build);
      return;
    }
    case 'build': noteBuild(m.build); return;
    case 'lock': if (reconcileServerLock(!!phone, { locked: state.phoneLocked, gen: state.lockGen }, m.on !== false).changed) applyPhoneLock(m.on !== false, false); return;
    case 'sessions': if (!state.phoneLocked) { set({ loaded: true, sessions: byId(m.sessions) }); restoreDrawer(); } return; // ignore delayed unlock list if the phone locked again meanwhile
    case 'session': {
      const before = state.sessions[m.id];
      set((s) => {
        const sessions = { ...s.sessions };
        if (m.s) sessions[m.id] = m.s; else delete sessions[m.id];
        return { sessions };
      });
      const hidden = document.visibilityState !== 'visible' || (state.current !== m.id && state.drawerId !== m.id);
      if (before && m.s && hidden && !m.s.automation && before.where === 'here') {
        if (before.status === 'busy' && m.s.status === 'idle') notify(m.id, 'finished');
        else if (before.status !== 'waiting' && m.s.status === 'waiting') notify(m.id, 'needs an answer');
      }
      if ((m.id === state.current || m.id === state.drawerId) && m.s?.unread && document.visibilityState === 'visible') markSeen(m.id);
      return;
    }
    case 'groups': set({ groups: m.groups }); return;
    case 'boss': set((s) => ({ boss: m.boss === 'gemini' ? 'gemini' : 'claude', newDraft: { ...s.newDraft, setupId: null } })); return; // a setup belongs to one boss
    case 'setups': set({ setups: Array.isArray(m.setups) ? m.setups : [] }); return;
    case 'gemini': if (Array.isArray(m.gemini) && m.gemini.length) set({ gemini: m.gemini }); return;
    case 'rate': set({ rate: m.rate }); return;
    case 'health': set({ health: state.phoneLocked ? null : (m.health ?? null) }); return;
    case 'policy': set({ workerPolicy: state.phoneLocked ? null : (m.workerPolicy ?? null) }); return;
    case 'notice':
      toast(`${state.sessions[m.id]?.title ? `${state.sessions[m.id].title}: ` : ''}${m.text}`, { level: m.level === 'error' ? 'error' : 'info' });
      return;
    case 'reset':
      if (m.id === state.current) subscribe(m.id);
      if (m.id === state.drawerId) peek(m.id);
      return;
    case 'accepted':
      patchPending(m.id, m.uuid, { state: 'accepted', error: undefined });
      return;
    case 'items': case 'overlay': case 'interactions': case 'bg': {
      // One rule for both open conversations: the chat and the worker in its drawer (drawer.ts).
      const conv = applyEvent(state.conv, m), drawerConv = applyEvent(state.drawerConv, m);
      if (conv !== state.conv || drawerConv !== state.drawerConv) set({ conv, drawerConv });
      if (m.t === 'items') { const c = conv?.id === m.id ? conv : drawerConv?.id === m.id ? drawerConv : null; if (c) reconcile(m.id, c.items); }
      if (m.t === 'interactions' && m.list.length && document.visibilityState !== 'visible') notify(m.id, 'has a question for you');
      return;
    }
  }
}

// ---------- navigation ----------
/** Open a session; with `focus`, at that message (also when the session is already open). */
export function select(id: string | null, focus?: Focus) {
  if (state.phoneLocked && !openWhileLocked(id)) id = 'new';
  if (id === state.current && !focus) return;
  const prev = state.current;
  if (id !== prev) closeDrawer(); // the drawer belongs to the chat it opened in
  if (isSession(prev) && id === null) request({ t: 'unsub', id: prev });
  if (id !== prev) set({ current: id, conv: null });
  const hash = id ? (isSession(id) ? `#/s/${id}` : `#/${id}`) : '#/';
  if (location.hash !== hash) history.pushState(null, '', hash);
  if (isSession(id)) subscribe(id, focus);
}

export function routeFromHash() {
  const h = location.hash;
  const m = h.match(/^#\/s\/([0-9a-f-]{36})$/);
  const link = h.match(/^#\/new\?context=(\w[\w.:-]{0,63})$/)?.[1];
  let id = m ? m[1] : h === '#/new' || link ? 'new' : h === '#/fleet' ? 'fleet' : null;
  if (state.phoneLocked && !openWhileLocked(id)) { lockedAway = h; id = 'new'; history.replaceState(null, '', '#/new'); }
  if (id !== state.current) {
    closeDrawer();
    set({ current: id, conv: null });
    if (isSession(id)) subscribe(id);
  }
  if (link && !state.phoneLocked) void openLinked(link);
}

/**
 * Open a chat from the list, the search or an alert. A worker whose boss's chat is still there opens
 * that chat with the worker in the drawer beside it; any other chat (an orphaned worker too) opens itself.
 */
export function openSession(id: string, focus?: Focus) {
  const t = openTarget(id, state.sessions);
  if (!t.drawer) { select(id, focus); return; }
  select(t.select);
  openDrawer(t.drawer, focus);
}

// ---------- the worker drawer ----------
let peekSeq = 0;
/** Show this worker in the drawer beside the open chat (another worker there is replaced). */
export function openDrawer(id: string, focus?: Focus) {
  if (state.phoneLocked) { toast('Unlock your phone to open a worker.'); return; }
  if (state.drawerId === id && !focus) return;
  set({ drawerId: id, drawerConv: null });
  peek(id, focus);
}
/** Close the drawer. Safe to call when it is not open. */
export function closeDrawer() {
  const id = state.drawerId;
  if (!id) return;
  peekSeq++; // an answer still on its way is for a drawer that is gone
  set({ drawerId: null, drawerConv: null });
  void request({ t: 'unpeek', id });
}
/** Ask for the drawer's conversation (again, after a reset or a reconnect: what it shows stays while it loads). */
async function peek(id: string, focus?: Focus) {
  const seq = ++peekSeq;
  const prev = state.drawerConv?.id === id ? state.drawerConv : null;
  set({ drawerConv: { ...emptyConv(id, prev?.items ?? []), interactions: prev?.interactions ?? [], bg: prev?.bg ?? [], commands: prev?.commands ?? [], cut: prev?.cut ?? null, focus } });
  // Not connected yet: hello brings it back once the line is up.
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const r = await request({ t: 'peek', id, at: focus?.key, check: (state.outbox[id] ?? []).map((p) => p.uuid) });
  if (seq !== peekSeq || state.drawerId !== id) return; // closed or replaced meanwhile
  if (!r.ok) { toast(r.error, { level: 'error' }); set({ drawerConv: state.drawerConv && { ...state.drawerConv, loading: false } }); return; }
  if (focus && !r.found) toast('That message is no longer part of the conversation.');
  set({ drawerConv: { id, items: r.items, start: r.start, loading: false, overlay: r.overlay, interactions: r.interactions ?? [], bg: r.bg ?? [], commands: r.commands ?? [], cut: r.cut ?? null, focus: r.found ? focus : undefined } });
  reconcile(id, [...r.items, ...(r.arrived ?? []).map((key: string) => ({ key }) as Item)]);
  markSeen(id);
}

// A link to a chat about one thing (#/new?context=<id>): the session already started with that
// background, else New with it attached. Nothing starts until the first message is sent.
let linkSeq = 0;
/** The new-session draft without what a link attached, and without the name it filled in. */
const detached = (s: State) => ({
  linked: null,
  newDraft: { ...s.newDraft, contextId: s.linked && s.newDraft.contextId === s.linked.id ? null : s.newDraft.contextId, name: s.linked && s.newDraft.name === s.linked.name ? '' : s.newDraft.name },
});
async function openLinked(id: string) {
  const seq = ++linkSeq; // a later link or Remove outdates this answer
  // What an earlier link attached goes first: this one decides anew, also when it finds nothing.
  set((s) => ({ linking: true, ...detached(s) }));
  const j = await fetch(`/api/context?id=${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : null), () => null);
  if (seq !== linkSeq) return;
  set({ linking: false });
  if (location.hash !== `#/new?context=${id}`) return; // the owner went elsewhere meanwhile
  if (j?.session) {
    // In place of the link in history, so Back does not bounce through it.
    history.replaceState(null, '', `#/s/${j.session}`);
    routeFromHash();
  } else if (j?.context) {
    set((s) => ({ linked: j.context, newDraft: { ...s.newDraft, contextId: j.context.id, name: s.newDraft.name || j.context.name } }));
  } else {
    history.replaceState(null, '', '#/new');
    toast('What that link points at could not be found. This is a plain new session.', { level: 'error' });
  }
}
/** Open the chat about one thing the context command knows: the same as following a #/new?context=<id> link. */
export function openContext(id: string) {
  history.pushState(null, '', `#/new?context=${id}`);
  routeFromHash();
}
/** Take the linked background off the new session. */
export function unlink() {
  linkSeq++;
  set((s) => ({ linking: false, ...detached(s) }));
  if (location.hash !== '#/new') history.replaceState(null, '', '#/new');
}

const emptyConv = (id: string, items: Item[] = []): Conv => ({ id, items, start: 0, loading: true, overlay: null, interactions: [], bg: [], commands: [], cut: null });

let subSeq = 0;
async function subscribe(id: string, focus?: Focus) {
  const seq = ++subSeq; // a later subscribe (same session, other place) outdates this one's reply
  const prev = state.conv?.id === id ? state.conv : null;
  set({ conv: { ...emptyConv(id, prev?.items ?? []), interactions: prev?.interactions ?? [], bg: prev?.bg ?? [], commands: prev?.commands ?? [], cut: prev?.cut ?? null, focus } });
  // Not connected yet: the socket's open handler subscribes to the current session (at the same message).
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const r = await request({ t: 'sub', id, at: focus?.key, check: (state.outbox[id] ?? []).map((p) => p.uuid) });
  if (state.current !== id || seq !== subSeq) return;
  if (!r.ok) { toast(r.error, { level: 'error' }); set({ conv: state.conv && { ...state.conv, loading: false } }); return; }
  if (focus && !r.found) toast('That message is no longer part of the conversation.');
  set({ conv: { id, items: r.items, start: r.start, loading: false, overlay: r.overlay, interactions: r.interactions ?? [], bg: r.bg ?? [], commands: r.commands ?? [], cut: r.cut ?? null, focus: r.found ? focus : undefined } });
  reconcile(id, [...r.items, ...(r.arrived ?? []).map((key: string) => ({ key }) as Item)]);
  markSeen(id);
}

/** Older messages of an open conversation: the chat's (the default) or the drawer's worker. */
export async function loadEarlier(id: string | null = state.conv?.id ?? null) {
  const slot = id && state.drawerConv?.id === id && state.conv?.id !== id ? 'drawerConv' : 'conv';
  const c = state[slot];
  if (!c || c.id !== id || c.start <= 0 || c.loading) return;
  // Which opening of it this is: closed and opened again at the same place is another one.
  const gen = () => ({ seq: slot === 'conv' ? subSeq : peekSeq, id: state[slot]?.id ?? null, start: state[slot]?.start ?? null });
  const asked = gen();
  set({ [slot]: { ...c, loading: true } });
  const r = await request({ t: 'more', id: c.id, before: c.start });
  const now = state[slot];
  if (!now || !stillCurrent(asked, gen())) return; // reopened, replaced or moved meanwhile
  if (!r.ok) { set({ [slot]: { ...now, loading: false } }); return; }
  set({ [slot]: { ...now, items: [...r.items, ...now.items], start: r.start, loading: false } });
  reconcile(c.id, r.items);
}

const seenTimers = new Map<string, number>();
export function markSeen(id: string) {
  if (seenTimers.has(id)) return;
  seenTimers.set(id, window.setTimeout(() => { seenTimers.delete(id); request({ t: 'seen', id }); }, 400));
}

// ---------- session actions ----------
export function setDraft(id: string, d: Draft | null) {
  set((s) => { const drafts = { ...s.drafts }; if (d && (d.text || d.images.length || d.files.length)) drafts[id] = d; else delete drafts[id]; return { drafts }; });
  // Unsent text survives a reload on this device (images and files do not).
  try {
    const texts = Object.fromEntries(Object.entries(state.drafts).filter(([, v]) => v.text).map(([k, v]) => [k, v.text]));
    localStorage.setItem('sb.drafts', JSON.stringify(texts));
  } catch { /* storage unavailable */ }
}
try {
  const texts = JSON.parse(localStorage.getItem('sb.drafts') ?? '{}') as Record<string, string>;
  state = { ...state, drafts: Object.fromEntries(Object.entries(texts).map(([k, text]) => [k, { text, images: [], files: [] }])) };
} catch { /* storage unavailable */ }

/** The session a box's files are saved under ('new' = the session its first message will start). */
const sidFor = (box: string) => (box === 'new' ? state.newId : box);

/** Save one file for the box's next message. It shows in the box at once and can be sent once saved. */
export async function attachFile(box: string, f: File) {
  const key = crypto.randomUUID();
  const patch = (fn: (xs: DraftFile[]) => DraftFile[]) => {
    const d = state.drafts[box] ?? { text: '', images: [], files: [] };
    setDraft(box, { ...d, files: fn(d.files) });
  };
  const sid = sidFor(box);
  patch((xs) => [...xs, { key, name: f.name || 'file', size: f.size, sid }]);
  let r: any = null;
  try {
    const res = await fetch(`/api/sessions/${sid}/files?name=${encodeURIComponent(f.name || 'file')}`, { method: 'POST', body: f, credentials: 'same-origin' });
    r = await res.json().catch(() => ({ error: `Upload failed (${res.status})` }));
    if (!res.ok || !r.file) throw new Error(r.error ?? `Upload failed (${res.status})`);
  } catch (e: any) {
    patch((xs) => xs.filter((x) => x.key !== key));
    toast(`${f.name || 'File'}: ${e.message || 'upload failed'}`, { level: 'error' });
    return;
  }
  patch((xs) => xs.map((x) => (x.key === key ? { ...x, id: r.file.id, name: r.file.name, size: r.file.size } : x)));
}

// ---------- outbox ----------
function persistOutbox() {
  try {
    // Text and ids only; image data is too big to keep. After a reload nobody knows how
    // far a send got, so anything not yet confirmed counts as uncertain.
    const keep = Object.fromEntries(Object.entries(state.outbox).filter(([, v]) => v.length).map(([k, v]) => [k, v.map((p) => ({
      ...p, payload: [], images: [], state: p.state === 'sending' || p.state === 'sent' ? 'unknown' : p.state,
      imagesLost: p.imagesLost || p.payload.length > 0,
    }))]));
    localStorage.setItem('sb.outbox', JSON.stringify(keep));
  } catch { /* storage unavailable */ }
}
try { state = { ...state, outbox: JSON.parse(localStorage.getItem('sb.outbox') ?? '{}') }; } catch { /* storage unavailable */ }

function setOutbox(id: string, f: (xs: Pending[]) => Pending[]) {
  set((s) => {
    const xs = f(s.outbox[id] ?? []);
    const outbox = { ...s.outbox };
    if (xs.length) outbox[id] = xs; else delete outbox[id];
    return { outbox };
  });
  persistOutbox();
}
const patchPending = (id: string, uuid: string, patch: Partial<Pending>) =>
  state.outbox[id]?.some((p) => p.uuid === uuid) && setOutbox(id, (xs) => xs.map((p) => (p.uuid === uuid ? { ...p, ...patch } : p)));
/** A message whose id is in the transcript has arrived: drop it from the outbox. */
function reconcile(id: string, items: Item[]) {
  if (!state.outbox[id]?.length) return;
  const keys = new Set(items.map((i) => i.key));
  if (state.outbox[id].some((p) => keys.has(p.uuid))) setOutbox(id, (xs) => xs.filter((p) => !keys.has(p.uuid)));
}

export type SendOutcome = 'ok' | 'failed' | 'unknown';

/**
 * `as`: a new chat for this boss whatever the master switch says; only a spoken message that names one passes it (voice.ts).
 * `bg`: send to this chat without opening it (an id no chat has yet starts one), for the half of a spoken message that
 * calls the other boss too. A chat started that way takes the New screen's model, level and mode, and none of the rest.
 */
export async function sendMessage(text: string, images: Draft['images'], files: AttachedFile[] = [], uuid: string = crypto.randomUUID(), as?: 'claude' | 'gemini', bg?: string): Promise<SendOutcome> {
  const cur = bg ?? state.current;
  if (!cur) return 'failed';
  const isNewBg = !!bg && !state.sessions[bg];
  // The server holds this too (http.ts), for an unlocked chat this page has no row of.
  if (state.phoneLocked && !openWhileLocked(cur) && !isNewBg) { toast('Unlock your phone to use this chat.'); return 'failed'; }
  // Sent now, it would start without the background the link is about to attach.
  if (cur === 'new' && state.linking) { toast('Still loading what this link attaches. Send again in a moment.'); return 'failed'; }
  askNotifications();
  const pend: Pending = {
    uuid, text, images: images.map((i) => i.url), at: Date.now(), state: 'sending',
    payload: images.map(({ media_type, data }) => ({ media_type, data })),
    ...(files.length ? { files } : {}),
  };
  let id = cur;
  if (cur === 'new' || isNewBg) {
    // The session id is chosen here, so an uncertain first send can be retried as the same session.
    if (!bg) { id = state.newId; set({ newId: crypto.randomUUID() }); }
    const d = bg ? { ...state.newDraft, name: '', groupId: null, contextId: null, setupId: null } : state.newDraft;
    const locked = state.phoneLocked;
    if (locked) lockedIds.add(id);
    const g = (as ?? state.boss) === 'gemini'; // Gemini runs this one: its own model and level
    pend.isNew = { name: d.name.trim() || undefined, groupId: d.groupId || undefined, contextId: (!locked && d.contextId) || undefined, model: (g ? d.gmodel : d.model) || undefined, effort: (g ? d.geffort : d.effort) || undefined, mode: locked ? 'locked' : d.mode || undefined, setupId: (!locked && d.setupId) || undefined, ...(as ? { boss: as } : {}) };
    if (!bg) set({ newDraft: { ...d, name: '', groupId: null, contextId: null, setupId: null }, linked: null });
    setOutbox(id, () => [pend]);
    if (!bg) select(id);
  } else {
    setOutbox(id, (xs) => [...xs, pend]);
  }
  return deliver(id, pend);
}

/** Send into this existing chat whatever is open (the drawer's worker): never into the open chat by default. */
export function sendMessageTo(id: string, text: string, images: Draft['images'] = [], files: AttachedFile[] = []): Promise<SendOutcome> {
  if (!state.sessions[id]) { toast('That chat is not in the list any more.', { level: 'error' }); return Promise.resolve('failed'); }
  return sendMessage(text, images, files, crypto.randomUUID(), undefined, id);
}

async function deliver(id: string, pend: Pending): Promise<SendOutcome> {
  const r = await request({
    t: pend.isNew ? 'new' : 'send', id, uuid: pend.uuid, text: pend.text, images: pend.payload, files: (pend.files ?? []).map((f) => ({ id: f.id, sid: f.sid })),
    ...(pend.isNew ?? {}),
  });
  const outcome: SendOutcome = r.ok ? 'ok' : r.lost || r.ambiguous ? 'unknown' : 'failed';
  const cur = state.outbox[id]?.find((p) => p.uuid === pend.uuid);
  if (cur) {
    if (r.duplicate) setOutbox(id, (xs) => xs.filter((p) => p.uuid !== pend.uuid));
    else patchPending(id, pend.uuid, { state: outcome === 'ok' ? (cur.state === 'accepted' ? 'accepted' : 'sent') : outcome, error: r.error });
  }
  if (!r.ok) toast(r.error, { level: 'error' });
  return outcome;
}

/** Send a failed or uncertain message again under its original id (duplicates are dropped). */
export function retryPending(id: string, uuid: string) {
  const p = state.outbox[id]?.find((x) => x.uuid === uuid);
  if (!p || p.imagesLost) return;
  patchPending(id, uuid, { state: 'sending', error: undefined });
  deliver(id, { ...p, state: 'sending' });
}

export const dropPending = (id: string, uuid: string) => setOutbox(id, (xs) => xs.filter((p) => p.uuid !== uuid));

async function action(t: string, id: string, okText?: string) {
  const r = await request({ t, id });
  if (!r.ok) toast(r.error, { level: 'error' });
  else if (okText) toast(okText);
  return r.ok as boolean;
}
export const interrupt = (id: string) => action('interrupt', id);
export const stopProcess = (id: string) => action('stop', id, 'Stopped. Sending a message starts it again.');
export async function takeOver(id: string, force = false): Promise<boolean> {
  const r = await request({ t: 'takeover', id, force });
  if (r.ok) { toast('Taken over. It runs here now.'); return true; }
  // Something would be lost (background tasks): ask, then repeat with force.
  if (r.confirm && window.confirm(r.confirm)) return takeOver(id, true);
  if (!r.confirm) toast(r.error, { level: 'error' });
  return false;
}
export async function takeOverAll() {
  const r = await request({ t: 'takeoverAll' });
  if (!r.ok) { toast(r.error, { level: 'error' }); return; }
  const skipped = (r.skipped as { title: string; why: string }[]).map((x) => `${x.title} (${x.why})`);
  toast(`Took over ${r.taken.length}.${skipped.length ? ` Left in the terminal: ${skipped.join('; ')}.` : ''}`);
}
export async function answer(id: string, requestId: string, response: { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }) {
  if (state.phoneLocked) { toast('Unlock your phone to answer.'); return false; }
  const r = await request({ t: 'respond', id, requestId, response });
  if (!r.ok) toast(r.error, { level: 'error' });
  return r.ok as boolean;
}
// The System health panel's buttons.
const RETRIED: Record<string, string> = { queued: 'Retrying now', running: 'Already retrying', missing: 'No longer waiting', stopped: 'The hub is restarting. Try again in a moment.' };
export async function retryHealthEffect(kind: DeliveryIssue['kind'], key: string) {
  const r = await request({ t: 'healthRetry', kind, key });
  if (r.ok) toast(RETRIED[r.status] ?? 'Retrying now'); else toast(r.error, { level: 'error' });
}
const CANCELLED: Record<string, string> = { cancelled: 'Retry cancelled', stopping: 'Retry already started; stop requested', missing: 'No longer waiting' };
/** Calls off a worker's automatic retry, or asks for a stop when it has just gone out. */
export async function cancelWorkerRetry(workerId: string) {
  if (state.phoneLocked) { toast('Unlock your phone to manage system health.'); return; }
  const r = await request({ t: 'healthCancelRetry', key: workerId });
  if (r.ok) toast(CANCELLED[r.status] ?? 'Retry cancelled'); else toast(r.error, { level: 'error' });
}
export async function dismissHealthCrash(id: string) {
  const r = await request({ t: 'healthDismiss', id });
  if (!r.ok) toast(r.error, { level: 'error' });
}
export async function refreshHealthRules() {
  const r = await request({ t: 'healthRefreshRules' });
  if (r.ok) toast(`Gemini rules refreshed. New ${nameOf('gemini')} chats start with them.`); else toast(r.error, { level: 'error' });
}
/** Both texts of the rule sheet. Null when the phone is locked, or locked before they came. Throws what went wrong otherwise. */
export const loadRulesPreview = (): Promise<RulesPreview | null> => rulesGuard.run((signal) => fetch('/api/rules/preview', { signal }).then(async (r) => {
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(j?.error ?? 'The rules could not be loaded.');
  return j as RulesPreview;
}, () => { throw new Error('The rules could not be loaded.'); }));
// Model, effort, permission mode: saved for the session and applied at once if it is running here.
export async function retryClaude(id: string) {
  const r = await request({ t: 'retryClaude', id });
  if (r.ok) toast('The next message will try Claude, with this conversation’s context.'); else toast(r.error, { level: 'error' });
}
// A pick by hand turns auto-pick off for that session.
const pinned = (id: string) => (state.sessions[id]?.autoRoute ? '. Auto-pick is off for this chat.' : '');
export async function setModel(id: string, model: string) {
  const off = pinned(id);
  const r = await request({ t: 'model', id, model: model || 'default' });
  if (r.ok) toast(`Model: ${model || 'default'}${off}`); else toast(r.error, { level: 'error' });
}
export async function setEffort(id: string, effort: string) {
  const off = pinned(id);
  const r = await request({ t: 'effort', id, effort: effort || 'default' });
  if (r.ok) toast(`Effort: ${effort || 'default'}${off}`); else toast(r.error, { level: 'error' });
}
export async function setAutoRoute(id: string, on: boolean) {
  const r = await request({ t: 'autoroute', id, on });
  if (r.ok) toast(on ? 'Auto-pick on: each message gets the model and effort it needs.' : 'Auto-pick off: this chat keeps its model and effort.'); else toast(r.error, { level: 'error' });
}
export async function setMode(id: string, mode: string) {
  if (state.phoneLocked) { toast('Unlock your phone to change this.'); return; }
  const r = await request({ t: 'mode', id, mode });
  if (r.ok) toast(mode === 'plan' ? 'Plan mode: Claude plans first and asks you to approve.' : `Permissions: ${modeLabel(mode)}`); else toast(r.error, { level: 'error' });
}
export async function setAutoCompact(id: string, on: boolean) {
  const r = await request({ t: 'autocompact', id, on });
  if (r.ok) toast(on ? 'Auto-compact on for this session.' : 'Auto-compact off for this session.'); else toast(r.error, { level: 'error' });
}
export async function stopTask(id: string, taskId: string) {
  const r = await request({ t: 'stopTask', id, taskId });
  if (!r.ok) toast(r.error, { level: 'error' });
}
/**
 * A new session that knows everything said in this one up to `at` (an item key; none = now),
 * then goes its own way. The server makes it, this opens it; the first message sent there is
 * where it parts from its parent.
 */
export async function branch(id: string, at?: string) {
  const newId = crypto.randomUUID();
  const r = await request({ t: 'branch', id, newId, at });
  if (!r.ok) { toast(r.error, { level: 'error' }); return; }
  undoable(`Branched from “${state.sessions[id]?.title ?? 'the session'}”. It knows everything up to there; your first message here is where it parts ways.`, r);
  select(newId);
}
/** A session in its own window, for side by side work. */
export function openWindow(id: string) {
  window.open(`${location.origin}/#/s/${id}`, `sb-${id}`, 'popup=yes,width=980,height=1100');
}

// Desktop/phone notification when a session wants the owner and they are looking elsewhere.
// With alerts switched on for this device the daemon's push says it instead (once, also with
// the app closed), so the page stays quiet.
function notify(id: string, what: string) {
  try {
    if (state.alerts === 'on' || !('Notification' in window) || Notification.permission !== 'granted') return;
    const title = state.sessions[id]?.title ?? 'A session';
    const n = new Notification(`${title} ${what}`, { tag: `sb-${id}`, icon: '/icon-192.png' });
    n.onclick = () => { window.focus(); openSession(id); n.close(); };
  } catch { /* not supported */ }
}
export function askNotifications() {
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch { /* not supported */ }
}
export const openInTerminal = (id: string) => action('terminal', id, 'Opened in a new Konsole tab.');

// ---------- alerts with the app closed (Web Push), per device ----------
// The choice lives on the device: only "on" re-registers after a new sign-in, so a failed
// browser unsubscribe can never switch alerts back on.
const ALERTS_FLAG = 'sb.alerts';
const pushReg = () => ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window ? navigator.serviceWorker.ready : null);

// One at a time, in the order asked: a sync still under way can never undo a later "off".
let alertsTurn: Promise<unknown> = Promise.resolve();
const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
  const p = alertsTurn.then(fn, fn);
  alertsTurn = p.catch(() => {});
  return p;
};

/** On load and after every reconnect: where this device stands, and its subscription re-sent so it follows the current sign-in. */
const syncAlerts = () => inTurn(async () => {
  const reg = await pushReg();
  if (!reg || !state.pushKey) { set({ alerts: null }); return; }
  const sub = localStorage.getItem(ALERTS_FLAG) === 'on' && Notification.permission === 'granted' ? await reg.pushManager.getSubscription() : null;
  const ok = !!sub && !!(await quietPost('/api/push/subscribe', sub.toJSON()).catch(() => null));
  set({ alerts: ok ? 'on' : 'off' });
});

export const setAlerts = (on: boolean) => inTurn(async () => {
  const reg = await pushReg();
  if (!reg) return;
  if (!on) {
    const sub = await reg.pushManager.getSubscription();
    // Either side forgetting is enough: the daemon stops sending, or the browser's push
    // service refuses the next alert and the daemon drops the device then.
    const daemon = !sub || !!(await quietPost('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => null));
    const browser = !sub || (await sub.unsubscribe().catch(() => false));
    if (!daemon && !browser) { toast('Could not switch alerts off just now (no connection?). They are still on; try again.', { level: 'error' }); return; }
    localStorage.removeItem(ALERTS_FLAG);
    set({ alerts: 'off' });
    toast('Alerts are off for this device.');
    return;
  }
  if ((await Notification.requestPermission()) !== 'granted') { toast('Notifications are blocked for this site in the browser, so alerts cannot be switched on.', { level: 'error' }); return; }
  let sub: PushSubscription;
  try {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: state.pushKey });
  } catch (e: any) {
    toast(`This browser could not register for alerts (${e.message}). In Brave, switch on "Use Google services for push messaging" in its privacy settings.`, { level: 'error' });
    return;
  }
  if (!(await post('/api/push/subscribe', sub.toJSON()))) return;
  localStorage.setItem(ALERTS_FLAG, 'on');
  set({ alerts: 'on' });
  toast('Alerts are on for this device: when a session finishes or needs an answer.');
});

export async function testAlert() {
  const sub = await (await pushReg())?.pushManager.getSubscription();
  const j = sub && (await post('/api/push/test', { endpoint: sub.endpoint }));
  if (!j) return;
  if (j.status === 201) toast('Test alert sent. It should show within a few seconds.');
  else toast(j.status ? `The push service refused the test alert (${j.status}). Switch alerts off and on again.` : 'The push service could not be reached.', { level: 'error' });
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (ev) => {
    // An alert was tapped while a window was open: show that session.
    if (typeof ev.data?.open === 'string') openSession(ev.data.open);
    // Before showing an alert the worker asks: is that session on screen, in front of the owner?
    if (typeof ev.data?.watching === 'string') ev.ports[0]?.postMessage((state.current === ev.data.watching || state.drawerId === ev.data.watching) && document.visibilityState === 'visible' && document.hasFocus());
  });
}

// ---------- edits (REST, undoable) ----------
async function quietPost(path: string, body: object, signal?: AbortSignal) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j;
}
/** Flip the master switch. Every device hears of it from the server. */
export async function setBoss(boss: 'claude' | 'gemini') {
  const j = await post('/api/boss', { boss });
  if (j) { set({ boss: j.boss }); const b = j.boss === 'gemini' ? 'gemini' : 'claude'; toast(`${fullNameOf(b)} is the boss. New chats run with ${nameOf(b)}; open chats keep their boss.`); }
}
/** A saved setup's choices go into the new-chat form, where they can still be changed; its extra instruction goes with the chat. */
export function applySetup(id: string | null) {
  const s = state.setups.find((x) => x.id === id);
  if (!s) { setNewDraft({ setupId: null }); return; }
  const mode = s.mode ?? 'bypassPermissions';
  setNewDraft(s.boss === 'gemini' ? { setupId: s.id, mode, ...(s.model ? { gmodel: s.model } : {}), ...(s.effort ? { geffort: s.effort } : {}) }
    : { setupId: s.id, mode, model: s.model ?? '', effort: s.effort ?? '' });
}
export async function saveSetup(setup: Partial<Setup>, signal?: AbortSignal) {
  try {
    const j = await quietPost('/api/setups', { setup }, signal);
    if (signal?.aborted) return false;
    toast('Setup saved.');
    return !!j;
  } catch (e: any) {
    if (signal?.aborted || e?.name === 'AbortError') return false;
    toast(e.message, { level: 'error' });
    return false;
  }
}
export async function deleteSetup(id: string) {
  if (await post('/api/setups/delete', { id })) toast('Setup deleted.');
}
export async function clearHeartbeat(id: string) {
  const r = await request({ t: 'heartbeat', id });
  if (r.ok) toast('Heartbeat ended.'); else toast(r.error, { level: 'error' });
}
export async function post(path: string, body: object) {
  try {
    return await quietPost(path, body);
  } catch (e: any) {
    toast(e.message, { level: 'error' });
    return null;
  }
}
function undoable(label: string, j: any) {
  if (!j) return null;
  lastUndo = j.undo;
  toast(label, { undo: j.undo });
  return j;
}
export const rename = async (id: string, name: string) => undoable(name.trim() ? `Renamed to “${name.trim()}”` : 'Name cleared', await post(`/api/sessions/${id}/name`, { name }));
export const moveToGroup = async (id: string, groupId: string | null) => {
  const g = state.groups.find((x) => x.id === groupId);
  return undoable(g ? `Moved to ${g.name}` : 'Removed from group', await post(`/api/sessions/${id}/group`, { groupId }));
};
export const setPinned = async (id: string, pinned: boolean) => undoable(pinned ? 'Pinned' : 'Unpinned', await post(`/api/sessions/${id}/pin`, { pinned }));
export const setArchived = async (id: string, archived: boolean) => undoable(archived ? 'Archived' : 'Restored', await post(`/api/sessions/${id}/archive`, { archived }));
export const setDone = async (id: string, done: boolean) => undoable(done ? 'Marked done' : 'Marked not done', await post(`/api/sessions/${id}/done`, { done }));
/** Closed, unpinned sessions untouched for `days`: the same rule the server applies. */
export const idleFor = (s: Session, days: number) => !s.archived && !s.pinned && !s.automation && s.where === 'closed' && s.status === 'closed' && s.lastAt > 0 && Date.now() - s.lastAt > days * 86400_000;
export const archiveIdle = async (days: number) => {
  const j = await post('/api/sessions/archive-idle', { days });
  return undoable(`Archived ${j?.count ?? 0} idle session${j?.count === 1 ? '' : 's'}`, j);
};
export const createGroup = async (name: string) => {
  const j = await post('/api/groups', { name });
  undoable(`Created group ${name}`, j);
  return j?.id as string | undefined;
};
export const renameGroup = async (id: string, name: string) => undoable(`Renamed group to ${name}`, await post(`/api/groups/${id}/name`, { name }));
export const deleteGroup = async (id: string) => {
  const g = state.groups.find((x) => x.id === id);
  return undoable(`Deleted group ${g?.name ?? ''}`.trim(), await post(`/api/groups/${id}/delete`, {}));
};
export const reorderGroups = async (ids: string[]) => undoable('Reordered groups', await post('/api/groups/order', { ids }));

export async function undo(token: string, isRedo = false) {
  const j = await post('/api/undo', { token });
  if (!j) return;
  lastUndo = j.redo;
  toast(`${isRedo ? 'Redone' : 'Undone'}: ${j.label}`, { undo: j.redo, redo: !isRedo });
}
export function undoLast() { if (lastUndo) undo(lastUndo); }

// ---------- ui prefs ----------
// The list filters as you type; what the words match inside conversations follows shortly after.
let searchTimer = 0;
let searchAbort: AbortController | null = null;
export function setQuery(query: string) {
  set({ query });
  clearTimeout(searchTimer);
  searchAbort?.abort();
  const q = query.trim();
  if (q.length < 2) { set({ hits: null }); return; }
  searchTimer = window.setTimeout(async () => {
    searchAbort = new AbortController();
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: searchAbort.signal });
      set({ hits: r.ok ? { q, ...(await r.json()) } : { q, sessions: [], indexing: 0, failed: true } });
    } catch (e: any) {
      // Superseded by newer typing: its own answer follows. Anything else: say so, never leave old matches up.
      if (e?.name !== 'AbortError') set({ hits: { q, sessions: [], indexing: 0, failed: true } });
    }
  }, 250);
}
export function setSidebarTab(sidebarTab: SidebarTab) { set({ sidebarTab }); persistUi(); }
export function toggleCollapsed(key: string) { set((s) => ({ collapsed: { ...s.collapsed, [key]: !(s.collapsed[key] ?? key === 'others') } })); persistUi(); }
export const toggleArchived = () => set((s) => ({ showArchived: !s.showArchived }));
export const toggleOlder = (key: string) => set((s) => ({ showOlder: { ...s.showOlder, [key]: !s.showOlder[key] } }));
export const setNewDraft = (d: Partial<State['newDraft']>) => { set((s) => ({ newDraft: { ...s.newDraft, ...d } })); persistUi(); };
/** Ask what a new session can be started with. A pick that is gone from the list is dropped (one a link attached stays). */
export async function loadContexts() {
  const contexts: State['contexts'] = await fetch('/api/contexts').then((r) => (r.ok ? r.json() : null)).then((j) => j?.contexts ?? null, () => null);
  set((s) => ({ contexts, newDraft: s.newDraft.contextId === s.linked?.id || contexts?.items.some((it) => it.id === s.newDraft.contextId) ? s.newDraft : { ...s.newDraft, contextId: null } }));
}

// ---------- usage ----------
/** The week's Claude work by model and the other tools. `fresh` asks the tools again now (the daemon still spaces that out). Null = could not be read. */
export const loadUsage = (fresh = false): Promise<Usage | null> =>
  fetch(`/api/usage${fresh ? '?fresh=1' : ''}`).then((r) => (r.ok ? r.json() : null), () => null);

// ---------- fleet ----------
const FLEET_EVERY = 5 * 60_000;
let fleetAsked = 0;
/** Read what the owner's other systems did. `fresh` asks their command again now (the daemon still spaces that out). False = the daemon could not be reached: what was read before stays, with its age. */
export async function loadFleet(fresh = false) {
  fleetAsked = Date.now();
  const j = await fetch(`/api/fleet${fresh ? '?fresh=1' : ''}`).then((r) => (r.ok ? r.json() : null), () => null);
  if (j) set({ fleet: j.fleet });
  return !!j;
}
// Kept current while the page is looked at, and brought up to date when it is looked at again.
const fleetDue = () => { if (state.fleet !== null && state.connected && document.visibilityState === 'visible' && Date.now() - fleetAsked >= FLEET_EVERY) void loadFleet(); };
setInterval(fleetDue, 60_000);
document.addEventListener('visibilitychange', fleetDue);

// ---------- devices (phone access over the public hostname) ----------
export async function loadDevices(): Promise<{ publicOrigin: string; devices: Device[]; via: string } | null> {
  try {
    const r = await fetch('/api/devices');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } catch (e: any) { toast(e.message, { level: 'error' }); return null; }
}
export const pairDevice = () => post('/api/devices/pair', {}) as Promise<{ url: string; expiresAt: number; qr: string } | null>;
export async function removeDevice(id: string) {
  const j = await post(`/api/devices/${encodeURIComponent(id)}/remove`, {});
  if (j) toast('Device removed. Its sessions are signed out.');
  return !!j;
}
export async function signOutHere() {
  // The daemon drops this sign-in's alerts with the sign-out; the browser's side goes too.
  localStorage.removeItem(ALERTS_FLAG);
  try { (await (await pushReg())?.pushManager.getSubscription())?.unsubscribe(); } catch { /* going anyway */ }
  try { await fetch('/auth/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch { /* going anyway */ }
  location.href = '/auth/';
}
