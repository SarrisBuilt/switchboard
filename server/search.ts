// Full-text search over what the conversations show: typed prompts, replies and each tool
// call's one-liner (with the first line of what it ran). A cache beside the main database: delete search.sqlite and it rebuilds.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { prefs, origins } from './db.ts';
import { readLines, parse } from './jsonl.ts';
import { Conversation } from './transcript.ts';
import { journalPath } from './provider-state.ts';
import type { FailureCounter } from './health.ts';

const VERSION = 3; // bump when what gets indexed changes: the index is rebuilt
const EVERY = 30_000;
const PER_SESSION = 3;
const MAX_HITS = 90;

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(config.dataDir, 'search.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000');
if ((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version !== VERSION) {
  db.exec(`DROP TABLE IF EXISTS msgs; DROP TABLE IF EXISTS indexed; PRAGMA user_version = ${VERSION}`);
}
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS msgs USING fts5(
    session_id UNINDEXED, key UNINDEXED, k UNINDEXED, at UNINDEXED, body,
    tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
  CREATE TABLE IF NOT EXISTS indexed (path TEXT PRIMARY KEY, session_id TEXT NOT NULL, stamp TEXT NOT NULL);
`);

function tx(fn: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Counts the invalidations of each session, so a reading that was under way when one came is not kept.
const stale = new Map<string, number>();

/** Drop what is indexed of a session, so its transcript is read again even though the file did not change. */
export function invalidate(id: string) {
  stale.set(id, (stale.get(id) ?? 0) + 1);
  // Read again at the next touch, without the wait a busy transcript gets.
  for (const { path: p } of db.prepare('SELECT path FROM indexed WHERE session_id = ?').all(id) as { path: string }[]) {
    clearTimeout(timers.get(p)); timers.delete(p); seen.delete(p);
  }
  tx(() => {
    db.prepare('DELETE FROM msgs WHERE session_id = ?').run(id);
    db.prepare('DELETE FROM indexed WHERE session_id = ?').run(id);
  });
}

function forget(p: string, id: string) {
  db.prepare('DELETE FROM msgs WHERE session_id = ?').run(id);
  db.prepare('DELETE FROM indexed WHERE path = ?').run(p);
}

/** Really gone, as opposed to there but not readable just now (no permission, a disk error): only then is its index dropped. */
const isGone = (e: any) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';

// Transcripts deleted while the daemon was off.
for (const r of db.prepare('SELECT path, session_id FROM indexed').all() as { path: string; session_id: string }[]) {
  try { fs.statSync(r.path); } catch (e) { if (isGone(e)) tx(() => forget(r.path, r.session_id)); }
}

/** Bring one transcript's rows up to date, and say what that took. Nothing is read when the file has not changed. */
export async function sync(p: string): Promise<'synced' | 'unchanged' | 'missing'> {
  const id = path.basename(p, '.jsonl');
  const mixed = journalPath(config.dataDir, id);
  if (p !== mixed && fs.existsSync(mixed)) p = mixed;
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch (e) {
    if (!isGone(e)) throw e;
    tx(() => forget(p, id));
    return 'missing';
  }
  const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
  const have = db.prepare('SELECT stamp FROM indexed WHERE path = ?').get(p) as { stamp: string } | undefined;
  if (have?.stamp === stamp) return 'unchanged';
  // SHORTCUT: a changed file is read again from the start, because what a conversation shows
  // depends on the whole file (a rewind hides earlier messages). Index only the
  // appended entries if that gets slow for a large history.
  const conv = new Conversation(origins.get);
  const round = stale.get(id);
  await readLines(p, 0, (line) => conv.consume(parse(line)), st.size);
  if (stale.get(id) !== round) return sync(p);
  tx(() => {
    forget(p, id);
    const ins = db.prepare('INSERT INTO msgs (session_id, key, k, at, body) VALUES (?, ?, ?, ?, ?)');
    // A branch's inherited part is its parent's: those words are found there, once.
    const cut = prefs.get(id)?.branch_at;
    const key = cut ? conv.cutKey(cut) : null;
    for (const it of conv.list.slice(key ? conv.list.findIndex((x) => x.key === key) + 1 : 0)) {
      // A call's one-liner says what it did; the first line of its input keeps the raw command findable.
      // An edit sent as JSON (transcript.ts toolInput) opens with a brace, so its path is taken out of it.
      const first = it.name === 'Edit' && it.input?.startsWith('{\n') ? JSON.parse(it.input).file_path : (it.input ?? '').split('\n')[0];
      const body = it.k === 'user' || it.k === 'text' ? it.text : it.k === 'tool' ? `${it.name} ${it.summary}\n${first}` : '';
      if (body) ins.run(id, it.key, it.origin ? it.origin.kind : it.k, it.at, body);
    }
    db.prepare('INSERT INTO indexed (path, session_id, stamp) VALUES (?, ?, ?)').run(p, id, stamp);
  });
  return 'synced';
}

let healthCounter: FailureCounter | null = null;
/** Who hears whether transcripts could be read into the index (null = nobody any more). */
export function attachHealth(counter: FailureCounter | null): void { healthCounter = counter; }

// A transcript seen for the first time is checked at once; after that at most every 30 s, so
// a busy session is not read again for every line it writes.
const seen = new Set<string>();
const timers = new Map<string, NodeJS.Timeout>();
const todo = new Set<string>();
let working = false;

/** The transcript at this path changed, appeared or went away. */
export function touch(p: string) {
  if (timers.has(p)) return;
  const run = () => { timers.delete(p); todo.add(p); void drain(); };
  if (seen.has(p)) timers.set(p, setTimeout(run, EVERY).unref());
  else { seen.add(p); run(); }
}

async function drain() {
  if (working) return;
  working = true;
  try {
    for (const p of todo) {
      todo.delete(p);
      // A file that did not change or is gone says nothing about whether indexing works.
      try { if (await sync(p) === 'synced') healthCounter?.ok('Ready'); }
      catch (e) { console.error(`search index ${p}:`, e); healthCounter?.fail((e as Error).message); }
    }
  } finally { working = false; }
}

/** Transcripts still waiting to be read (results are incomplete until this is 0). */
export const pending = () => todo.size + Number(working);

/**
 * The owner's words as an FTS5 query: every word must appear, as the start of a word (two
 * and three letter starts are in the table's prefix index; a single letter only counts as a
 * whole word, since "everything starting with a" is slow and useless). "Quoted text" is an
 * exact phrase.
 */
export function ftsQuery(q: string): string {
  return (q.replace(/[\x00-\x1f]/g, ' ').match(/"[^"]*"|\S+/g) ?? [])
    .map((w) => (w.length > 1 && w.startsWith('"') && w.endsWith('"') ? { s: w.slice(1, -1), star: '' } : { s: w.replaceAll('"', ''), star: '*' }))
    .filter((w) => /[\p{L}\p{N}]/u.test(w.s))
    .map((w) => `"${w.s}"${w.s.length > 1 ? w.star : ''}`)
    .join(' ');
}

export type Hit = { key: string; k: string; at: number; snip: string };
export type Found = { id: string; n: number; hits: Hit[] };

/**
 * Sessions that contain the words, the one with the most matches first, each with its best
 * few matches (what the owner typed or was answered before tool lines and Switchboard's own notices).
 * Matched words in a snippet sit between \x01 and \x02.
 */
export function search(q: string): Found[] {
  const match = ftsQuery(q);
  if (!match) return [];
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT rowid, session_id AS id, key, k, at,
        row_number() OVER (PARTITION BY session_id ORDER BY k NOT IN ('user', 'text'), rank) AS rn,
        count(*) OVER (PARTITION BY session_id) AS n,
        max(at) OVER (PARTITION BY session_id) AS last
      FROM msgs WHERE msgs MATCH ?)
    WHERE rn <= ${PER_SESSION} ORDER BY n DESC, last DESC, id, rn LIMIT ${MAX_HITS}`)
    .all(match) as { rowid: number; id: string; key: string; k: string; at: number; n: number }[];
  // The cast matters: node:sqlite binds a number as a float, and FTS5 ignores a float rowid.
  const snip = db.prepare(`SELECT snippet(msgs, 4, char(1), char(2), '…', 16) AS s FROM msgs WHERE msgs MATCH ? AND rowid = CAST(? AS INTEGER)`);
  const out = new Map<string, Found>();
  for (const r of rows) {
    if (!out.has(r.id)) out.set(r.id, { id: r.id, n: r.n, hits: [] });
    out.get(r.id)!.hits.push({ key: r.key, k: r.k, at: r.at, snip: (snip.get(match, r.rowid) as { s: string }).s });
  }
  return [...out.values()];
}
