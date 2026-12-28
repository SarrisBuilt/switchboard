// The hub's outbox: things it owes a chat (a worker's finish notice, its open question, a heartbeat, a worker's next try), kept in the database until they are
// done. A row is written in the same transaction as the change that calls for it (db.ts effectsDb), so neither can exist
// without the other, and a stop at any point is made up for at the next start. An attempt can end uncertain and is then
// made again: a handler must look first whether its work already happened.
import { afterCommit, effectsDb, type EffectRow } from './db.ts';
import type { HealthBoard, HealthEntry } from './health.ts';

export type EffectPayloads = {
  worker_result: { taskId: string; worker: string; parent: string; nid: string; notice: string; requestId?: string }; // requestId: a note about this question of the worker, dropped once it is answered
  heartbeat: { sid: string; uuid: string; text: string; every: number; until: number; rev: string };
  worker_retry: { worker: string; parent: string; rev: string; attemptUuid: string; attempt: number; reason: string; text: string }; // rev: of the crew.ts WorkerRetry it belongs to; one of another rev is dropped
};
export type EffectKind = keyof EffectPayloads;
/** What became of a "try it now": tried as soon as there is a place, already being tried, no longer owed, or the hub is ending. */
export type RetryResult = 'queued' | 'running' | 'missing' | 'stopped';
export type EffectHealth = { state: 'ready' | 'error'; waiting: number; since: number | null; maxAttempts: number; lastError: string };

/** Thrown by a handler when the time is not right yet (the chat is busy): tried again soon, and not a failure. */
export class Later extends Error {}
export const FAILURES_BEFORE_ERROR = 3;

/** The chat an owed effect is for ('' = it names none); null when its payload cannot be read. */
export function effectSession(row: Pick<EffectRow, 'kind' | 'payload'>): string | null {
  try {
    const p = JSON.parse(row.payload), id = row.kind === 'worker_retry' ? p.worker : row.kind === 'worker_result' ? p.parent : p.sid;
    return typeof id === 'string' ? id : '';
  } catch { return null; }
}

type Handler = {
  run: (payload: any, key: string) => Promise<void>;
  limit: () => number;
  retry: readonly [number, number]; // ms: the first wait, and the longest
  group: ((payload: any) => string) | undefined;
};
type Attempt = { kind: string; key: string; group: string | null; done: Promise<void> };
const MAX_TIMER = 2 ** 31 - 1;
const DB_RETRY = 5000; // ms before a database that failed is tried again

export class Effects {
  private now: () => number;
  private seq = 0; // the highest number given out, also to a row since cancelled: a late attempt on that one never matches its successor
  private handlers = new Map<string, Handler>();
  private running = new Set<Attempt>();
  private timer: NodeJS.Timeout | null = null;
  private timerMs = 0; // how long that one was set for
  private started = false;
  private stopped = false;
  private fenced = false; // drain() gave up waiting: an attempt that ends now leaves the database alone
  private states = new Map<string, EffectHealth['state']>();

  private board: HealthBoard | undefined;
  private boardEntries = new Map<string, HealthEntry>();
  private listeners = new Set<() => void>();
  private dbFailed = false; // the board says the database failed: said again once it answers

  constructor(now: () => number = () => Date.now(), board?: HealthBoard) { this.now = now; this.board = board; }

  /** Told after every change to what is owed. Returns what ends that. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
  private notify() {
    for (const fn of this.listeners) { try { fn(); } catch (e) { console.error('effects: listener', e); } }
  }

  /** Owes this from now on, not tried before `due` when that is given. Inside db.tx it stands or falls with that transaction, and nothing is tried before the commit. */
  enqueue<K extends EffectKind>(kind: K, key: string, payload: EffectPayloads[K], due?: number): void {
    this.seq = Math.max(this.seq, effectsDb.maxSeq()) + 1;
    const now = this.now();
    effectsDb.upsert(kind, key, JSON.stringify(payload), this.seq, Math.max(now, due ?? now), now);
    afterCommit(() => { this.refreshHealth(kind); this.notify(); this.kick(); });
  }

