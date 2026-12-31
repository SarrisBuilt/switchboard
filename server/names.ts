// Reads the settings that name the bosses. Pure, so config.ts can use it while it loads.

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
