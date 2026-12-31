// The live health board: one place where each part of the hub says how it is doing, and the one snapshot the page shows
// (http.ts sends it). Every name on the board has a single writer at a time, so two parts can never overwrite each other.
import { EventEmitter } from 'node:events';
import type { SessionView } from './catalog.ts';
import type { EffectRow } from './db.ts';
import { isCodexFallback } from './provider-state.ts';
import { FAILURES_BEFORE_ERROR, effectSession } from './effects.ts';

export type HealthState = 'ready' | 'warn' | 'error';
export type HealthItem = { state: HealthState; detail: string; at: number; sessionId?: string };
export type HealthEntry = { get(): HealthItem | undefined; set(item: HealthItem): void; release(): void };
export type DeliveryIssue = { kind: 'worker_result' | 'heartbeat' | 'worker_retry'; key: string; sessionId: string; attempts: number; error: string; since: number; due: number };
export type HealthProblem = {
  id: string; state: 'warn' | 'error';
  kind: 'outbox' | 'crash' | 'owner' | 'fallback' | 'subsystem';
  label: string; detail: string; at: number; sessionId?: string;
  effect?: { kind: DeliveryIssue['kind']; key: string };
};
export type HealthSnapshot = {
  state: HealthState;
  entries: Record<string, HealthItem>;
  problems: HealthProblem[];
  outbox: { waiting: number; failing: number; items: DeliveryIssue[] };
  active: { busy: number; waiting: number; workers: number; heartbeats: number; codexFallback: number };
  at: number;
};

/** Emits 'change' when an entry appears, goes, or says something else than before. */
export class HealthBoard extends EventEmitter {
  private owners = new Map<string, symbol>();
  private items = new Map<string, HealthItem>();

  /** The one handle that writes this name, until it is released. A handle kept after that does nothing. */
  claim(name: string, initial?: HealthItem): HealthEntry {
    if (this.owners.has(name)) throw new Error(`Health entry "${name}" already has an owner`);
    const token = Symbol(name);
    const mine = () => this.owners.get(name) === token;
    this.owners.set(name, token);
    if (initial) { this.items.set(name, { ...initial }); this.emit('change'); }
    return {
      get: () => (mine() ? this.items.get(name) : undefined),
      set: (item) => {
        if (!mine()) return;
        const cur = this.items.get(name);
        if (cur && cur.state === item.state && cur.detail === item.detail && cur.sessionId === item.sessionId) return;
        this.items.set(name, { ...item });
        this.emit('change');
      },
      release: () => {
        if (!mine()) return;
        this.owners.delete(name);
        this.items.delete(name);
        this.emit('change');
      },
    };
  }

  /** Does somebody write this name now? */
  claimed(name: string): boolean { return this.owners.has(name); }

  snapshot(): Record<string, HealthItem> {
    return Object.fromEntries([...this.items.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { ...v }]));
  }
}

/** Turns single results into an entry's state: a blip or two says nothing, `threshold` failures in a row do, one success clears it. */
export class FailureCounter {
  private entry: HealthEntry;
  private threshold: number;
  private degraded: 'warn' | 'error';
  private okDetail: string;
  private now: () => number;
  private count = 0;

  constructor(entry: HealthEntry, opts: { threshold?: number; degraded?: 'warn' | 'error'; okDetail?: string; now?: () => number } = {}) {
    this.entry = entry;
    this.threshold = opts.threshold ?? 3;
    this.degraded = opts.degraded ?? 'warn';
    this.okDetail = opts.okDetail ?? 'Ready';
    this.now = opts.now ?? (() => Date.now());
  }

  get failures(): number { return this.count; }

  ok(detail?: string) {
    this.count = 0;
    this.entry.set({ state: 'ready', detail: detail ?? this.okDetail, at: this.now() });
  }

  fail(reason: string) {
    this.count += 1;
    if (this.count >= this.threshold) this.entry.set({ state: this.degraded, detail: `${this.count} consecutive failures: ${reason}`, at: this.now() });
  }
}

