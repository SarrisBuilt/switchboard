// What the status strip and the System health panel say. Pure, so test/ can pin it.

// The reading as the server sends it (server/health.ts): one state, what is wrong, what still has to be delivered, and what is at work.
export type HealthState = 'ready' | 'warn' | 'error';
export type HealthItem = { state: HealthState; detail: string; at: number; sessionId?: string };
export type DeliveryIssue = { kind: 'worker_result' | 'heartbeat' | 'worker_retry'; key: string; sessionId: string; attempts: number; error: string; since: number; due: number };
export type HealthProblem = {
  id: string; state: 'warn' | 'error'; kind: 'outbox' | 'crash' | 'owner' | 'fallback' | 'subsystem';
  label: string; detail: string; at: number; sessionId?: string; effect?: { kind: DeliveryIssue['kind']; key: string };
};
export type HealthSnapshot = {
  state: HealthState; entries: Record<string, HealthItem>; problems: HealthProblem[];
  outbox: { waiting: number; failing: number; items: DeliveryIssue[] };
  active: { busy: number; waiting: number; workers: number; heartbeats: number; codexFallback: number };
  at: number;
};

export const SUBSYSTEM_LABEL: Record<string, string> = {
  'outbox:worker_result': 'Worker notices', 'outbox:heartbeat': 'Heartbeats', outbox: 'Delivery outbox', progress: 'Progress judge', filing: 'Auto-filer', search: 'Search index', rules: 'Gemini rules', codex_rules: 'Codex rules',
  'outbox:worker_retry': 'Worker retry queue', worker_retries: 'Worker retries',
};
export const subsystemName = (name: string): string => SUBSYSTEM_LABEL[name] ?? name;

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The strip's one line: what is wrong first, else what is going on. Null = no reading (none yet, or the phone is locked). */
export function stripSummary(health: HealthSnapshot | null): { tone: 'ready' | 'warn' | 'error'; primary: string; secondary: string } | null {
  if (!health) return null;
  if (health.state !== 'ready') {
    const mine = health.problems.filter((p) => p.state === health.state);
    return { tone: health.state, primary: many(mine.length || 1, health.state === 'error' ? 'issue' : 'warning'), secondary: mine[0]?.label ?? 'Check system health' };
  }
  const { busy, workers, heartbeats } = health.active, queued = health.outbox.waiting;
  const parts = [busy && `${busy} working`, workers && many(workers, 'worker'), heartbeats && many(heartbeats, 'heartbeat'), queued && `${queued} queued`];
  return { tone: 'ready', primary: 'Healthy', secondary: parts.filter(Boolean).join(' · ') };
}

/** When a waiting delivery is tried again. */
export function dueIn(due: number, now: number): string {
  const s = Math.ceil((due - now) / 1000);
  return s <= 0 ? 'due now' : s < 60 ? `in ${s}s` : `in ${Math.ceil(s / 60)}m`;
}
