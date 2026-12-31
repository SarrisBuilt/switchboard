// Whether the setup form (Setups.tsx) holds something not saved yet. Pure, so test/ can pin it.
import type { Boss } from './called.ts';
export type SetupDraft = { id?: string; name?: string; boss: Boss; model?: string | null; effort?: string | null; mode?: string | null; prompt?: string; notes?: string };

/** A draft with its gaps filled the way the form shows them, so "not set" and "the default" compare as the same. */
export function normalizeSetupDraft(d: SetupDraft) {
  return { name: d.name ?? '', boss: d.boss, model: d.model || null, effort: d.effort || null, mode: d.mode || 'bypassPermissions', prompt: d.prompt ?? '', notes: d.notes ?? '' };
}

export function isSetupDirty(initial: SetupDraft, current: SetupDraft): boolean {
  const a = normalizeSetupDraft(initial), b = normalizeSetupDraft(current);
  return (Object.keys(a) as (keyof typeof a)[]).some((k) => a[k] !== b[k]);
}