export const MAX_CRASHES = 50;
export const CRASH_TTL_MS = 24 * 3600_000;
export type Crash = { detail: string; at: number };

/** Chats whose process stopped unexpectedly, until they run again, are archived or dismissed, or a day has passed. */
export class CrashTracker {
  private crashes = new Map<string, Crash>(); // oldest first

  prune(now: number): boolean {
    let gone = false;
    for (const [sid, c] of this.crashes) if (now - c.at >= CRASH_TTL_MS) { this.crashes.delete(sid); gone = true; }
    return gone;
  }

  record(sessionId: string, detail: string, at: number) {
    this.prune(at);
    this.crashes.delete(sessionId); // so it goes back in as the newest
    this.crashes.set(sessionId, { detail, at });
    while (this.crashes.size > MAX_CRASHES) this.crashes.delete(this.crashes.keys().next().value!);
  }

  clear(sessionId: string): boolean { return this.crashes.delete(sessionId); }

  list(now: number): [string, Crash][] {
    this.prune(now);
    return [...this.crashes.entries()];
  }

  nextExpiry(now: number): number | null { return earliest([...this.crashes.values()].map((c) => c.at + CRASH_TTL_MS), now); }
}

/** The first of these moments still to come, or null. */
const earliest = (times: number[], now: number): number | null => times.reduce<number | null>((min, t) => (t > now && (min === null || t < min) ? t : min), null);

const SUBSYSTEM_LABEL: Record<string, string> = {
  'outbox:worker_result': 'Worker notices', 'outbox:heartbeat': 'Heartbeats', outbox: 'Delivery outbox', progress: 'Progress judge', filing: 'Auto-filer', search: 'Search index', rules: 'Gemini rules', codex_rules: 'Codex rules',
  'outbox:worker_retry': 'Worker retry queue', worker_retries: 'Worker retries',
};
const STUCK_LABEL: Record<DeliveryIssue['kind'], string> = { worker_result: 'Worker update stuck', worker_retry: 'Worker retry stuck', heartbeat: 'Heartbeat stuck' };
export const subsystemLabel = (name: string): string => SUBSYSTEM_LABEL[name] ?? name;

export type HealthSession = Pick<SessionView, 'id' | 'archived' | 'automation' | 'status' | 'error' | 'provider' | 'boss' | 'retryAt' | 'workerOf'> & { lastAt?: number; retrying?: unknown; settling?: boolean };

const retryAhead = (s: Pick<SessionView, 'retryAt'>, now: number) => s.retryAt != null && s.retryAt > now;
/** Does Codex answer here because a Claude limit is used up? A chat Codex runs as its boss is where it should be. */
const standIn = (s: Pick<SessionView, 'provider' | 'boss'>) => isCodexFallback({ provider: s.provider ?? 'claude', boss: s.boss });
const onFallback = (s: HealthSession, now: number) => standIn(s) && (s.status !== 'closed' || retryAhead(s, now));

