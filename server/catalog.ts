// The session list. Merges what was said (transcripts), who holds each session now
// (Claude's registry), what Switchboard runs (engine) and the owner's names and groups (db).
// Also owns open conversations, fed by the same incremental reader as the list.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config, projectDirFor } from './config.ts';
import { files as fileCache, prefs, owners, baseline, progressDb, origins } from './db.ts';
import { shown as progressShown, type Verdict } from './progress.ts';
import { readLines, readAt, parse } from './jsonl.ts';
import { Conversation, MetaAcc, promptTitle, pictureIn } from './transcript.ts';
import type { Change, SessionMeta } from './transcript.ts';
import type { Registry } from './registry.ts';
import type { Engine } from './engine.ts';
import { DEFAULT_MODE, LOCKED, storedMode } from './launch.ts';
import { CODEX_DEFAULT_MODEL, providerDir, journalPath, readProviderState, sessionBoss, type Boss } from './provider-state.ts';
import { touch as touchSearch, invalidate as invalidateSearch } from './search.ts';
import { heartbeats, settling, summarizeInteraction, workerRetryView, type WorkerRetryView } from './crew.ts';

const beatOf = (id: string) => { const hb = heartbeats.get(id); return hb ? { every: hb.every, until: hb.until } : null; };

export type SessionView = {
  boss?: Boss;                  // who runs it, for good; its provider can be another one for a while (Codex, while a Claude limit is used up)
  provider?: 'claude' | 'codex' | 'gemini'; retryAt?: number | null; codexThreadId?: string | null;
  id: string;
  title: string;
  name: string | null;          // Switchboard name (wins)
  claudeTitle: string;          // Claude's own title (custom or auto)
  liveName: string;             // registry name, e.g. <user>-e9
  firstPrompt: string;
  lastPrompt: string;
  groupId: string | null;
  pinned: boolean;
  archived: boolean;
  cwd: string;
  firstAt: number;
  lastAt: number;
  lastAsstAt: number;
  nPrompts: number;
  where: 'here' | 'terminal' | 'background' | 'headless' | 'closed';
  status: 'busy' | 'idle' | 'waiting' | 'starting' | 'stopping' | 'closed';
  pid: number | null;
  unread: boolean;
  error: string | null;
  automation: boolean;
  createdHere: boolean;
  hasTranscript: boolean;
  model: string;
  mode: string;                 // permission mode: live while running here, else what it will launch with
  baseMode: string;             // the stored launch mode (what leaving plan mode returns to)
  effort: string;               // '' = claude's default
  bgTasks: number;              // background tasks still running in whichever process holds it
  asking: string | null;        // tool name of a question waiting for the owner (AskUserQuestion, ExitPlanMode, ...)
  askingSummary: string | null; // that question on one line
  settling: boolean;            // a worker whose turn ended: its finish waits for background tasks (crew.ts)
  retrying: WorkerRetryView | null; // a worker whose turn a temporary error cut off, being tried again (crew.ts)
  ctx: number | null;           // context fill in percent, claude's last reading; null = not known (not running here)
  ctxUsed: number;
  ctxMax: number;
  compacting: boolean;
  autoCompact: boolean;         // false = switched off for this session
  context: string | null;       // what the session was started with background on (context.ts)
  branchOf: string | null;      // the session this one was branched from
  autoRoute: boolean | null;    // auto-pick chooses model and effort per message (null = auto-pick is off here)
  routeNote: string | null;     // its last pick and why
  branchAt: string | null;      // the entry it was cut at: the last one it inherits
  progress: Verdict | null;     // how its end reads once it has been quiet a while (progress.ts); null = not read yet or new activity since
  markedDone: boolean;          // the owner marked it done, and nothing has happened in it since
  workerOf: string | null;      // the chat whose boss started this one as a worker (crew.ts)
  workerPolicy: number | null;  // a worker running here: the limits its process was started under (worker-policy.ts), 0 = from before there were any; null = none runs here, and the next one gets today's
  heartbeat: { every: number; until: number } | null; // a recurring nudge set in this chat: minutes between beats, and when it ends
};

type FileState = {
  id: string;
  path: string;
  size: number;
  offset: number;
  acc: MetaAcc;
  conv: Conversation | null;
  lock: Promise<void>;
  persistTimer: NodeJS.Timeout | null;
};

const ROOT = () => path.join(config.claudeDir, 'projects');

