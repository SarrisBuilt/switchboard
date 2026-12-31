// Who a message is for, by the name it opens with: "Gemini, ..." is for the Gemini-run chats, "Claude, ..." for the Claude-run
// ones, "Codex, ..." for the Codex-run ones. The names are the owner's setting (setNames); nothing else here holds state, so
// test/ can pin it.
export type Boss = 'claude' | 'gemini' | 'codex';
export const BOSSES: readonly Boss[] = ['claude', 'gemini', 'codex'];
export const isBoss = (v: unknown): v is Boss => (BOSSES as readonly unknown[]).includes(v);
/** Who runs a chat, as the server says; for a chat from a server that does not say, by its provider. One Codex only stands in on is still Claude's. */
export const chatBoss = (s: { boss?: Boss; provider?: string } | null | undefined): Boss => s?.boss ?? (s?.provider === 'gemini' ? 'gemini' : 'claude');

export const DEFAULT_NAMES: Record<Boss, string> = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };
// What may come before a name without it being anything but a call: "Hey Gemini, ...", "Okay, so Claude, ...".
const HI = 'hey|hi|hello|yo|ok|okay|alright|all right|so|and|now';

let names = DEFAULT_NAMES;
let order: Boss[] = [];
/** A message's opening call: greetings, then a name. One group per boss, in the order of `order`. */
let OPEN: RegExp;
/** What the bosses are called (config.ts claudeName, geminiName, codexName). */
export function setNames(to: Record<Boss, string>) {
  names = to;
  // Only what means something in a pattern is escaped: under the u flag an escape of anything else ("\-") is an error.
  // A space and a dash in a name are one: "Ada Bot" is "Ada-Bot".
  const esc = (w: string) => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/[ -]+/g, String.raw`[\s-]+`);
  // The longer name is tried first ("Ada-Bot" before "Ada"). "Claudette", "Gemini's" and "Claude-based" are not a call.
  order = BOSSES.toSorted((a, b) => names[b].length - names[a].length);
  OPEN = new RegExp(String.raw`^\W*(?:(?:${HI})\W+){0,2}(?:${order.map((b) => `(${esc(names[b])})`).join('|')})(?![\p{L}\p{N}'’]|-\p{L})`, 'iu');
}
setNames(DEFAULT_NAMES);

/** What a boss is called. */
export const nameOf = (b: Boss): string => names[b];
/** The name with who is behind it, when the name does not say so itself: "Ada (Claude)", or just "Claude". */
export const fullNameOf = (b: Boss): string => (names[b].toLowerCase() === b ? names[b] : `${names[b]} (${DEFAULT_NAMES[b]})`);

/** The boss named in a message's first words. */
export function called(text: string): Boss | null {
  const m = text.match(OPEN);
  return m && order[m.slice(1).findIndex((g) => g !== undefined)];
}
