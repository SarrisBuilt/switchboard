// Whole spoken commands to the voice page itself, never sent to a chat. The bosses' names in them are the owner's setting
// (called.ts setNames), so what depends on one is built when asked. test/spoken.test.ts pins what counts.
import { HI, nameWords, parts, withoutCall } from './called.ts';

/** What was said without capitals, punctuation or the name it opens with. */
export const said = (text: string) => withoutCall(text.replace(/[‘’]/g, "'"));

// Mute: the mic stays shut until Unmute or a tap. Drop: nothing sent, listen again.
export const MUTE_SAID = /^(please )?(stop listening( to me)?|mute( the)?( mic(rophone)?| yourself)?|turn off the mic(rophone)?)( please)?$/;
export const DROP_SAID = /^(stop|stop talking|never ?mind|cancel|be quiet|quiet|hold on|wait)$/;
/** Exit: the voice page closes and the music goes on. Only when that is all that was said: "I'm done with the invoice" is a message. */
export const isExitPhrase = (text: string) =>
  new RegExp(`^(please )?(exit|close|leave|dismiss|bye|goodbye|i'?m done|we'?re done|all done|that'?s all|done|back to music|resume music|go away)( (${nameWords()}))?( please)?$`, 'u').test(said(text));

// The passcode that opens the locked phone's page (server/voice-passcode.ts): "unlock four two nine one". Whatever starts like
// it is an attempt, misheard or cut short, so that no passcode ends up in a chat.
const UNLOCK = new RegExp(`^(?:(?:${HI}) ){0,2}(?:please )?(?:voice )?(?:un ?lock|pass ?code|pass ?phrase)(?= |$)`);
// Accents go first, so that what is typed and what is heard compare alike.
const attempt = (text: string) => said(text.normalize('NFKD').replace(/\p{M}/gu, ''));
export const isUnlockAttempt = (text: string): boolean => UNLOCK.test(attempt(text));
/**
 * Is there one anywhere in a longer message ("Claude, lights on, and Gemini, unlock four two nine one")? Each boss's part, and
 * whatever follows a name, a pause or an "and". Asked only when the phone was locked, or open by the passcode, at some point since
 * the owner began to speak (voice.ts finish): on an unlocked one "unlock the garage door" is a message.
 */
export const hidesUnlock = (text: string): boolean => [text, ...parts(text).map((p) => p.text),
  ...text.split(new RegExp(`(?<![\\p{L}\\p{N}])(?=(?:${nameWords()})(?![\\p{L}\\p{N}]))`, 'iu')),
  ...text.split(/[.!?;:,]+|\b(?:and|then|also)\b/i)].some(isUnlockAttempt);
/** What was said after "unlock"; without what to unlock and a "please", and only here (server/voice-passcode.ts refuses a passcode this would change). null when that is nothing, or only what to unlock ("unlock my phone"). */
export function extractUnlockPhrase(text: string): string | null {
  const s = attempt(text), m = s.match(UNLOCK);
  if (!m) return null;
  return s.slice(m[0].length).replace(/ please$/, '').replace(/^ please(?= |$)/, '').replace(new RegExp(`^ (?:(?:the|my) )?(?:${nameWords()}|phone|chat)(?= |$)`, 'u'), '').trim() || null;
}
/** The passcode as it is said when it was just asked for: by itself, or after "unlock" out of habit. null when that is nothing. */
export const barePasscode = (text: string): string | null => extractUnlockPhrase(isUnlockAttempt(text) ? text : `unlock ${text}`);
/** Ends it early. "Lock the front door" is a message, never this. */
export const isLockPhrase = (text: string): boolean =>
  new RegExp(`^(?:please )?(?:re ?lock|lock(?: up| (?:${nameWords()})| the phone| my phone| phone| chat)?)(?: please)?$`, 'u').test(said(text));
