// Switchboard's own state. Never written into Claude's files.
// Every metadata mutation goes through `mutate`, which snapshots the rows it touches
// so the change can be undone (and the undo redone) with one token.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.ts';
import { BOSSES, type Boss } from './provider-state.ts';
import { ORIGIN_KINDS, type MessageOrigin, type OriginKind } from './transcript.ts';

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(config.dataDir, 'switchboard.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sort REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS prefs (
    session_id TEXT PRIMARY KEY, name TEXT, group_id TEXT,
    pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
    seen_at INTEGER, created_by TEXT, created_at INTEGER, cwd TEXT);
  CREATE TABLE IF NOT EXISTS undo (
    token TEXT PRIMARY KEY, at INTEGER NOT NULL, label TEXT NOT NULL, ops TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY, session_id TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL,
    offset INTEGER NOT NULL, meta TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS owners (
    session_id TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT, pid INTEGER, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT, name TEXT,
    created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS pairings (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE IF NOT EXISTS filing (
    session_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL, unclear INTEGER NOT NULL,
    nprompts INTEGER NOT NULL, group_name TEXT, title TEXT, model TEXT, undo TEXT);
  CREATE TABLE IF NOT EXISTS progress (
    session_id TEXT PRIMARY KEY, judged_at INTEGER NOT NULL, state TEXT NOT NULL, line TEXT NOT NULL,
    at INTEGER NOT NULL, fails INTEGER NOT NULL DEFAULT 0, model TEXT);
  CREATE TABLE IF NOT EXISTS autocompact (session_id TEXT PRIMARY KEY, armed INTEGER NOT NULL DEFAULT 0, op TEXT, at INTEGER);
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, auth_session_id TEXT, ua TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, credential_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER, ip TEXT, ua TEXT, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS msg_origins (
    uuid TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
    source_session TEXT, task_id TEXT, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS msg_origins_session ON msg_origins(session_id);
  CREATE TABLE IF NOT EXISTS effects (
    kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
    seq INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
    due INTEGER NOT NULL, since INTEGER NOT NULL,
    PRIMARY KEY (kind, key));
  CREATE INDEX IF NOT EXISTS effects_due ON effects(kind, due, seq);
`);

// Added after the first release: per-session launch settings (null = default).
// no_compact = 1 keeps auto-compact away from that session. context_id/context_name: the
// background the session was started with (context.ts); set at creation, never changed.
// branch_of/branch_at: the session this one was branched from and the entry it was cut at (the
// last one it inherits); set at creation, never changed. route_pin = 1: the owner picked the
// model or effort by hand, so auto-pick leaves the session alone; route_note: auto-pick's last pick and why.
// done_at: the owner marked the chat done; holds while its last activity is no later than this (progress.ts).
// group_by: who set its group: 'owner' by hand (filing.ts never moves it again), 'filer' the filer; null = at creation or before filing.
// worker_of: the chat whose boss started this one as a worker (crew.ts). setup_prompt: the extra instruction of the saved setup it
// was started from; both set at creation, never changed.
for (const [col, type] of [['model', 'TEXT'], ['effort', 'TEXT'], ['perm_mode', 'TEXT'], ['no_compact', 'INTEGER'], ['context_id', 'TEXT'], ['context_name', 'TEXT'], ['branch_of', 'TEXT'], ['branch_at', 'TEXT'], ['route_pin', 'INTEGER'], ['route_note', 'TEXT'], ['done_at', 'INTEGER'], ['group_by', 'TEXT'], ['worker_of', 'TEXT'], ['setup_prompt', 'TEXT']]) {
  const have = (db.prepare('PRAGMA table_info(prefs)').all() as { name: string }[]).some((c) => c.name === col);
  if (!have) db.exec(`ALTER TABLE prefs ADD COLUMN ${col} ${type}`);
}

export type Group = { id: string; name: string; sort: number; created_at: number; deleted: number };
export type Prefs = {
  session_id: string; name: string | null; group_id: string | null; pinned: number; archived: number;
  seen_at: number | null; created_by: string | null; created_at: number | null; cwd: string | null;
  model: string | null; effort: string | null; perm_mode: string | null; no_compact: number | null;
  context_id: string | null; context_name: string | null;
  branch_of: string | null; branch_at: string | null;
  route_pin: number | null; route_note: string | null;
  done_at: number | null; group_by: string | null;
  worker_of: string | null; setup_prompt: string | null;
};
type Table = 'prefs' | 'groups';
type Vals = Record<string, string | number | null>;
// Field-level: an undo puts back only the fields its edit changed, and refuses if any of
// them changed again since (so undoing a rename never touches a later pin).
type Op = { table: Table; key: string; before: Vals; after: Vals };

const keyCol: Record<Table, string> = { prefs: 'session_id', groups: 'id' };
// What a missing row means: a session with no prefs yet, or a group that does not exist (= deleted).
const DEFAULTS: Record<Table, Vals> = {
  prefs: { name: null, group_id: null, pinned: 0, archived: 0 },
  groups: { deleted: 1 },
};

function read(table: Table, key: string, fields: string[]): Vals {
  const row = db.prepare(`SELECT * FROM ${table} WHERE ${keyCol[table]} = ?`).get(key) as Vals | undefined;
  return Object.fromEntries(fields.map((f) => [f, row ? (row[f] ?? null) : (DEFAULTS[table][f] ?? null)]));
}

function write(table: Table, key: string, vals: Vals) {
  if (table === 'prefs') ensurePrefs(key);
  else if (!db.prepare('SELECT 1 FROM groups WHERE id = ?').get(key)) return; // never existed: nothing to restore
  const f = Object.keys(vals);
  db.prepare(`UPDATE ${table} SET ${f.map((k) => `${k} = ?`).join(', ')} WHERE ${keyCol[table]} = ?`).run(...f.map((k) => vals[k]), key);
}

type Hook = () => void;
let commitHooks: Hook[] = [];
const frames: Hook[][] = []; // the open transactions, outermost first: what each undoes in memory if it is rolled back
/** The database has already decided by the time a hook runs, so one that fails is reported and never changes the outcome. */
const runHooks = (hooks: Hook[]) => { for (const h of hooks) { try { h(); } catch (e) { console.error('transaction hook', e); } } };

/** Run `fn` (never async) in a transaction. Inside another one it is a savepoint: a throw undoes only its own part. */
export function tx<T>(fn: () => T): T {
  const depth = frames.length, sp = `sp_${depth}`, mark = commitHooks.length;
  let result: T;
  db.exec(depth ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
  frames.push([]);
  try {
    result = fn();
    db.exec(depth ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
  } catch (e) {
    const undone = frames.pop()!;
    commitHooks.length = mark; // what this part queued never happened
    // SQLite may have rolled back by itself already (disk full): the first error is the one worth hearing.
    try { db.exec(depth ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}` : 'ROLLBACK'); } catch { /* nothing left open */ }
    runHooks(undone.reverse());
    throw e;
  }
  const kept = frames.pop()!;
  if (depth) { frames[depth - 1].push(...kept); return result; }
  const hooks = commitHooks;
  commitHooks = [];
  runHooks(hooks);
  return result;
}
/** Once the outermost transaction has committed (now, outside one); never if the part that asked was rolled back. */
export function afterCommit(fn: Hook) { if (frames.length) commitHooks.push(fn); else fn(); }
/** If the transaction around this is rolled back: puts back what was changed in memory. Nothing to do outside one. */
export function onRollback(fn: Hook) { frames.at(-1)?.push(fn); }

