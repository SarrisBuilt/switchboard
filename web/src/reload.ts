// When a new web build is out, an open page reloads by itself, but only when nothing would be lost by it.
// Pure decisions, no DOM: App.tsx gathers the snapshot, test/build-reload.test.ts checks the rules.

export type ReloadSnap = {
  pageBuild: string; // the build this page's bundle was made by ('dev' under the Vite dev server)
  targetBuild: string | null; // the build the server has on disk now
  hasDraftText: boolean;
  hasDraftAttachments: boolean;
  hasInFlightOutbox: boolean;
  hasOutboxImages: boolean; // a message not yet accepted still holds its pictures' bytes, for a retry; a reload drops them
  voiceActive: boolean;
  inputFocused: boolean;
  dialogOpen: boolean;
  alreadyReloadedBuild: string | null; // the build this tab last reloaded for: never loop on it
  canPersistGuard: boolean; // false once sessionStorage refused that note: without it a reload could loop, so only a tap reloads
};

/** What a reload now would lose, even one they ask for. Text drafts are kept in localStorage, so they survive. */
export function manualReloadBlockReason(s: ReloadSnap): string | null {
  if (s.voiceActive) return 'Finish voice recording or playback first';
  if (s.hasInFlightOutbox) return 'Waiting for a message to finish sending';
  if (s.hasOutboxImages) return 'Unsent pictures would be cleared';
  if (s.hasDraftAttachments) return 'Attached pictures or files would be cleared';
  return null;
}

/** A reload they did not ask for also waits for them to stop typing, clear their draft and close any open panel. */
export function autoReloadBlockReason(s: ReloadSnap): string | null {
  const manual = manualReloadBlockReason(s);
  if (manual) return manual;
  if (s.hasDraftText) return 'Finish or clear your draft';
  if (s.inputFocused) return 'Finish typing';
  if (s.dialogOpen) return 'Close the open dialog';
  return null;
}

/** What the store's pending update becomes when the server names its build: the build when it differs from this page's,
 *  null when it matches (clearing a stale one), undefined (leave it) for the dev server or a missing token. */
export function updateBuildFor(pageBuild: unknown, serverBuild: unknown): string | null | undefined {
  if (typeof serverBuild !== 'string' || !serverBuild || typeof pageBuild !== 'string' || !pageBuild || pageBuild === 'dev') return undefined;
  return serverBuild === pageBuild ? null : serverBuild;
}

export function hasPendingUpdate(s: Pick<ReloadSnap, 'pageBuild' | 'targetBuild'>): boolean {
  return !!s.pageBuild && s.pageBuild !== 'dev' && !!s.targetBuild && s.targetBuild !== s.pageBuild;
}

export function shouldAutoReload(s: ReloadSnap): boolean {
  return hasPendingUpdate(s) && s.canPersistGuard && s.alreadyReloadedBuild !== s.targetBuild && autoReloadBlockReason(s) === null;
}
