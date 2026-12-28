// Optional: a routine of the owner's own that waits for a reply to be heard to its end (lights that go out after the
// last word, say). SB_ROUTINE_SCRIPT names the script; unset or absent, nothing here does anything.
//
// The script arms it by writing armed.json ({"at": <ms>, "sid": <the chat it came from, or null>}) in SB_ROUTINE_DIR. The
// next reply read aloud for that chat claims it (claimed.json), and the page saying that audio ended runs
// `<script> fire claimed <at> <why>`. A reply that is never read or never finished fires nothing, so the script keeps
// a backstop of its own; a restart here loses nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SCRIPT = process.env.SB_ROUTINE_SCRIPT || '';
const DIR = process.env.SB_ROUTINE_DIR || path.join(os.homedir(), '.cache', 'switchboard', 'routine');
const FRESH = 3 * 60_000; // older than the script's backstop: it has been fired or given up on already
const claimed = new Map<string, number>(); // speech id -> the arm it carries (its `at`, the arm's token)
const ready = () => !!SCRIPT && fs.existsSync(SCRIPT);

/** A Node script by its ending; anything else must be executable. A script that cannot start is logged, never thrown. */
function fire(args: string[]) {
  const node = /\.[cm]?js$/.test(SCRIPT);
  const child = spawn(node ? process.execPath : SCRIPT, node ? [SCRIPT, ...args] : args, { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.error(`routine: ${e.message}`));
  child.unref();
}

/** On a reply queued to be read aloud: take the armed routine if it is fresh and for this chat. */
export function claim(id: string, sid: string | null, now = Date.now()): boolean {
  if (!ready()) return false;
  let a: { at?: number; sid?: string | null };
  try { a = JSON.parse(fs.readFileSync(path.join(DIR, 'armed.json'), 'utf8')); } catch { return false; }
  if (!a?.at || now - a.at > FRESH || (a.sid && a.sid !== sid)) return false;
  try { fs.renameSync(path.join(DIR, 'armed.json'), path.join(DIR, 'claimed.json')); } catch { return false; }
  claimed.set(id, a.at);
  return true;
}

/** The page finished (or stopped) playing speech id: if it carried the routine, fire it now. */
export function ended(id: string, run: (args: string[]) => void = fire): boolean {
  const at = claimed.get(id);
  if (!claimed.delete(id)) return false;
  run(['fire', 'claimed', String(at), 'reply finished playing']); // the script fires only if that arm is still the one claimed
  return true;
}