  /** `group`: at most one attempt at a time for each group, so one chat that hangs never uses up the places of the others. */
  handle<K extends EffectKind>(kind: K, run: (payload: EffectPayloads[K], key: string) => Promise<void>,
    opts: { limit?: () => number; retry?: readonly [number, number]; group?: (payload: EffectPayloads[K]) => string } = {}): void {
    if (this.board) {
      this.boardEntries.get(kind)?.release();
      this.boardEntries.set(kind, this.board.claim(`outbox:${kind}`, { state: 'ready', detail: 'Nothing waiting', at: this.now() }));
      if (this.started) this.refreshHealth(kind);
    }
    this.handlers.set(kind, { run, limit: opts.limit ?? (() => 4), retry: opts.retry ?? [2000, 60_000], group: opts.group });
    this.kick();
  }

  pending(kind: EffectKind, key?: string): boolean { return effectsDb.pending(kind, key); }
  list(kind?: EffectKind): EffectRow[] { return effectsDb.list(kind); }
  /** Everything owed, for a reading that must not fail: a database that does not answer is said on the board and tried again by itself, as for a delivery. */
  readList(): { ok: true; rows: EffectRow[] } | { ok: false; error: string } {
    try {
      const rows = effectsDb.list();
      this.readable();
      return { ok: true, rows };
    } catch (e) {
      this.unreadable(e);
      return { ok: false, error: (e as Error).message };
    }
  }
  /** No longer owed. An attempt already under way is not recalled: its handler checks before it acts. */
  cancel(kind: EffectKind, key: string): boolean {
    const had = effectsDb.cancel(kind, key);
    afterCommit(() => { this.refreshHealth(kind); this.notify(); });
    return had;
  }
  /** Tries this one now instead of when its next try is due. One being tried at this moment is left to end by itself. */
  retryNow(kind: EffectKind, key: string): RetryResult {
    if (this.stopped || this.fenced) return 'stopped';
    if ([...this.running].some((a) => a.kind === kind && a.key === key)) return 'running';
    const cur = effectsDb.get(kind, key);
    if (!cur || !effectsDb.retryNow(kind, key, cur.seq, cur.generation, this.now())) return 'missing';
    this.refreshHealth(kind);
    this.notify();
    this.kick();
    return 'queued';
  }

  /** Begins (again, after a stop) with everything still on record. One whose drain ran out of time stays stopped. */
  start() {
    if (this.fenced) return;
    this.started = true;
    this.stopped = false;
    for (const kind of this.handlers.keys()) this.refreshHealth(kind);
    this.kick();
  }

  /** Starts every attempt that is due and has a place, and sets the timer for the next one. */
  kick() {
    afterCommit(() => {
      try { this.dispatch(this.now()); this.readable(); } catch (e) { this.unreadable(e); }
    });
  }

  private dispatch(now: number) {
    if (!this.started || this.stopped) return;
    for (const [kind, h] of this.handlers) {
      const mine = [...this.running].filter((a) => a.kind === kind);
      let free = h.limit() - mine.length;
      if (free <= 0) continue;
      const keys = new Set(mine.map((a) => a.key)), groups = new Set(mine.map((a) => a.group));
      // SHORTCUT: reads every due row, since those of a busy group must not hide the rest; page through them if thousands ever wait.
      for (const row of effectsDb.ready(kind, now, -1)) {
        if (free <= 0) break;
        // A payload that cannot be read has no group: its attempt fails and says so.
        let group: string | null = null;
        try { group = h.group?.(JSON.parse(row.payload)) ?? null; } catch { /* fails in attempt() */ }
        if (keys.has(row.key) || (group !== null && groups.has(group))) continue;
        keys.add(row.key); groups.add(group); free -= 1;
        const a: Attempt = { kind, key: row.key, group, done: Promise.resolve() };
        this.running.add(a);
        a.done = this.attempt(a, h, row);
      }
    }
    // What is due but waiting for a place goes when an attempt ends; the timer is for the earliest row not due yet.
    const next = effectsDb.nextDue([...this.handlers.keys()], now);
    this.wake(next === null ? null : next - now);
  }

