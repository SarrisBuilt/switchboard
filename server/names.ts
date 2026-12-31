// Reads the settings that name the bosses and list the voices. Pure, so config.ts can use it while it loads.

/** A boss's name from its setting: letters, digits, spaces, dots and dashes, starting with a letter, 24 at most. */
export function bossName(v: string | undefined, fallback: string): string {
  const n = (v ?? '').trim();
  if (!n) return fallback;
  if (!/^\p{L}[\p{L}\p{N} .-]{0,23}$/u.test(n)) throw new Error(`Not a usable boss name: ${n.slice(0, 40)}`);
  return n;
}

/** A setting that names one of the three bosses; `empty` when it is not set. Anything else is an error, never a guess. */
export function bossSetting<T>(name: string, v: string | undefined, empty: T): 'claude' | 'gemini' | 'codex' | T {
  const b = (v ?? '').trim().toLowerCase();
  if (!b) return empty;
  if (b !== 'claude' && b !== 'gemini' && b !== 'codex') throw new Error(`${name} must be claude, gemini or codex, not "${b.slice(0, 40)}"`);
  return b;
}

export type VoiceSettings = { stability?: number; similarity_boost?: number; style?: number; speed?: number; use_speaker_boost?: boolean };
export type Offered = { id: string; name: string; note: string; model?: string; tag?: string; settings?: VoiceSettings };
/** SB_VOICES: a JSON list of voices to offer beside the bosses' own. */
export function voiceList(v: string | undefined): Offered[] {
  if (!v?.trim()) return [];
  let list: any;
  try { list = JSON.parse(v); } catch { throw new Error('SB_VOICES is not valid JSON'); }
  if (!Array.isArray(list) || !list.every((x) => typeof x?.id === 'string' && /^\w{1,64}$/.test(x.id))) throw new Error('SB_VOICES must be a list of {id, name, ...}');
  return list.map((x) => ({ id: x.id, name: String(x.name ?? 'Voice').slice(0, 40), note: String(x.note ?? '').slice(0, 80),
    ...(typeof x.model === 'string' ? { model: x.model } : {}), ...(typeof x.tag === 'string' ? { tag: x.tag } : {}),
    ...(x.settings && typeof x.settings === 'object' ? { settings: x.settings } : {}) }));
}