export class Catalog extends EventEmitter {
  private byId = new Map<string, FileState>();
  private dirs = new Set<string>();
  private watched = new Set<string>();
  private subs = new Map<string, number>();
  private last = new Map<string, string>();
  private touchTimers = new Map<string, NodeJS.Timeout>();
  private registry: Registry;
  private engine: Engine;

  constructor(registry: Registry, engine: Engine) {
    super();
    this.registry = registry;
    this.engine = engine;
  }

  async start() {
    fs.mkdirSync(providerDir(config.dataDir), { recursive: true, mode: 0o700 });
    this.addDir(providerDir(config.dataDir));
    this.addDir(projectDirFor(config.defaultCwd));
    for (const p of prefs.all()) if (p.cwd) this.addDir(projectDirFor(p.cwd));
    // New project folders (first session launched somewhere new) show up here.
    try { fs.watch(ROOT(), () => { for (const d of this.dirs) this.watchDir(d); }); } catch { /* no projects dir yet */ }
    for (const d of this.dirs) await this.scanDir(d);
    this.registry.on('change', (ids: Set<string>) => { for (const id of ids) { this.adoptRegistryFile(id); this.touch(id); } });
    for (const r of this.registry.rows) this.adoptRegistryFile(r.sessionId);
    this.engine.on('state', (id: string) => (id === '*' ? this.touchAll() : this.touch(id)));
  }

  addDir(dir: string) {
    if (this.dirs.has(dir)) return;
    this.dirs.add(dir);
    this.watchDir(dir);
  }

  private watchDir(dir: string) {
    if (this.watched.has(dir) || !fs.existsSync(dir)) return;
    this.watched.add(dir);
    fs.watch(dir, (_ev, name) => {
      if (name && name.endsWith('.jsonl')) this.update(path.join(dir, name.toString()));
    });
    this.scanDir(dir);
  }

