// The worker drawer's pure parts: how a live event changes one open conversation (the main one or
// the drawer's, by the same rule), which workers the list tucks under their boss's chat, and where
// opening a chat leads. Pure, so test/ can pin them.

type Keyed = { key: string };
type ConvLike = { id: string; items: Keyed[]; overlay: unknown; interactions: unknown[]; bg: unknown[]; cut: string | null };

/**
 * One live event (items, overlay, interactions, bg) applied to one conversation. The same object back
 * when the event is for another chat or is no such event, so a caller can tell nothing changed.
 */
export function applyEvent<C extends ConvLike>(c: C | null, m: any): C | null {
  if (!c || c.id !== m?.id) return c;
  switch (m.t) {
    case 'items': {
      const items = c.items.slice();
      const at = new Map(items.map((it, i) => [it.key, i]));
      for (const it of [...m.append, ...m.upsert] as Keyed[]) {
        const i = at.get(it.key);
        if (i !== undefined) items[i] = it;
        else if (m.append.includes(it)) { at.set(it.key, items.length); items.push(it); }
      }
      // A branch's cut arrives with its items: the fork's inherited prefix may finish streaming
      // after the first load, and the boundary is what folds it away.
      return { ...c, items, ...(m.cut !== undefined ? { cut: m.cut } : {}) };
    }
    case 'overlay': return { ...c, overlay: m.o };
    case 'interactions': return { ...c, interactions: m.list };
    case 'bg': return { ...c, bg: m.tasks };
  }
  return c;
}

/** A generation of one open conversation: an answer is for it only while all three still hold. */
export type Gen = { seq: number; id: string | null; start: number | null };
/** An answer asked for at `asked` still fits what is open now: not reopened, replaced or moved meanwhile (the same chat reopened at the same place included). */
export const stillCurrent = (asked: Gen, now: Gen) => asked.seq === now.seq && asked.id === now.id && asked.start === now.start;

type DraftLike = { text: string; images: unknown[]; files: unknown[] };
/**
 * What the drawer's one-line box may send of a draft: its text, or nothing when the draft also holds
 * pictures or files (those go from the full chat, and stay in the draft untouched). `blocked` says why.
 */
export function drawerSend(d: DraftLike): { text: string } | { blocked: string } | null {
  const n = d.images.length + d.files.length;
  if (n) return { blocked: `Draft has ${n} attachment${n > 1 ? 's' : ''}. Use Open full to send ${n > 1 ? 'them' : 'it'}.` };
  const text = d.text.trim();
  return text ? { text } : null;
}

type Listed = { id: string; workerOf: string | null; archived: boolean; status: string };

/** A worker whose boss's chat is still there and not archived: the list leaves it out, its boss's chat shows it. */
export const tucked = (s: Listed, sessions: Record<string, Listed>) => {
  const p = s.workerOf ? sessions[s.workerOf] : undefined;
  return !!p && !p.archived;
};

/** Where opening `id` leads: a tucked worker opens its boss's chat with the worker in the drawer; anything else opens itself. */
export function openTarget(id: string, sessions: Record<string, Listed>): { select: string; drawer: string | null } {
  const s = sessions[id];
  return s && tucked(s, sessions) ? { select: s.workerOf!, drawer: s.id } : { select: id, drawer: null };
}

/** What tells a worker is at something while its own status reads idle. Optional: an older payload has none of it. */
type Working = Listed & { bgTasks?: number; retrying?: unknown; settling?: boolean };

export type CrewFlag = 'waiting' | 'retrying' | 'busy';
const PRESSING: CrewFlag[] = ['busy', 'retrying', 'waiting']; // the last one wins
/** Per boss's chat, what its workers are at when that matters on the list: one needs an answer, else one is tried again after an error, else one is working. */
export function crewFlags(sessions: Record<string, Working>): Map<string, CrewFlag> {
  const out = new Map<string, CrewFlag>();
  for (const w of Object.values(sessions)) {
    if (!w.workerOf || w.archived) continue;
    const flag = w.status === 'waiting' ? 'waiting' : w.retrying ? 'retrying' : w.status === 'busy' ? 'busy' : null;
    const had = out.get(w.workerOf);
    if (flag && (!had || PRESSING.indexOf(flag) > PRESSING.indexOf(had))) out.set(w.workerOf, flag);
  }
  return out;
}

/** The older limits a worker still runs under, or null when it runs (or will start) under today's. */
export const olderPolicy = (s: { workerPolicy?: number | null }, today: number): number | null => (s.workerPolicy != null && s.workerPolicy < today ? s.workerPolicy : null);

/** The chats with a worker at anything at all: a turn, a question, starting or stopping, background tasks, a retry or a finish still settling. */
export function crewActive(sessions: Record<string, Working>): Set<string> {
  const out = new Set<string>();
  for (const w of Object.values(sessions)) {
    if (!w.workerOf || w.archived) continue;
    if (['busy', 'waiting', 'starting', 'stopping'].includes(w.status) || (w.bgTasks ?? 0) > 0 || w.retrying || w.settling) out.add(w.workerOf);
  }
  return out;
}