function record(label: string, ops: Op[]) {
  const token = crypto.randomBytes(9).toString('base64url');
  db.prepare('INSERT INTO undo (token, at, label, ops) VALUES (?, ?, ?, ?)').run(token, Date.now(), label, JSON.stringify(ops));
  db.prepare('DELETE FROM undo WHERE at < ?').run(Date.now() - 7 * 86400_000);
  return token;
}

/** Apply `fn` and return an undo token for the listed fields of the listed rows. */
export function mutate(label: string, touches: [Table, string, string[]][], fn: () => void): string {
  return tx(() => {
    const before = touches.map(([t, k, f]) => read(t, k, f));
    fn();
    return record(label, touches.map(([t, k, f], i) => ({ table: t, key: k, before: before[i], after: read(t, k, f) })));
  });
}

export type UndoResult = { ok: true; label: string; token: string; sessions: string[] } | { ok: false; why: string };

/** Undo a mutation. Returns a fresh token that redoes it. */
export function undo(token: string): UndoResult {
  return tx(() => {
    const u = db.prepare('SELECT * FROM undo WHERE token = ? AND used = 0').get(token) as { label: string; ops: string } | undefined;
    if (!u) return { ok: false, why: 'Nothing to undo (already undone or expired).' };
    const ops = JSON.parse(u.ops) as Op[];
    const changed = ops.some((o) => JSON.stringify(read(o.table, o.key, Object.keys(o.after))) !== JSON.stringify(o.after));
    if (changed) return { ok: false, why: 'Changed again since then, so nothing was undone.' };
    for (const o of ops) write(o.table, o.key, o.before);
    db.prepare('UPDATE undo SET used = 1 WHERE token = ?').run(token);
    return { ok: true, label: u.label, token: record(u.label, ops.map((o) => ({ table: o.table, key: o.key, before: o.after, after: o.before }))), sessions: ops.filter((o) => o.table === 'prefs').map((o) => o.key) };
  });
}

