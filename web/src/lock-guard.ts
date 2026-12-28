// Fetches whose answer a locked phone may not show. One asked for before a lock never lands after it, not even once the
// phone is unlocked again. Pure, so test/ can pin it.

/** Advance the lock generation only on an actual lock or unlock transition (repeated identical messages leave it as it was). */
export const nextLockState = (cur: { locked: boolean; gen: number }, locked: boolean) => ({
  locked,
  gen: cur.gen + (locked === cur.locked ? 0 : 1),
  changed: locked !== cur.locked,
});

/** Server-pushed lock state applies only on browser pages without the native phone bridge (the bridge itself is authoritative). */
export const reconcileServerLock = (hasPhoneBridge: boolean, cur: { locked: boolean; gen: number }, serverLocked: boolean) =>
  hasPhoneBridge ? { ...cur, changed: false } : nextLockState(cur, serverLocked);

/**
 * What the server's word on the lock ('lock') means inside the phone app: the page's state from it, or null when it says nothing new.
 * The app alone says whether the phone is locked (`device`); the server can only open that lock for a while, by the spoken
 * passcode, and end that again. `asked`: the page has told the server how the phone stands and has no answer yet, so this word is from before.
 */
export const phoneLockFrom = (device: boolean, asked: boolean, m: { on?: unknown; voiceUntil?: unknown }): { locked: boolean; voiceUntil: number | null } | null => {
  if (!device || asked) return null;
  if (m.on !== false) return { locked: true, voiceUntil: null };
  return typeof m.voiceUntil === 'number' ? { locked: false, voiceUntil: m.voiceUntil } : null;
};

/** True when a protected panel opened at `openedGen` must shut (locked now, or locked and unlocked again since opening, even if batched). */
export const shouldShutOnLock = (locked: boolean, lockGen: number, openedGen: number) => locked || lockGen !== openedGen;

/** `getState`: is the phone locked now, and how many times it has locked or unlocked so far. */
export function createLockGuard(getState: () => { locked: boolean; gen: number }) {
  const inFlight = new Set<AbortController>();
  return {
    /** What `fn` gives, or null when the phone is locked or was at any moment meanwhile. A failure that still counts is thrown on. */
    async run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
      const { locked, gen } = getState();
      if (locked) return null;
      const ctl = new AbortController();
      inFlight.add(ctl);
      const stale = () => { const now = getState(); return ctl.signal.aborted || now.locked || now.gen !== gen; };
      try {
        const got = await fn(ctl.signal);
        return stale() ? null : got;
      } catch (e) {
        if (stale()) return null;
        throw e;
      } finally { inFlight.delete(ctl); }
    },
    /** The phone locks: everything under way is called off. */
    abortAll() {
      for (const ctl of inFlight) ctl.abort();
      inFlight.clear();
    },
  };
}
