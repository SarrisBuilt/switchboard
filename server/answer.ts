// A tap on one of the lettered options under a reply (web/src/decision-options.ts reads them; http.ts POST
// /api/sessions/<id>/answer sends the letter). A question is Claude's or Gemini's latest reply since the owner's last message
// that offers two or more letters; a later line without options leaves it open. Its ref is that reply's transcript id, so a
// stale card can never answer a newer question. One answer per question, on record by chat and ref (answers/sent.json in the
// data folder): the same tap again is told it went, any other one is refused, and one that may or may not have arrived is
// never sent again, also after a restart.
import fs from 'node:fs';
import path from 'node:path';
import { parseDecisionOptions, type DecisionOptions } from '../web/src/decision-options.ts';

const TAIL = 1 << 20; // only the end of a transcript is read
const KEEP_MS = 30 * 86400_000;
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Does this transcript entry hold words of the owner's own (not a tool result, command echo, notification or summary)? One typed while the
 * chat was busy is saved as a queued_command attachment in prompt mode: that counts, a message of another session (isMeta) does not. */
export function typed(e: any): boolean {
  if (e.isMeta || e.isCompactSummary || e.isSidechain) return false;
  const q = e.type === 'attachment' && e.attachment?.type === 'queued_command' && e.attachment.commandMode === 'prompt' && !e.attachment.isMeta;
  if (e.type !== 'user' && !q) return false;
  const c = q ? e.attachment.prompt : e.message?.content;
  if (Array.isArray(c) && !c.some((x) => x.type === 'text' || x.type === 'image')) return false;
  const text = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '').trim();
  if (/^<(local-command|command-name|command-message|task-notification|system-reminder|bash-|user-memory)/.test(text) || /^\[Request interrupted/.test(text)) return false;
  return !!text || Array.isArray(c);
}

/** The open question in one transcript, or null. */
export function openQuestion(file: string): (DecisionOptions & { ref: string }) | null {
  const fd = fs.openSync(file, 'r');
  let text: string, cut: boolean;
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - TAIL), buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8'); cut = start > 0;
  } finally { fs.closeSync(fd); }
  let found: ReturnType<typeof openQuestion> = null;
  for (const l of text.split('\n').slice(cut ? 1 : 0)) {
    let e: any;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (typed(e)) { found = null; continue; }
    if (e.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) continue;
    const q = parseDecisionOptions(e.message.content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n'));
    // Without an id of its own a question cannot be answered; it still takes the place of the one before it, so a letter never goes to the wrong one.
    if (q) found = V4.test(e.uuid) ? { ref: e.uuid, ...q } : null;
  }
  return found;
}

const waiting = new Map<string, Promise<unknown>>();
/** One answer at a time for a chat: the next one starts when the last one is known. */
export function oneAtATime<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const mine = (waiting.get(id) ?? Promise.resolve()).then(fn), settled = mine.catch(() => {});
  waiting.set(id, settled);
  void settled.then(() => { if (waiting.get(id) === settled) waiting.delete(id); });
  return mine;
}

type Sent = { id: string; letter: string; uuid: string; at: number; uncertain?: true };
type Went = { ok: boolean; error?: string; ambiguous?: boolean; alreadyAnswered?: boolean };
export type Answered = { ok: boolean; text: string; alreadyAnswered?: true; uncertain?: true };

/**
 * Answer an open question with one letter. `send` calls `sending` right before the letter goes out and resolves with how that went.
 * `file`: the chat's transcript now. Throws, with nothing sent, when it cannot be answered this time.
 */
export function answer(id: string, ref: string, letter: string, uuid: string, o: { stateDir: string; file: () => string | null;
  view: () => { status: string; name?: string | null; title?: string | null } | null; send: (sending: () => void) => Promise<Went> }): Promise<Answered> {
  return oneAtATime(id, async () => {
    const log = path.join(o.stateDir, 'sent.json'), key = `${id}:${ref}`;
    const read = (): Record<string, Sent> => { try { return JSON.parse(fs.readFileSync(log, 'utf8')); } catch { return {}; } };
    /** What is known of this answer, on disk; null takes it off again. Read anew each time: another chat's answer may have been written meanwhile. */
    const record = (extra: { uncertain?: true } | null) => {
      const now = Date.now(), all = Object.fromEntries(Object.entries(read()).filter(([, s]) => s.at >= now - KEEP_MS));
      if (extra) all[key] = { id, letter, uuid, at: now, ...extra }; else delete all[key];
      fs.mkdirSync(o.stateDir, { recursive: true });
      fs.writeFileSync(`${log}.tmp`, JSON.stringify(all), { mode: 0o600 });
      fs.renameSync(`${log}.tmp`, log);
    };
    const entry = read()[key];
    if (entry?.uncertain) return { ok: false, uncertain: true, text: 'The earlier attempt had an uncertain result. Check the chat before answering again.' };
    if (entry?.uuid === uuid && entry.letter === letter) return { ok: true, text: 'Already sent.' };
    if (entry) return { ok: false, alreadyAnswered: true, text: `That question was already answered with ${entry.letter}.` };
    const s = o.view();
    if (!s) throw new Error('That chat is gone.');
    if (s.status === 'busy') throw new Error('That chat is working right now. Try again when it stops.');
    const file = o.file(), q = file ? openQuestion(file) : null;
    // Answered in the chat itself, or replaced by a newer question: this tap sent nothing, and says so.
    if (q?.ref !== ref) return { ok: false, alreadyAnswered: true, text: 'That question was already answered.' };
    if (!q.options.some((x) => x.letter === letter)) throw new Error(`${letter} is not one of the options.`);
    let out = false, r: Went;
    // Uncertain from the moment it goes until the reply says otherwise, so a crash in between is on record too.
    const sending = () => { record({ uncertain: true }); out = true; };
    try { r = await o.send(sending); }
    catch (e) { if (!out) throw e; r = { ok: false, ambiguous: true, error: (e as Error).message }; }
    if (r.ok) { record({}); return { ok: true, text: `Sent ${letter} to ${(s.name || s.title || 'the chat').slice(0, 60)}.` }; }
    if (out && r.ambiguous) return { ok: false, uncertain: true, text: `${r.error || 'It is not certain that the answer went.'} Check the chat before answering again.` };
    if (out) record(null); // refused for certain: it can be tried again
    if (r.alreadyAnswered) return { ok: false, alreadyAnswered: true, text: r.error || 'That question was already answered.' };
    throw new Error(r.error || 'The answer was not taken.');
  });
}