export function buildHealthSnapshot(input: {
  entries: Record<string, HealthItem>; effects: EffectRow[]; sessions: HealthSession[]; heartbeats: [string, { until: number }][];
  crashes: [string, Crash][]; now: number; failThreshold?: number;
}): HealthSnapshot {
  const { entries, sessions, now } = input;
  const failThreshold = input.failThreshold ?? FAILURES_BEFORE_ERROR;

  const items: DeliveryIssue[] = [];
  for (const row of input.effects) {
    if (row.kind !== 'worker_result' && row.kind !== 'heartbeat' && row.kind !== 'worker_retry') continue;
    const sessionId = effectSession(row);
    items.push({ kind: row.kind, key: row.key, sessionId: sessionId ?? '', attempts: row.attempts, error: row.error || (sessionId === null ? 'Unreadable delivery payload' : ''), since: row.since, due: row.due });
  }
  items.sort((a, b) => a.since - b.since || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  const failing = items.filter((it) => it.attempts >= failThreshold);

  const problems: HealthProblem[] = failing.map((it) => ({
    id: `outbox:${it.kind}:${it.key}`, state: 'error', kind: 'outbox', label: STUCK_LABEL[it.kind],
    detail: `${it.attempts} tries: ${it.error || 'delivery failed'}`, at: it.since, ...(it.sessionId ? { sessionId: it.sessionId } : {}), effect: { kind: it.kind, key: it.key },
  }));
  for (const [name, item] of Object.entries(entries)) {
    if (item.state === 'ready') continue;
    // Its stuck deliveries are listed one by one already. With none of those, the outbox itself is what fails (its database).
    if (failing.some((it) => `outbox:${it.kind}` === name)) continue;
    problems.push({ id: `subsystem:${name}`, state: item.state, kind: 'subsystem', label: subsystemLabel(name), detail: item.detail, at: item.at, ...(item.sessionId ? { sessionId: item.sessionId } : {}) });
  }

  const byId = new Map(sessions.map((s) => [s.id, s]));
  const own = sessions.filter((s) => !s.archived && !s.automation);
  for (const [sid, c] of input.crashes) {
    const s = byId.get(sid);
    if (s && (s.archived || s.status !== 'closed')) continue; // put away, or running again
    problems.push({ id: `crash:${sid}`, state: 'error', kind: 'crash', label: 'Chat process stopped', detail: c.detail, at: c.at, sessionId: sid });
  }
  for (const s of own) {
    // Dated by the chat's last activity, never by this reading: the signature must not change with the clock.
    if (s.error) problems.push({ id: `owner:${s.id}`, state: 'error', kind: 'owner', label: 'Session move failed', detail: s.error, at: s.lastAt || 0, sessionId: s.id });
    if (onFallback(s, now)) {
      problems.push({
        id: `fallback:${s.id}`, state: 'warn', kind: 'fallback', label: 'Running on Codex fallback',
        detail: retryAhead(s, now) ? `Claude quota hit; retrying Claude at ${new Date(s.retryAt!).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : 'Claude quota hit; running on Codex',
        at: s.retryAt ?? s.lastAt ?? 0, sessionId: s.id,
      });
    }
  }
  problems.sort((a, b) => Number(a.state === 'warn') - Number(b.state === 'warn') || b.at - a.at || a.id.localeCompare(b.id));

  const states = [...problems.map((p) => p.state), ...Object.values(entries).map((e) => e.state)];
  return {
    state: states.includes('error') ? 'error' : states.includes('warn') ? 'warn' : 'ready',
    entries, problems,
    outbox: { waiting: items.length, failing: failing.length, items },
    active: {
      busy: own.filter((s) => s.status === 'busy').length,
      waiting: own.filter((s) => s.status === 'waiting').length,
      workers: own.filter((s) => !!s.workerOf && (s.status === 'busy' || s.status === 'waiting' || !!s.retrying || !!s.settling)).length,
      heartbeats: input.heartbeats.filter(([sid, hb]) => hb.until > now && !byId.get(sid)?.archived).length,
      codexFallback: own.filter((s) => onFallback(s, now)).length,
    },
    at: now,
  };
}

/** Two snapshots that differ only in when they were taken are the same news. */
export const healthSignature = (snap: HealthSnapshot): string => JSON.stringify({ ...snap, at: 0 });

/** When a snapshot stops being true by the clock alone: a heartbeat ends, Claude is tried again, or a crash is old enough to drop. */
export function nextHealthExpiry(input: {
  sessions: Pick<SessionView, 'archived' | 'automation' | 'provider' | 'boss' | 'retryAt'>[]; heartbeats: [string, { until: number }][]; crashExpiry: number | null; now: number;
}): number | null {
  return earliest([
    ...input.heartbeats.map(([, hb]) => hb.until),
    ...input.sessions.filter((s) => !s.archived && !s.automation && standIn(s)).map((s) => s.retryAt ?? 0),
    input.crashExpiry ?? 0,
  ], input.now);
}