const ensurePrefs = (id: string) => db.prepare('INSERT OR IGNORE INTO prefs (session_id) VALUES (?)').run(id);

export const prefs = {
  all: () => db.prepare('SELECT * FROM prefs').all() as Prefs[],
  get: (id: string) => db.prepare('SELECT * FROM prefs WHERE session_id = ?').get(id) as Prefs | undefined,
  set(id: string, patch: Partial<Omit<Prefs, 'session_id'>>) {
    ensurePrefs(id);
    const keys = Object.keys(patch);
    if (!keys.length) return;
    db.prepare(`UPDATE prefs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE session_id = ?`)
      .run(...keys.map((k) => (patch as Record<string, string | number | null>)[k]), id);
  },
  /** Not undoable on purpose: read state, not a user edit. */
  seen(id: string, at: number) { ensurePrefs(id); db.prepare('UPDATE prefs SET seen_at = ? WHERE session_id = ?').run(at, id); },
};

export const groups = {
  // `n`: the group's place among all groups ever made (the order they were added in), deleted ones
  // included. Its colour hangs on it, so reordering, renaming or deleting groups never repaints one.
  all: () => db.prepare(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (ORDER BY rowid) - 1 AS n FROM groups)
    WHERE deleted = 0 ORDER BY sort, name`).all() as (Group & { n: number })[],
  get: (id: string) => db.prepare('SELECT * FROM groups WHERE id = ?').get(id) as Group | undefined,
  insert(id: string, name: string) {
    const max = (db.prepare('SELECT MAX(sort) m FROM groups WHERE deleted = 0').get() as { m: number | null }).m ?? 0;
    db.prepare('INSERT INTO groups (id, name, sort, created_at) VALUES (?, ?, ?, ?)').run(id, name, max + 1, Date.now());
  },
  update(id: string, patch: { name?: string; sort?: number; deleted?: number }) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    db.prepare(`UPDATE groups SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (patch as Record<string, string | number>)[k]), id);
  },
};

export const VOICE_GROUP = `Chatting with ${config.claudeName}`;
export const VOICE_GROUP_GEMINI = `Chatting with ${config.geminiName}`;
export const VOICE_GROUP_CODEX = `Chatting with ${config.codexName}`;
export type VoiceBoss = Boss;

