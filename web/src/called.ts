// Who a spoken message is for, by the name it opens with: "Gemini, ..." is for the Gemini-run chats, "Claude, ..." for the
// Claude-run ones, "Codex, ..." for the Codex-run ones. No name means the chat being talked to. One message can call two or
// all three, each for a job of its own. The names
// are the owner's setting (setNames); nothing else here holds state, so test/ can pin it.
export type Boss = 'claude' | 'gemini' | 'codex';
export const BOSSES: readonly Boss[] = ['claude', 'gemini', 'codex'];
export const isBoss = (v: unknown): v is Boss => (BOSSES as readonly unknown[]).includes(v);
/** Who runs a chat, as the server says; for a chat from a server that does not say, by its provider. One Codex only stands in on is still Claude's. */
export const chatBoss = (s: { boss?: Boss; provider?: string } | null | undefined): Boss => s?.boss ?? (s?.provider === 'gemini' ? 'gemini' : 'claude');

export const DEFAULT_NAMES: Record<Boss, string> = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };
// How speech to text often hears the default names. One ending in * is an ordinary word too: it counts only with a pause after it.
// A dash stands for a space too (setNames).
const HEARD: Record<Boss, string> = { claude: 'claud clod clawed* cloud*', gemini: 'gemeni jemini geminy', codex: 'code-x* codec* codecs*' };
// What is said before a name without it being anything but a call: "Yo, Gemini, ...", "Okay, so Claude, ...".
export const HI = 'hey|hi|hello|yo|ok|okay|alright|all right|so|and|now';

/** Lower case, with every mark but an apostrophe taken for a space: how the voice page compares spoken commands. */
export const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/ +/g, ' ').trim();

let names = DEFAULT_NAMES;
/** A message's opening call: greetings, then a name. */
export let OPEN: RegExp;
let NEXT: RegExp, SAID: RegExp, WORDS: string;
let groups: Boss[] = [];
/** Whose name a match of OPEN or NEXT found. */
const whose = (m: RegExpMatchArray): Boss => groups[m.slice(1).findIndex((g) => g !== undefined)];
/** What the bosses are called, and the other spellings their names are heard as (config.ts claudeHeard, geminiHeard, codexHeard). */
export function setNames(claude: string, gemini: string, heard: Partial<Record<Boss, string>> = {}, codex: string = DEFAULT_NAMES.codex) {
  names = { claude, gemini, codex };
  // Only what means something in a pattern is escaped: under the u flag an escape of anything else ("\-") is an error.
  // A space and a dash in a name are one: speech to text writes "Ada-Bot" either way.
  const esc = (w: string) => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/[ -]+/g, String.raw`[\s-]+`);
  const words = (b: Boss) => {
    const also = heard[b] || (names[b] === DEFAULT_NAMES[b] ? HEARD[b] : '');
    return [{ w: names[b], pause: false }, ...also.split(/[\s,]+/).filter(Boolean).map((w) => ({ w: w.replace(/\*$/, ''), pause: w.endsWith('*') }))].filter((x) => x.w);
  };
  const alt = (b: Boss) => words(b).map((x) => esc(x.w) + (x.pause ? String.raw`(?=\s*[,.!:;])` : '')).join('|');
  // One group per boss, in the order of `groups`. The longer name is tried first ("Ada-Bot" before "Ada"). "Claudette",
  // "Gemini's" and "Claude-based" are not a call.
  groups = BOSSES.toSorted((a, b) => names[b].length - names[a].length);
  const ends = String.raw`(?![\p{L}\p{N}'’]|-\p{L})`, NAME = `(?:${groups.map((b) => `(${alt(b)})`).join('|')})${ends}`;
  OPEN = new RegExp(String.raw`^\W*(?:(?:${HI})\W+){0,2}${NAME}`, 'iu');
  // Another name starting an instruction of its own further in: after a pause or "and" / "then", and itself followed by
  // a pause, by "you" / "please" ("... and Gemini, you check the calendar") or by one more name and a pause ("Claude, Gemini and
  // Codex, what time is it?"). "Tell me what Gemini said" is not one.
  NEXT = new RegExp(String.raw`(?:[.!?;,]\s*(?:(?:and|then|also)\s+)*|\s+(?:(?:and|then|also)\s+)+)(?:(?:${HI})\W+){0,2}${NAME}(?=\s*[,.:;!]|\s+(?:you|please|can you|could you|will you|would you)\b|\s+and\s+(?:${groups.map(alt).join('|')})${ends}\s*[,.:;!])`, 'giu');
  // Longest first, whoever's it is: "ada bot stop" is "stop", not "bot stop".
  // Also without its accents, as a passcode is compared (spoken.ts).
  const said = [...new Set([...BOSSES.flatMap(words)].flatMap((x) => [plain(x.w), plain(x.w.normalize('NFKD').replace(/\p{M}/gu, ''))]))].filter(Boolean).sort((a, b) => b.length - a.length);
  WORDS = said.map(esc).join('|');
  SAID = new RegExp(`^((${HI}) ){0,2}(${WORDS}) `, 'u');
}
setNames(DEFAULT_NAMES.claude, DEFAULT_NAMES.gemini);