  /** The one timer. */
  private wake(ms: number | null) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (ms === null || !this.started || this.stopped) return;
    this.timerMs = Math.min(Math.max(1, ms), MAX_TIMER);
    this.timer = setTimeout(() => { this.timer = null; this.kick(); }, this.timerMs).unref();
  }
  /** The database could not be read or written: what is due stays due, so wait a little rather than go round at full speed. */
  private unreadable(e: unknown) {
    const known = this.dbFailed;
    this.dbFailed = true;
    console.error(`effects: database: ${(e as Error).message}`);
    // Seen again by a reader (readList) while the next try is near: that try is not put off.
    if (!(known && this.timer && this.timerMs <= DB_RETRY)) this.wake(DB_RETRY);
    for (const entry of this.boardEntries.values()) entry.set({ state: 'error', detail: `Database error: ${(e as Error).message}`, at: this.now() });
    if (!known) this.notify(); // once per outage: a listener that reads again must not be called again for that
  }
  /** The database answered again after a failure: the board goes back to what is really waiting. */
  private readable() {
    if (!this.dbFailed) return;
    for (const kind of this.handlers.keys()) this.refreshHealth(kind);
    this.dbFailed = false;
    this.notify();
  }

  private async attempt(a: Attempt, h: Handler, row: EffectRow): Promise<void> {
    let failure: Error | null = null;
    await null; // never inside dispatch(), nor inside whoever called it
    try {
      const cur = this.stopped ? undefined : effectsDb.get(row.kind, row.key);
      if (cur?.seq === row.seq && cur.generation === row.generation) { // else stopped, cancelled or replaced in between
        try { await h.run(JSON.parse(row.payload), row.key); } catch (e) { failure = e instanceof Error ? e : new Error(String(e)); }
        // Stopping: a failure is as good as never tried, so the next start tries at once. Work that was done is still crossed off.
        if (this.fenced || (this.stopped && failure)) return;
        const now = this.now(), at = [row.kind, row.key, row.seq, row.generation] as const;
        if (!failure) effectsDb.complete(...at);
        else if (failure instanceof Later) effectsDb.defer(...at, now + h.retry[0]);
        else effectsDb.fail(...at, failure.message.slice(0, 500), now + Math.min(h.retry[0] * 2 ** row.attempts, h.retry[1]));
        this.refreshHealth(row.kind);
        this.notify();
      }
    } catch (e) { this.unreadable(e); return; } finally { this.running.delete(a); }
    this.kick();
  }

  /** Settles once nothing is being tried (of this kind). Rows waiting for their time do not count. */
  async idle(kind?: EffectKind): Promise<void> {
    for (;;) {
      const now = [...this.running].filter((a) => kind === undefined || a.kind === kind);
      if (!now.length) return;
      await Promise.all(now.map((a) => a.done));
    }
  }

  /** No new attempts. Those under way go on. */
  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Stops, and waits for what is under way. False when that took too long: whatever ends later changes nothing on record, and is looked at again at the next start. */
  async drain(timeoutMs = 5000): Promise<boolean> {
    this.stop();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => { this.fenced = true; resolve(false); }, timeoutMs).unref(); });
    const done = await Promise.race([this.idle().then(() => true), late]);
    clearTimeout(timer);
    return done;
  }

  /** The end of this outbox: stopped, off the health board (another may take its place there), and nobody is told anything more. */
  dispose() {
    this.stop();
    for (const entry of this.boardEntries.values()) entry.release();
    this.boardEntries.clear();
    this.listeners.clear();
  }

  private refreshHealth(kind: string): EffectHealth {
    const s = effectsDb.summary(kind);
    const state = s.maxAttempts >= FAILURES_BEFORE_ERROR ? 'error' : 'ready';
    if (state !== (this.states.get(kind) ?? 'ready')) {
      if (state === 'error') console.error(`effects: ${kind} keeps failing (${s.waiting} waiting): ${s.lastError}`);
      else console.log(`effects: ${kind} works again`);
    }
    this.states.set(kind, state);
    const entry = this.boardEntries.get(kind);
    if (entry) {
      // The same row summary() takes its error from: the most tries, then the latest.
      const worst = state === 'error' ? effectsDb.list(kind).filter((r) => r.error).reduce<EffectRow | null>((w, r) => (w && w.attempts > r.attempts ? w : r), null) : null;
      const sessionId = worst && effectSession(worst);
      entry.set({
        state, at: this.now(), ...(sessionId ? { sessionId } : {}),
        detail: !s.waiting ? 'Nothing waiting' : state === 'error' ? `${s.waiting} waiting (${s.maxAttempts} tries): ${s.lastError}` : `${s.waiting} waiting`,
      });
    }
    return { state, ...s };
  }
  health(): Record<string, EffectHealth> {
    return Object.fromEntries([...this.handlers.keys()].map((kind) => [kind, this.refreshHealth(kind)]));
  }
}
