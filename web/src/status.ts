// The word a list row shows in place of its time when a session is doing or wanting something,
// and which sessions need the owner. Pure, so test/ can pin both.
type State = { error: string | null; status: string; asking: string | null; compacting: boolean; unread: boolean; bgTasks: number; settling?: boolean; retrying?: { state: string } | null }; // the optional ones may be missing from an older payload

export type Word = { text: string; tone: 'danger' | 'warn' | 'new' | 'busy' | 'info' };

/** Most pressing first; null when the session is just sitting there (the row shows its time). */
export function rowWord(s: State): Word | null {
  if (s.error) return { text: 'error', tone: 'danger' };
  if (s.status === 'waiting') return { text: s.asking === 'ExitPlanMode' ? 'plan ready' : 'needs you', tone: 'warn' };
  if (s.retrying) return { text: 'retrying', tone: 'warn' };
  if (s.compacting) return { text: 'compacting', tone: 'busy' };
  if (s.status === 'busy') return { text: 'working', tone: 'busy' };
  if (s.status === 'starting' || s.status === 'stopping') return { text: s.status, tone: 'info' };
  if (s.unread) return { text: 'new reply', tone: 'new' };
  if (s.settling) return { text: 'settling', tone: 'info' };
  if (s.bgTasks) return { text: `${s.bgTasks} background`, tone: 'info' };
  return null;
}

const oneLine = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/** What a session in Needs you is after, on one line: its error, its question, or why it is being tried again. Null when its word says it all (a new reply). */
export function needsYouSummary(s: {
  error: string | null; status: string; asking: string | null; askingSummary?: string | null;
  retrying?: { attempt: number; max: number; reason: string } | null;
}): string | null {
  const error = oneLine(s.error);
  if (error) return error;
  if (s.status === 'waiting') {
    return oneLine(s.askingSummary) || (s.asking === 'ExitPlanMode' ? 'Plan ready for approval' : s.asking ? `Waiting on ${s.asking}` : 'Waiting for your answer');
  }
  if (s.retrying) return `Retry ${s.retrying.attempt}/${s.retrying.max}: ${oneLine(s.retrying.reason) || 'temporary error'}`;
  return null;
}

type Listed = State & { archived: boolean; automation: boolean; lastAt: number; lastAsstAt: number };

/**
 * The owner's sessions with the latest activity, newest first, at most `n`: what they were just at,
 * across their groups. Activity is anything new in the conversation, Claude's work included, which
 * is also the time each row shows. Never an archived one or another program's run.
 */
export function recent<T extends Listed>(xs: T[], n = 8): T[] {
  return xs.filter((s) => !s.archived && !s.automation).sort((a, b) => b.lastAt - a.lastAt).slice(0, n);
}

/** What the Active view reads of a session. The optional one may be missing from an older payload. */
export type ActiveCandidate = Listed & { id: string; pinned: boolean; where: string; heartbeat?: unknown };

const DAY = 24 * 3600_000;
const AT_WORK = ['busy', 'waiting', 'starting', 'stopping'];

/**
 * What the owner has going, newest first and never cut short. `live`: at something, wanting
 * something, pinned, open in a terminal, on a heartbeat, with a worker at something (`crewActive`)
 * or the one open now. `today`: the others with activity in the last 24 hours. Never an archived
 * one or another program's run.
 */
export function activeSessions<T extends ActiveCandidate>(xs: T[], opts: { currentId?: string | null; now?: number; crewActive?: ReadonlySet<string> } = {}): { live: T[]; today: T[] } {
  const { currentId, now = Date.now(), crewActive } = opts;
  const live: T[] = [], today: T[] = [];
  for (const s of recent(xs, Infinity)) {
    if (s.pinned || AT_WORK.includes(s.status) || s.bgTasks > 0 || s.where === 'terminal' || s.unread || s.error
      || s.heartbeat || s.retrying || s.settling || crewActive?.has(s.id) || s.id === currentId) live.push(s);
    else if (s.lastAt > 0 && now - s.lastAt < DAY) today.push(s);
  }
  return { live, today };
}