  private async scanDir(dir: string) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return; }
    for (const n of names) await this.update(path.join(dir, n));
  }

  /** Sessions held by a live process in a folder we do not watch (e.g. claude started in ~/projects/x). */
  private adoptRegistryFile(id: string) {
    if (this.byId.has(id)) return;
    const row = this.registry.forSession(id)[0];
    if (!row?.cwd) return;
    const dir = projectDirFor(row.cwd);
    const p = path.join(dir, `${id}.jsonl`);
    if (!fs.existsSync(p)) return;
    if (!this.dirs.has(dir) && !this.watched.has(p)) {
      this.watched.add(p);
      try { fs.watch(p, () => this.update(p)); } catch { /* gone again */ }
    }
    this.update(p);
  }

  private state(p: string): FileState {
    const id = path.basename(p, '.jsonl');
    let f = this.byId.get(id);
    if (f && f.path === p) return f;
    if (f?.conv) this.emit('conv', id, { reset: true });
    const cached = fileCache.get(p);
    f = {
      id, path: p, size: cached?.size ?? 0, offset: cached?.offset ?? 0,
      acc: new MetaAcc(cached ? (JSON.parse(cached.meta) as SessionMeta) : undefined, prefs.get(id)?.branch_at ?? null, origins.get),
      conv: null, lock: Promise.resolve(), persistTimer: null,
    };
    this.byId.set(id, f);
    return f;
  }

  private locked(f: FileState, fn: () => Promise<void>) {
    const next = f.lock.then(fn, fn);
    f.lock = next.catch(() => {});
    return next;
  }

  /** Read whatever was appended since last time; feed the list and any open conversation. */
  update(p: string): Promise<void> {
    if (!p.endsWith('.jsonl')) return Promise.resolve();
    const mixed = journalPath(config.dataDir, path.basename(p, '.jsonl'));
    if (p !== mixed && fs.existsSync(mixed)) p = mixed;
    touchSearch(p); // the search index follows by itself, with its own idea of what it has read
    const f = this.state(p);
    return this.locked(f, async () => {
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        // Deleted (claude purge, or by hand): forget it.
        if (this.byId.get(f.id) === f) this.byId.delete(f.id);
        fileCache.remove(p);
        this.touch(f.id);
        return;
      }
      if (st.size < f.offset) {
        // Rewritten (not appended): start over.
        f.offset = 0;
        f.acc = new MetaAcc(undefined, prefs.get(f.id)?.branch_at ?? null, origins.get);
        if (f.conv) { f.conv = new Conversation(origins.get); this.emit('conv', f.id, { reset: true }); }
      }
      if (st.size === f.offset) { f.size = st.size; return; }
      const changes: Change[] = [];
      f.offset = await readLines(p, f.offset, (line, at, bytes) => {
        const e = parse(line);
        if (!e) return;
        f.acc.consume(e);
        const ch = f.conv?.consume(e, [at, bytes]);
        if (ch) changes.push(ch);
      });
      f.size = st.size;
      if (!f.conv && (this.subs.get(f.id) ?? 0) > 0) {
        // Someone is looking at a session whose transcript just appeared.
        await this.load(f);
        changes.length = 0;
        changes.push({ reset: true });
      }
      for (const ch of mergeChanges(changes)) this.emit('conv', f.id, ch);
      this.persist(f);
      this.touch(f.id);
    });
  }

  /** Read this session's transcript again from the start: what is known about its messages changed (origins), not the file. */
  async invalidate(id: string): Promise<void> {
    invalidateSearch(id);
    progressDb.remove(id); // judged on the old reading; their own Mark done (prefs.done_at) stays
    fileCache.removeSession(id); // also for a session not found yet: finding it later must not bring the old reading back
    const f = this.byId.get(id);
    if (!f) return;
    await this.locked(f, async () => {
      // Again, now that nothing else is reading it: a reading that was under way may have been stored, or be about to be.
      if (f.persistTimer) { clearTimeout(f.persistTimer); f.persistTimer = null; }
      fileCache.removeSession(id);
      f.offset = 0;
      f.size = 0;
      f.acc = new MetaAcc(undefined, prefs.get(id)?.branch_at ?? null, origins.get);
      if (f.conv) { f.conv = null; this.emit('conv', id, { reset: true }); }
    });
    await this.update(f.path);
  }

  private persist(f: FileState) {
    if (f.persistTimer) return;
    f.persistTimer = setTimeout(() => {
      f.persistTimer = null;
      fileCache.put(f.path, f.id, f.size, 0, f.offset, f.acc.m);
    }, 2000);
  }

  private async load(f: FileState) {
    const conv = new Conversation(origins.get);
    await readLines(f.path, 0, (line, at, bytes) => conv.consume(parse(line), [at, bytes]), f.offset);
    f.conv = conv;
  }

  /** The parsed conversation for a one-off read (progress.ts): the live one when it is loaded, else parsed now and not kept. */
  async snapshot(id: string): Promise<Conversation | null> {
    const f = this.byId.get(id);
    if (!f) return null;
    let conv: Conversation | null = null;
    await this.locked(f, async () => {
      if (f.conv) { conv = f.conv; return; }
      const c = new Conversation(origins.get);
      await readLines(f.path, 0, (line, at, bytes) => c.consume(parse(line), [at, bytes]), f.offset);
      conv = c;
    });
    return conv;
  }

  /** A viewer starts watching this session (keeps its conversation parsed and live). */
  open(id: string): Promise<Conversation | null> {
    this.subs.set(id, (this.subs.get(id) ?? 0) + 1);
    return this.conv(id);
  }

  /** The parsed conversation, loading it if needed. Null while there is no transcript yet. */
  async conv(id: string): Promise<Conversation | null> {
    const f = this.byId.get(id);
    if (!f) return null;
    await this.locked(f, async () => { if (!f.conv) await this.load(f); });
    return f.conv;
  }

  close(id: string) {
    const n = (this.subs.get(id) ?? 1) - 1;
    if (n > 0) { this.subs.set(id, n); return; }
    this.subs.delete(id);
    // Keep the parsed conversation a while; switching back and forth is common.
    setTimeout(() => {
      const f = this.byId.get(id);
      if (f && !this.subs.has(id)) f.conv = null;
    }, 5 * 60_000).unref();
  }

  transcriptPath(id: string) { return this.byId.get(id)?.path ?? null; }

  /** For a branch whose conversation is loaded: the key of the last item it inherited (null otherwise). */
  cutFor(id: string): string | null {
    const at = prefs.get(id)?.branch_at;
    const conv = this.byId.get(id)?.conv;
    return at && conv ? conv.cutKey(at) : null;
  }

  private picturing: Promise<void> = Promise.resolve();
  /**
   * One picture out of a session's transcript, by its name in an item ("<entry id>/<n>"): read
   * from the file when asked for. Null when there is no such picture. A transcript replaced
   * behind our back fails the id check, so the wrong picture is never handed out.
   */
  picture(id: string, uuid: string, n: number): Promise<{ type: string; bytes: Buffer } | null> {
    // SHORTCUT: one at a time, each parsing its whole entry (a message can carry 8 pictures of
    // 5 MB, a line of some 56 MB), so only one entry is ever being parsed. The pictures
    // themselves stay in memory only until they are sent. Keep the last entry parsed if a
    // message with many large pictures opens slowly.
    const next = this.picturing.then(async () => {
      const f = this.byId.get(id);
      const span = (await this.conv(id))?.span(uuid);
      const e = f && span ? await readAt(f.path, ...span) : null;
      return e?.uuid === uuid ? pictureIn(e, n) : null;
    });
    this.picturing = next.then(() => {}, () => {}); // the queue keeps neither the picture nor a failure
    return next;
  }

  /** Open on at least one screen right now. */
  viewing(id: string) { return (this.subs.get(id) ?? 0) > 0; }

  /** Read what this session's transcript has gained, now: the watcher gets to it a moment later. */
  refresh(id: string): Promise<void> {
    return this.update(this.byId.get(id)?.path ?? path.join(projectDirFor(prefs.get(id)?.cwd ?? config.defaultCwd), `${id}.jsonl`));
  }

  /**
   * What to name a session from, when nobody has: not the owner, not Claude, not a name given
   * in a terminal. Its first prompt, and its latest one when that is another. Null = it has a name.
   */
  untitled(id: string): string | null {
    const m = this.byId.get(id)?.acc.m;
    const p = prefs.get(id);
    if (!m?.firstPrompt || p?.name || m.customTitle || m.aiTitle) return null;
    if (this.registry.forSession(id).some((r) => r.name && r.nameSource && r.nameSource !== 'derived')) return null;
    // A branch is named for what is new in it: its first prompt is its parent's.
    if (p?.branch_of) return m.lastPrompt || null;
    return m.lastPrompt && m.lastPrompt !== m.firstPrompt ? `${m.firstPrompt}\n\n${m.lastPrompt}` : m.firstPrompt;
  }

  touch(id: string) {
    if (this.touchTimers.has(id)) return;
    this.touchTimers.set(id, setTimeout(() => {
      this.touchTimers.delete(id);
      const v = this.view(id);
      const sig = v ? JSON.stringify(v) : '';
      if (sig === (this.last.get(id) ?? '')) return;
      if (v) this.last.set(id, sig); else this.last.delete(id);
      this.emit('session', id, v);
    }, 120));
  }

  touchAll() { for (const id of this.ids()) this.touch(id); }

  ids() {
    const ids = new Set<string>(this.byId.keys());
    for (const r of this.registry.rows) ids.add(r.sessionId);
    for (const id of this.engine.runtimes.keys()) ids.add(id);
    for (const p of prefs.all()) if (p.created_by === 'ui') ids.add(p.session_id);
    return ids;
  }

  list(): SessionView[] {
    const out: SessionView[] = [];
    for (const id of this.ids()) {
      const v = this.view(id);
      if (v) out.push(v); // never noted as told (`last`): whoever asked for this list is not everyone
    }
    return out;
  }

  /** `hops`: how many branch parents this view was reached through (a chain of unnamed branches names each after its parent). */
  view(id: string, hops = 0): SessionView | null {
    const f = this.byId.get(id);
    const m = f?.acc.m;
    const p = prefs.get(id);
    const rt = this.engine.runtimes.get(id);
    const provider = readProviderState(config.dataDir, id), boss = rt?.boss ?? sessionBoss(provider);
    const rows = this.registry.forSession(id);
    const live = rows.filter((r) => r.alive && r.pid !== null && r.pid !== rt?.pid);
    if (!m && !rt && !rows.length && p?.created_by !== 'ui') return null;
    const own = owners.all().find((o) => o.session_id === id);

    let where: SessionView['where'] = 'closed';
    let status: SessionView['status'] = 'closed';
    let pid: number | null = null;
    let bgTasks = 0;
    if (rt) {
      where = 'here';
      pid = rt.pid;
      status = rt.state === 'starting' ? 'starting' : rt.state === 'stopping' ? 'stopping'
        : rt.pending.size ? 'waiting' : rt.turn || rt.inFlight > 0 ? 'busy' : 'idle';
      bgTasks = rt.bgTasks.length;
    } else if (live.length) {
      const r = live[0];
      where = r.kind === 'background' ? 'background' : r.entrypoint === 'sdk-cli' ? 'headless' : 'terminal';
      status = r.status === 'busy' ? 'busy' : r.status === 'waiting' ? 'waiting' : 'idle';
      pid = r.pid;
      // Started by this process and not reported finished (the transcript says so).
      bgTasks = Object.values(m?.bg ?? {}).filter((at) => at >= (r.startedAt || 0)).length;
    }
    if (own?.state === 'takeover' || own?.state === 'handoff') status = 'starting';

    const regName = rows.find((r) => r.name)?.name ?? '';
    const claudeTitle = m?.customTitle || m?.aiTitle || '';
    const named = rows.find((r) => r.nameSource && r.nameSource !== 'derived')?.name;
    // A branch nobody has named is named after its parent: its own first prompt is the parent's.
    // Four hops up at most, so a chain that loops (hand-edited data) cannot run away.
    const parent = p?.branch_of ? `Branch of ${hops < 4 ? this.view(p.branch_of, hops + 1)?.title ?? 'a session' : '…'}` : '';
    const title = p?.name || claudeTitle || named || parent || (m?.firstPrompt ? promptTitle(m.firstPrompt) : '') || 'New session';
    const lastAsstAt = m?.lastAsstAt ?? 0;
    const lastAt = Math.max(m?.lastAt ?? 0, p?.created_at ?? 0);
    const createdHere = p?.created_by === 'ui';
    return {
      boss, provider: rt?.provider ?? provider.provider, retryAt: rt?.retryAt ?? provider.retryAt ?? null,
      codexThreadId: rt?.codexThreadId ?? provider.threadId ?? null,
      id, title, name: p?.name ?? null, claudeTitle, liveName: regName,
      firstPrompt: m?.firstPrompt ?? '', lastPrompt: m?.lastPrompt ?? '',
      groupId: p?.group_id ?? null, pinned: !!p?.pinned, archived: !!p?.archived,
      cwd: m?.cwd || p?.cwd || rows[0]?.cwd || config.defaultCwd,
      firstAt: m?.firstAt || p?.created_at || 0, lastAt,
      lastAsstAt, nPrompts: m?.nPrompts ?? 0,
      where, status, pid,
      unread: status !== 'busy' && lastAsstAt > Math.max(p?.seen_at ?? 0, baseline),
      // A failed move stays visible until the session runs somewhere again.
      error: own?.state === 'error' && !rt && !live.length ? own.detail : null,
      automation: m?.entrypoint === 'sdk-cli' && !createdHere && !rt,
      createdHere, hasTranscript: !!f, model: rt?.model || (provider.provider === 'gemini' ? p?.model || provider.model || 'Gemini' : boss === 'codex' ? p?.model || config.codexModel || CODEX_DEFAULT_MODEL : provider.provider === 'codex' ? provider.model || 'Codex' : p?.model) || '',
      mode: rt?.locked ? LOCKED : rt?.permissionMode || storedMode(p?.perm_mode) || DEFAULT_MODE, baseMode: storedMode(p?.perm_mode) || DEFAULT_MODE,
      effort: (rt ? rt.effort : p?.effort) ?? '', bgTasks,
      asking: rt?.pending.size ? [...rt.pending.values()][0].tool : null,
      askingSummary: rt?.pending.size ? summarizeInteraction([...rt.pending.values()][0]).summary : null,
      settling: !!settling.get(id), retrying: workerRetryView(id),
      ctx: rt?.ctx?.pct ?? null, ctxUsed: rt?.ctx?.used ?? 0, ctxMax: rt?.ctx?.max ?? 0,
      compacting: !!rt?.compacting, autoCompact: !p?.no_compact, context: p?.context_name ?? null,
      branchOf: p?.branch_of ?? null, branchAt: p?.branch_at ?? null,
      autoRoute: config.routerCmd.length ? !p?.route_pin : null, routeNote: p?.route_note ?? null,
      progress: p?.worker_of ? null : progressShown(progressDb.get(id), lastAt), // a worker answers to its boss, not to the owner
      markedDone: p?.done_at != null && p.done_at >= lastAt,
      workerOf: p?.worker_of ?? null, workerPolicy: p?.worker_of && rt && rt.state !== 'starting' ? rt.workerPolicy : null, heartbeat: beatOf(id),
    };
  }
}

/** Collapse a burst of changes into at most one reset or one append/upsert pair. */
function mergeChanges(changes: Change[]): Change[] {
  if (changes.some((c) => c.reset)) return [{ reset: true }];
  const append = changes.flatMap((c) => c.append ?? []);
  const seen = new Set(append.map((i) => i.key));
  const upsert = changes.flatMap((c) => c.upsert ?? []).filter((i) => !seen.has(i.key));
  return append.length || upsert.length ? [{ append, upsert }] : [];
}
