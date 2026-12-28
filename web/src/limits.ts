// The plan limits Claude reports, made ready to show. Pure, so test/ can pin it.

// Claude's own names for its windows (the label map in Claude Code 2.1.288: session limit,
// weekly limit, Fable limit, Opus limit, Sonnet limit), shortest form first.
const KNOWN: Record<string, [string, string]> = {
  five_hour: ['5h', '5-hour limit'],
  seven_day: ['week', 'Weekly limit, all models'],
  seven_day_overage_included: ['Fable', 'Weekly Fable limit'],
  seven_day_opus: ['Opus', 'Weekly Opus limit'],
  seven_day_sonnet: ['Sonnet', 'Weekly Sonnet limit'],
};

export type PlanWindow = { key: string; short: string; long: string; pct: number; resetsAt: number | null; at: number | null; reset: boolean };

/**
 * The windows in a fixed order, the known ones first. One Claude left out is not there, never
 * guessed as 0. One whose reset time has passed is marked `reset`: its old percentage no
 * longer holds, and nothing newer has been reported. A day after its reset it is left out.
 */
export function planWindows(rate: any, now: number): PlanWindow[] {
  const ws: Record<string, any> = rate?.unifiedWindows && typeof rate.unifiedWindows === 'object' ? rate.unifiedWindows : {};
  // Each figure counts only as a real number: what Claude sends is shown, never trusted to be well formed.
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return [...Object.keys(KNOWN), ...Object.keys(ws).filter((k) => !(k in KNOWN)).sort()].flatMap((k) => {
    const used = num(ws[k]?.utilization);
    const secs = num(ws[k]?.resetsAt);
    const resetsAt = secs === null ? null : secs * 1000;
    if (used === null || (resetsAt !== null && resetsAt <= now - 86400_000)) return [];
    const words = k.replaceAll('_', ' ');
    return [{
      key: k, short: KNOWN[k]?.[0] ?? words, long: KNOWN[k]?.[1] ?? `Limit: ${words}`, pct: Math.round(used * 100),
      resetsAt, at: num(ws[k].at), reset: resetsAt !== null && resetsAt <= now,
    }];
  });
}

/** A model id as people say it: fable-5-1, haiku-4-5. */
export const modelName = (id: string) => id.replace(/^claude-/, '').replace(/-\d{8}$/, '');

/** 1.38B, 41.3M, 12k. */
export const tokens = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