/** What a boss is called. */
export const nameOf = (b: Boss): string => names[b];
/** The name with who is behind it, when the name does not say so itself: "Ada (Claude)", or just "Claude". */
export const fullNameOf = (b: Boss): string => (names[b].toLowerCase() === b ? names[b] : `${names[b]} (${DEFAULT_NAMES[b]})`);
/** Every spelling of any name as an alternation for a pattern over plain words. */
export const nameWords = (): string => WORDS;
/** Spoken words made plain, with a boss's name taken off the front. */
export const withoutCall = (text: string): string => plain(text).replace(SAID, '');

/** The boss named in a message's first words. */
export function called(text: string): Boss | null {
  const m = text.match(OPEN);
  return m && whose(m);
}

/**
 * A spoken message as the part each boss gets ("Claude, fix the build, and Gemini, you check the calendar" is two jobs for
 * two chats at once). One part, the words untouched, unless it opens with a name and calls
 * another one further in; then one part per boss called, in the order they were, each opening with its own name. Two names with nothing between them
 * ("Claude and Gemini, what time is it?") both get what follows. Words that open with no name are never split, so talk
 * that only mentions them stays whole.
 */
export function parts(text: string): { boss: Boss | null; text: string }[] {
  const first = called(text), whole = [{ boss: first, text }];
  if (!first) return whole;
  const cuts = [{ boss: first, from: text.match(OPEN)![0].length, to: text.length }];
  for (const m of text.matchAll(NEXT)) {
    const boss = whose(m), last = cuts[cuts.length - 1];
    if (boss === last.boss) continue; // the same one again: still the same instruction
    last.to = m.index;
    cuts.push({ boss, from: m.index + m[0].length, to: text.length });
  }
  const order = [...new Set(cuts.map((c) => c.boss))];
  const said: Record<Boss, string[]> = { claude: [], gemini: [], codex: [] };
  let after = '';
  for (const c of cuts.reverse()) {
    after = text.slice(c.from, c.to).replace(/^[\s,.:;!]+|[\s,;]+$/g, '') || after; // nothing of its own: what the next one was told
    if (after) said[c.boss].unshift(after);
  }
  if (order.length < 2 || order.some((b) => !said[b].length)) return whole;
  return order.map((boss) => ({ boss, text: `${names[boss]}, ${said[boss].join(', and ')}` }));
}

/**
 * Where a spoken message goes when it is not the chat spoken to: the chat of the named boss last
 * talked to on this page (`last`), or 'new' to start one. Null = it stays where it was said.
 * The same on the locked phone.
 */
export const elsewhere = (want: Boss | null, here: Boss, last: string | null): string | null =>
  !want || want === here ? null : last ?? 'new';
