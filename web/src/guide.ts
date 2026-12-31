// What the files and knowledge guide (Guide.tsx) shows, and whether its card was put away on this device. Pure, so test/ can pin it.

/** Where the owner's files live (server/guide.ts has the same type). */
export type GuidePaths = {
  claudeMd: { path: string; status: 'active' | 'staged' | 'missing'; stagedPath?: string };
  geminiRules: { path: string; status: 'active' | 'missing' };
  codexRules?: { path: string; status: 'active' | 'missing' };
  constitution: { path: string; status: 'active' | 'bundled' | 'missing' };
  modelPolicy: { path: string | null; status: 'active' | 'custom_resolver' | 'bundled' | 'missing'; resolver?: string; fallback?: string };
  dataDir: { path: string };
  docsPath: { path: string; exists: boolean };
};

export const GUIDE_DISMISSED_KEY = 'sb.guideDismissed';

// The page's own storage is reached for inside the try: a browser that blocks it throws on the mere mention.
export function readGuideDismissed(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try { return (storage === undefined ? localStorage : storage)?.getItem(GUIDE_DISMISSED_KEY) === '1'; } catch { return false; }
}
/** False when it could not be kept: then it holds only until the page is opened again. */
export function writeGuideDismissed(dismissed: boolean, storage?: Pick<Storage, 'setItem' | 'removeItem'> | null): boolean {
  try {
    const s = storage === undefined ? localStorage : storage;
    if (!s) return false;
    if (dismissed) s.setItem(GUIDE_DISMISSED_KEY, '1'); else s.removeItem(GUIDE_DISMISSED_KEY);
    return true;
  } catch { return false; }
}

export const shouldShowGuideCard = ({ phoneLocked, guide, dismissed }: { phoneLocked: boolean; guide: GuidePaths | null; dismissed: boolean }): boolean => !phoneLocked && !!guide && !dismissed;

/** What a 'guide' message changes in the store. Null while the phone is locked: one that was still on its way when it locked shows nothing. */
export function applyGuideMessage(state: { phoneLocked: boolean; guide: GuidePaths | null; defaultCwd: string }, msg: { guide?: GuidePaths | null; defaultCwd?: unknown }): { guide: GuidePaths | null; defaultCwd: string } | null {
  if (state.phoneLocked) return null;
  return { guide: msg.guide ?? null, defaultCwd: typeof msg.defaultCwd === 'string' ? msg.defaultCwd : state.defaultCwd };
}

const STATUS_LABEL: Record<string, string> = { active: 'Active', staged: 'Written, not active', bundled: 'Bundled default', custom_resolver: 'Custom resolver', missing: 'Not created yet' };
export const guideStatusLabel = (status: string): string => STATUS_LABEL[status] ?? status;