/** The three sections of the Active view: every session at most once, with the total count matching them. */
export function activeSections<T extends ActiveCandidate>(
  all: T[], listed: T[], opts: { currentId?: string | null; now?: number; crewActive?: ReadonlySet<string> } = {},
) {
  const queue = needingYou(all);
  const queued = new Set(queue.map((s) => s.id));
  const { live, today } = activeSessions(listed, opts);
  const inPlay = live.filter((s) => !queued.has(s.id));
  const lastDay = today.filter((s) => !queued.has(s.id));
  return { queue, inPlay, lastDay, count: queue.length + inPlay.length + lastDay.length };
}

/**
 * The home screen's two lists: Needs you, and what is running right now, newest first. Stricter than the
 * Active view: a pin, the chat open now or activity earlier today is not enough. A session is in one list at most.
 */
export function overviewInPlay<T extends ActiveCandidate>(
  all: T[], listed: T[], opts: { now?: number; crewActive?: ReadonlySet<string> } = {},
): { queue: T[]; working: T[] } {
  const queue = needingYou(all);
  const queued = new Set(queue.map((s) => s.id));
  const working = recent(listed, Infinity).filter((s) => !queued.has(s.id)
    && (['busy', 'starting', 'stopping'].includes(s.status) || s.bgTasks > 0 || !!s.heartbeat || !!s.retrying || !!s.settling
      || s.where === 'terminal' || !!opts.crewActive?.has(s.id)));
  return { queue, working };
}

export type TimeBucket = 'today' | 'yesterday' | 'week' | 'older';
/** Which stretch of local calendar days a time falls in; `week` is the last seven days, today included. */
export function timeBucket(ms: number, now = Date.now()): TimeBucket {
  const d = new Date(now);
  // Counted in calendar days, not in 24 hours, so a clock change does not move a midnight.
  const midnight = (daysAgo: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime();
  return ms >= midnight(0) ? 'today' : ms >= midnight(1) ? 'yesterday' : ms >= midnight(6) ? 'week' : 'older';
}

/**
 * The sessions the owner has to look at (one asks something, has a reply not seen yet, or
 * stopped with an error), the latest reply first. Never an archived one or another program's run.
 */
export function needingYou<T extends Listed>(xs: T[]): T[] {
  return xs.filter((s) => !s.archived && !s.automation && (s.status === 'waiting' || (s.unread && s.status !== 'busy') || !!s.error))
    .sort((a, b) => (b.lastAsstAt || b.lastAt) - (a.lastAsstAt || a.lastAt));
}

type Judged = Listed & { progress: { state: 'done' | 'waiting' | 'stalled'; line: string } | null; markedDone: boolean };

/**
 * Left unfinished: quiet chats whose end reads as work not done (waiting on the owner or
 * stalled), until they pick one up or mark it done. The longest forgotten first. Never one
 * already in Needs you, an archived one or another program's run.
 */
export function unfinished<T extends Judged>(xs: T[]): T[] {
  const queued = new Set(needingYou(xs));
  return xs.filter((s) => !s.archived && !s.automation && !s.markedDone && !queued.has(s) && s.status !== 'busy'
    && (s.progress?.state === 'waiting' || s.progress?.state === 'stalled'))
    .sort((a, b) => a.lastAt - b.lastAt);
}

/** The pill a Left unfinished chat carries: waiting on the owner, or stalled. */
export const leftWord = (state: 'waiting' | 'stalled'): Word => state === 'waiting' ? { text: 'waiting on you', tone: 'warn' } : { text: 'stalled', tone: 'info' };
/** The reading a chat shows while it is left unfinished; null when it is not. */
export const leftOf = (s: { progress: { state: string; line: string } | null; markedDone: boolean }) =>
  !s.markedDone && (s.progress?.state === 'waiting' || s.progress?.state === 'stalled') ? s.progress as { state: 'waiting' | 'stalled'; line: string } : null;
