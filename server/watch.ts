// What one socket watches: the chat open on its screen (sub) and, beside it, the worker drawer (peek).
// Each slot holds its own catalog reference, so closing one never closes the other, even when both
// name the same chat. Every change here happens before the caller's first wait, so a socket's
// commands keep the order they arrived in.
export type Watcher = { sub: string | null; peek: string | null; locked: boolean };
export type Refs<T> = { open(id: string): T; close(id: string): void };

/** The open chat moves to `id` (null = none). A move closes the drawer too. The new reference when one was taken, else null. */
export function setSub<T>(c: Watcher, id: string | null, refs: Refs<T>): T | null {
  if (c.sub === id) {
    if (!id) clearPeek(c, refs); // no chat open, yet a drawer: leaving means leaving that too
    return null;
  }
  clearPeek(c, refs);
  if (c.sub) refs.close(c.sub);
  c.sub = id;
  return id ? refs.open(id) : null;
}

/** The drawer shows `id`. False while the phone is locked; null when it already shows it; else the new reference. */
export function setPeek<T>(c: Watcher, id: string, refs: Refs<T>): T | null | false {
  if (c.locked) return false;
  if (c.peek === id) return null;
  clearPeek(c, refs);
  c.peek = id;
  return refs.open(id);
}

/** The drawer closes. Safe to call any number of times. */
export function clearPeek<T>(c: Watcher, refs: Refs<T>) {
  if (!c.peek) return;
  refs.close(c.peek);
  c.peek = null;
}

/** The phone locked or unlocked: locking closes the drawer (a locked phone opens no workers). */
export function setLocked<T>(c: Watcher, on: boolean, refs: Refs<T>) {
  c.locked = on;
  if (on) clearPeek(c, refs);
}

/** The socket is gone: every reference it held goes with it. */
export function dropAll<T>(c: Watcher, refs: Refs<T>) {
  clearPeek(c, refs);
  if (c.sub) refs.close(c.sub);
  c.sub = null;
}

/** Does this socket want live news of `id`? Once per socket, whichever slot shows it. */
export const watches = (c: Watcher, id: string) => c.sub === id || c.peek === id;