/**
 * Where a boss's voice group is remembered, the name it is made with (config.ts claudeName, geminiName, codexName),
 * and where every group id ever bound to that boss is kept, so one deleted and brought back by undo is still its own.
 */
export const voiceSpec = (boss: VoiceBoss) => boss === 'gemini'
  ? { key: 'voiceGroupGemini', name: VOICE_GROUP_GEMINI, historyKey: 'voiceGroupGeminiHistory' }
  : boss === 'codex' ? { key: 'voiceGroupCodex', name: VOICE_GROUP_CODEX, historyKey: 'voiceGroupCodexHistory' }
  : { key: 'voiceGroup', name: VOICE_GROUP, historyKey: 'voiceGroupHistory' };
export const otherBosses = (b: VoiceBoss): VoiceBoss[] => BOSSES.filter((x) => x !== b);

const history = (boss: VoiceBoss): string[] => {
  try {
    const v = JSON.parse(meta.get(voiceSpec(boss).historyKey) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};

/**
 * Every group id a boss holds: its current binding and every one it held before. No two bosses share
 * one: an id more than one claims goes to the first of Claude, Gemini and Codex, and the others yield it.
 */
function claimedBy(boss: VoiceBoss): Set<string> {
  const raw = (b: VoiceBoss) => {
    const kept = meta.get(voiceSpec(b).key);
    return new Set([...(kept ? [kept] : []), ...history(b)]);
  };
  const own = raw(boss);
  for (const first of BOSSES.slice(0, BOSSES.indexOf(boss))) for (const id of raw(first)) own.delete(id);
  return own;
}
/** What the other bosses hold, together. */
const claimedByOthers = (boss: VoiceBoss) => new Set(otherBosses(boss).flatMap((b) => [...claimedBy(b)]));

/** A boss's live voice group: never one another boss holds, now or before. */
const findVoice = (boss: VoiceBoss) => {
  const { key, name } = voiceSpec(boss);
  const blocked = claimedByOthers(boss);
  const kept = meta.get(key);
  const all = groups.all();
  return (kept && !blocked.has(kept) ? all.find((g) => g.id === kept) : null) || all.find((g) => g.name === name && !blocked.has(g.id)) || null;
};

/** A boss's voice group id, if it exists; never makes it. */
export function voiceGroupId(boss: VoiceBoss = 'claude'): string | null {
  return findVoice(boss)?.id ?? null;
}

/**
 * Every live group that is a boss's chatting group: any it holds now or held before (one brought back by
 * undo, renamed or not), and any carrying its group's name that no other boss holds. The
 * bosses' sets never overlap.
 */
export function voiceGroupIdsFor(boss: VoiceBoss): Set<string> {
  const { name } = voiceSpec(boss);
  const own = claimedBy(boss);
  const theirs = claimedByOthers(boss);
  for (const b of otherBosses(boss)) { const id = findVoice(b)?.id; if (id) theirs.add(id); }
  return new Set(groups.all()
    .filter((g) => own.has(g.id) || (g.name === name && !theirs.has(g.id)))
    .map((g) => g.id));
}

/** The ids of every live chatting group, whoever's. */
export function voiceGroupIds(): Set<string> {
  return new Set(BOSSES.flatMap((b) => [...voiceGroupIdsFor(b)]));
}

/**
 * The group a boss's new voice chats are filed in. Remembered by id, so a rename keeps it; made again if gone.
 * The binding it replaces is kept in its history first, so a database from before the history still knows it.
 */
export function voiceGroup(boss: VoiceBoss = 'claude'): { id: string; made: boolean } {
  const { key, name, historyKey } = voiceSpec(boss);
  const prev = meta.get(key);
  const keep = prev && !claimedByOthers(boss).has(prev) ? [prev] : [];
  const found = findVoice(boss);
  const id = found ? found.id : crypto.randomBytes(6).toString('base64url');
  if (!found) groups.insert(id, name);
  const past = history(boss);
  const next = [...past, ...[...keep, id].filter((x, i, a) => !past.includes(x) && a.indexOf(x) === i)];
  if (next.length !== past.length) meta.set(historyKey, JSON.stringify(next));
  meta.set(key, id);
  return { id, made: !found };
}

export const files = {
  get: (p: string) => db.prepare('SELECT * FROM files WHERE path = ?').get(p) as
    { path: string; session_id: string; size: number; mtime: number; offset: number; meta: string } | undefined,
  put(p: string, sessionId: string, size: number, mtime: number, offset: number, meta: unknown) {
    db.prepare('INSERT OR REPLACE INTO files (path, session_id, size, mtime, offset, meta) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p, sessionId, size, mtime, offset, JSON.stringify(meta));
  },
  remove: (p: string) => db.prepare('DELETE FROM files WHERE path = ?').run(p),
  removeSession(sessionId: string) { db.prepare('DELETE FROM files WHERE session_id = ?').run(sessionId); },
};

export type OwnerRow = { session_id: string; state: string; detail: string | null; pid: number | null; at: number };
export const owners = {
  all: () => db.prepare('SELECT * FROM owners').all() as OwnerRow[],
  set(id: string, state: string, detail: string | null = null, pid: number | null = null) {
    db.prepare('INSERT OR REPLACE INTO owners (session_id, state, detail, pid, at) VALUES (?, ?, ?, ?, ?)').run(id, state, detail, pid, Date.now());
  },
  clear: (id: string) => db.prepare('DELETE FROM owners WHERE session_id = ?').run(id),
};

// Auto-compact bookkeeping, kept here so a daemon restart cannot make a session compact twice.
// armed: an ordinary turn has finished since the last automatic compaction.
// op: the message id of an automatic /compact that was sent and has not reported back yet.
export const compactState = {
  get: (id: string) => db.prepare('SELECT armed, op FROM autocompact WHERE session_id = ?').get(id) as { armed: number; op: string | null } | undefined,
  arm(id: string) { db.prepare('INSERT INTO autocompact (session_id, armed, at) VALUES (?, 1, ?) ON CONFLICT(session_id) DO UPDATE SET armed = 1, at = excluded.at').run(id, Date.now()); },
  begin(id: string, op: string) { db.prepare('INSERT INTO autocompact (session_id, armed, op, at) VALUES (?, 0, ?, ?) ON CONFLICT(session_id) DO UPDATE SET armed = 0, op = excluded.op, at = excluded.at').run(id, op, Date.now()); },
  end(id: string) { db.prepare('UPDATE autocompact SET op = NULL WHERE session_id = ?').run(id); },
  disarm(id: string) { db.prepare('UPDATE autocompact SET armed = 0 WHERE session_id = ?').run(id); },
};

// What a quiet chat's ending says about its work (progress.ts). Written by the judge, never by
// the owner, so it needs no undo: their Mark done lives in prefs.done_at.
export type ProgressRow = { session_id: string; judged_at: number; state: 'done' | 'waiting' | 'stalled' | 'failed'; line: string; at: number; fails: number; model: string | null };
const progressGet = db.prepare('SELECT * FROM progress WHERE session_id = ?');
const progressPut = db.prepare(`INSERT INTO progress (session_id, judged_at, state, line, at, fails, model) VALUES (@session_id, @judged_at, @state, @line, @at, @fails, @model)
  ON CONFLICT(session_id) DO UPDATE SET judged_at = excluded.judged_at, state = excluded.state, line = excluded.line, at = excluded.at, fails = excluded.fails, model = excluded.model`);
export const progressDb = {
  get: (id: string) => progressGet.get(id) as ProgressRow | undefined,
  put: (r: ProgressRow) => { progressPut.run(r); },
  remove: (id: string) => { db.prepare('DELETE FROM progress WHERE session_id = ?').run(id); },
};

// The filer's reading of each chat (filing.ts): what it decided and when. Its changes to a chat's
// group and name go through mutate; `undo` keeps that token (POST /api/undo puts it back). tries: readings in all.
export type FilingRow = { session_id: string; outcome: 'filed' | 'kept' | 'unclear' | 'failed'; at: number; tries: number; unclear: number; nprompts: number; undo: string | null; group_name: string | null; title: string | null; model: string | null };
const filingGet = db.prepare('SELECT * FROM filing WHERE session_id = ?');
const filingPut = db.prepare(`INSERT OR REPLACE INTO filing (session_id, outcome, at, tries, unclear, nprompts, group_name, title, model, undo)
  VALUES (@session_id, @outcome, @at, @tries, @unclear, @nprompts, @group_name, @title, @model, @undo)`);
export const filingDb = {
  get: (id: string) => filingGet.get(id) as FilingRow | undefined,
  put: (r: FilingRow) => { filingPut.run(r); },
};

// Messages Switchboard wrote into a chat (heartbeats, worker tasks and their finish notices), by message
// id. Written before the message is sent and never changed: this, not the message's words, says who wrote it.
// A branch carries its parent's entries under the same ids, so a lookup by id alone answers for both.
// Shims read the table too (provider-state.ts readOriginsFromDb).
export type OriginRow = { uuid: string; session_id: string; kind: OriginKind; source_session: string | null; task_id: string | null; at: number };
const originGet = db.prepare('SELECT * FROM msg_origins WHERE uuid = ?');
const originPut = db.prepare('INSERT INTO msg_origins (uuid, session_id, kind, source_session, task_id, at) VALUES (?, ?, ?, ?, ?, ?)');
export const origins = {
  row: (uuid: string) => originGet.get(uuid) as OriginRow | undefined,
  get(uuid: string): MessageOrigin | undefined {
    const r = origins.row(uuid);
    return r && { kind: r.kind, ...(r.source_session ? { sourceSession: r.source_session } : {}), ...(r.task_id ? { taskId: r.task_id } : {}) };
  },
  /** True when recorded now, false when the same record was already there. A different one under that id is refused. */
  put(row: { uuid: string; session_id: string; kind: OriginKind; source_session?: string | null; task_id?: string | null; at?: number }): boolean {
    if (!ORIGIN_KINDS.includes(row.kind)) throw new Error(`Unknown message origin: ${row.kind}`);
    const source = row.source_session ?? null, task = row.task_id ?? null;
    return tx(() => {
      const have = origins.row(row.uuid);
      if (!have) { originPut.run(row.uuid, row.session_id, row.kind, source, task, row.at ?? Date.now()); return true; }
      if (have.session_id === row.session_id && have.kind === row.kind && have.source_session === source && have.task_id === task) return false;
      throw new Error(`Message ${row.uuid} already has a recorded origin; it is never changed.`);
    });
  },
};

// What the hub still has to do outside its own database (effects.ts): written in the same transaction as the change
// that calls for it, gone once done. seq says which row this is, generation which version of its payload: an attempt
// settles only the exact row it read, so one that finishes late never touches what replaced it.
export type EffectRow = { kind: string; key: string; payload: string; seq: number; generation: number; attempts: number; error: string; due: number; since: number };
const THIS_EFFECT = 'WHERE kind = ? AND key = ? AND seq = ? AND generation = ?';
export const effectsDb = {
  maxSeq: () => (db.prepare('SELECT MAX(seq) m FROM effects').get() as { m: number | null }).m ?? 0,
  get: (kind: string, key: string) => db.prepare('SELECT * FROM effects WHERE kind = ? AND key = ?').get(kind, key) as EffectRow | undefined,
  list: (kind?: string) => (kind === undefined ? db.prepare('SELECT * FROM effects ORDER BY seq').all()
    : db.prepare('SELECT * FROM effects WHERE kind = ? ORDER BY seq').all(kind)) as EffectRow[],
  pending: (kind: string, key?: string): boolean => !!(key === undefined ? db.prepare('SELECT 1 FROM effects WHERE kind = ? LIMIT 1').get(kind)
    : db.prepare('SELECT 1 FROM effects WHERE kind = ? AND key = ?').get(kind, key)),
  /** A new payload for a row still waiting is its next generation, tried afresh; its place in line and its age stay. */
  upsert(kind: string, key: string, payload: string, seq: number, due: number, since: number) {
    db.prepare(`INSERT INTO effects (kind, key, payload, seq, due, since) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, key) DO UPDATE SET payload = excluded.payload, generation = generation + 1, attempts = 0, error = '', due = excluded.due`)
      .run(kind, key, payload, seq, due, since);
  },
  /** Rows due by `now`, in order. A negative limit means all of them. */
  ready: (kind: string, now: number, limit: number) => db.prepare('SELECT * FROM effects WHERE kind = ? AND due <= ? ORDER BY seq LIMIT ?').all(kind, now, limit) as EffectRow[],
  /** The earliest due time across these kinds, later than `after` when that is given. */
  nextDue: (kinds: string[], after = Number.MIN_SAFE_INTEGER): number | null => (kinds.length
    ? (db.prepare(`SELECT MIN(due) d FROM effects WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND due > ?`).get(...kinds, after) as { d: number | null }).d : null),
  complete: (kind: string, key: string, seq: number, generation: number): boolean =>
    db.prepare(`DELETE FROM effects ${THIS_EFFECT}`).run(kind, key, seq, generation).changes === 1,
  defer: (kind: string, key: string, seq: number, generation: number, due: number): boolean =>
    db.prepare(`UPDATE effects SET due = ? ${THIS_EFFECT}`).run(due, kind, key, seq, generation).changes === 1,
  fail: (kind: string, key: string, seq: number, generation: number, error: string, due: number): boolean =>
    db.prepare(`UPDATE effects SET attempts = attempts + 1, error = ?, due = ? ${THIS_EFFECT}`).run(error, due, kind, key, seq, generation).changes === 1,
  /** Due now, whatever wait its failures earned it; their count and last error stay. */
  retryNow: (kind: string, key: string, seq: number, generation: number, due: number): boolean =>
    db.prepare(`UPDATE effects SET due = ? ${THIS_EFFECT}`).run(due, kind, key, seq, generation).changes === 1,
  cancel: (kind: string, key: string): boolean => db.prepare('DELETE FROM effects WHERE kind = ? AND key = ?').run(kind, key).changes === 1,
  summary(kind: string): { waiting: number; since: number | null; maxAttempts: number; lastError: string } {
    const s = db.prepare('SELECT COUNT(*) waiting, MIN(since) since, COALESCE(MAX(attempts), 0) maxAttempts FROM effects WHERE kind = ?').get(kind) as { waiting: number; since: number | null; maxAttempts: number };
    const e = db.prepare("SELECT error FROM effects WHERE kind = ? AND error != '' ORDER BY attempts DESC, seq DESC LIMIT 1").get(kind) as { error: string } | undefined;
    return { waiting: s.waiting, since: s.since, maxAttempts: s.maxAttempts, lastError: e?.error ?? '' };
  },
};

export const meta = {
  get: (k: string) => (db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined)?.v,
  set: (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, v),
  remove: (k: string) => db.prepare('DELETE FROM meta WHERE k = ?').run(k),
};

// Sessions finished before the first run count as read; only later replies raise "unread".
if (!meta.get('baseline')) meta.set('baseline', String(Date.now()));
export const baseline = Number(meta.get('baseline'));

// Devices that asked for alerts with the app closed. auth_session_id: the sign-in a
// subscription was made under (null = made on the box itself); it gets nothing once that ends.
export type PushSub = { endpoint: string; p256dh: string; auth: string; auth_session_id: string | null };
export const pushDb = {
  all: () => db.prepare('SELECT endpoint, p256dh, auth, auth_session_id FROM push_subs').all() as PushSub[],
  put(endpoint: string, p256dh: string, auth: string, sessionId: string | null, ua: string) {
    db.prepare('INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, auth_session_id, ua, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(endpoint, p256dh, auth, sessionId, ua, Date.now());
  },
  remove: (endpoint: string) => db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint),
  removeForSession: (sessionId: string) => db.prepare('DELETE FROM push_subs WHERE auth_session_id = ?').run(sessionId),
};

// ---- passkeys and sign-in sessions (public hostname only) ----
export type CredRow = { id: string; public_key: Uint8Array; counter: number; transports: string | null; name: string | null; created_at: number; last_used_at: number | null; revoked_at: number | null };
type SessRow = { id: string; token_hash: string; credential_id: string; created_at: number; expires_at: number; last_seen_at: number | null; ip: string | null; ua: string | null; revoked_at: number | null; cred_revoked: number | null };
const seenAt = new Map<string, number>();
export const authDb = {
  credentials: () => db.prepare('SELECT * FROM credentials WHERE revoked_at IS NULL ORDER BY created_at').all() as CredRow[],
  credential: (id: string) => db.prepare('SELECT * FROM credentials WHERE id = ?').get(id) as CredRow | undefined,
  addCredential(id: string, publicKey: Buffer, counter: number, transports: string, name: string) {
    db.prepare('INSERT INTO credentials (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, publicKey, counter, transports, name, Date.now());
  },
  used: (id: string, counter: number) => db.prepare('UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?').run(counter, Date.now(), id),
  addSession(id: string, tokenHash: string, credentialId: string, expiresAt: number, ip: string, ua: string) {
    db.prepare('INSERT INTO auth_sessions (id, token_hash, credential_id, created_at, expires_at, last_seen_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, tokenHash, credentialId, Date.now(), expiresAt, Date.now(), ip, ua);
  },
  sessionByHash: (h: string) => db.prepare('SELECT s.*, c.revoked_at AS cred_revoked FROM auth_sessions s JOIN credentials c ON c.id = s.credential_id WHERE s.token_hash = ?').get(h) as SessRow | undefined,
  sessionById: (id: string) => db.prepare('SELECT s.*, c.revoked_at AS cred_revoked FROM auth_sessions s JOIN credentials c ON c.id = s.credential_id WHERE s.id = ?').get(id) as SessRow | undefined,
  seen(id: string) {
    const now = Date.now();
    if ((seenAt.get(id) ?? 0) > now - 60_000) return;
    seenAt.set(id, now);
    db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(now, id);
  },
  revokeSessionByHash: (h: string) => db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(Date.now(), h),
  addPairing: (hash: string, expiresAt: number) => db.prepare('INSERT INTO pairings (code_hash, expires_at) VALUES (?, ?)').run(hash, expiresAt),
  pairingUsable: (hash: string) => !!db.prepare('SELECT 1 FROM pairings WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').get(hash, Date.now()),
  /** Consume a pairing code: true only for the one caller that used it. */
  usePairing: (hash: string) => db.prepare('UPDATE pairings SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').run(Date.now(), hash, Date.now()).changes === 1,
  prunePairings: () => db.prepare('DELETE FROM pairings WHERE expires_at < ?').run(Date.now() - 86400_000),
  /** Removing a device ends every session it signed in. */
  revokeCredential(id: string) {
    db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL').run(Date.now(), id);
  },
  devices() {
    const now = Date.now();
    return authDb.credentials().map((c) => {
      const ss = db.prepare('SELECT last_seen_at, ip FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC').all(c.id, now) as { last_seen_at: number; ip: string }[];
      return { id: c.id, name: c.name, createdAt: c.created_at, lastUsedAt: c.last_used_at, activeSessions: ss.length, lastSeenAt: ss[0]?.last_seen_at ?? null };
    });
  },
};
