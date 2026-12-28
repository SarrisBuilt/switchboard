// What the usage panel shows beyond the plan limits Claude reports: how the week's Claude work
// splits by model, counted from the transcripts on this computer, and what the owner's other
// tools report through a command of their own (SB_USAGE_CMD, see README).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.ts';
import { readLines, parse } from './jsonl.ts';
import { oneLine } from './context.ts';

const WEEK = 7 * 86400_000;
const KEEP = WEEK + 86400_000; // what a rolling week can ask for, with a margin

// ---- Claude, by model ----
export type Reply = { model: string; at: number; tokens: number; out: number };
export type ModelUse = { model: string; replies: number; tokens: number; out: number };
export type ByModel = { since: number; rolling: boolean; at: number; models: ModelUse[] };

/**
 * The reply one transcript line records, under the id that makes it countable once. Claude
 * writes a reply as several lines (one per block), each with the tokens so far.
 */
export function replyOf(line: string): [string, Reply] | null {
  if (!line.includes('"usage"')) return null; // most lines: skipped without parsing them
  const e = parse(line);
  const m = e?.message;
  const u = m?.usage;
  if (e?.type !== 'assistant' || !u || typeof u !== 'object' || typeof m.model !== 'string' || m.model.startsWith('<')) return null;
  // Every field is taken only as the type it should be: a transcript is a file anyone can have written to.
  const key = typeof m.id === 'string' && m.id ? `${m.id}:${typeof e.requestId === 'string' ? e.requestId : ''}` : typeof e.uuid === 'string' ? e.uuid : '';
  if (!key) return null;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  const out = n(u.output_tokens);
  const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) || 0 : 0;
  return [key, { model: m.model, at, tokens: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + out, out }];
}

/** Of the lines that record one reply, the one with the most tokens is the finished one. */
export function keep(replies: Map<string, Reply>, key: string, r: Reply) {
  const had = replies.get(key);
  if (!had || r.tokens > had.tokens) replies.set(key, r);
}

/** Replies since `since`, each counted once (a fork copies history into a new file), summed per model, the most used first. */
export function perModel(all: Iterable<Map<string, Reply>>, since: number): ModelUse[] {
  const once = new Map<string, Reply>();
  for (const replies of all) for (const [key, r] of replies) keep(once, key, r);
  const by = new Map<string, ModelUse>();
  for (const r of once.values()) {
    if (r.at < since) continue;
    const m = by.get(r.model) ?? { model: r.model, replies: 0, tokens: 0, out: 0 };
    m.replies += 1; m.tokens += r.tokens; m.out += r.out;
    by.set(r.model, m);
  }
  return [...by.values()].sort((a, b) => b.tokens - a.tokens);
}

type Seen = { ino: number; offset: number; replies: Map<string, Reply> };
const files = new Map<string, Seen>();

/** Transcripts changed since `cut`: every session, and the subagents each one started. */
function changedSince(dir: string, cut: number, depth = 0, out = new Map<string, fs.Stats>()) {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 3) changedSince(p, cut, depth + 1, out); continue; }
    if (!e.name.endsWith('.jsonl')) continue;
    try { const st = fs.statSync(p); if (st.mtimeMs >= cut) out.set(p, st); } catch { /* gone again */ }
  }
  return out;
}

/** Read what was appended since the last time. The first reading takes about 3 s (800 MB of transcripts). */
export async function readNew(root = path.join(config.claudeDir, 'projects')) {
  const cut = Date.now() - KEEP;
  const changed = changedSince(root, cut);
  for (const p of files.keys()) if (!changed.has(p)) files.delete(p);
  for (const [p, st] of changed) {
    let f = files.get(p);
    // Another file under this name, or a shorter one: read it from the start.
    if (!f || f.ino !== st.ino || st.size < f.offset) files.set(p, f = { ino: st.ino, offset: 0, replies: new Map() });
    if (st.size === f.offset) continue;
    const { replies } = f;
    try {
      // Only whole lines count: one Claude is still writing stays unread until it is finished.
      f.offset = await readLines(p, f.offset, (line) => {
        try { const r = replyOf(line); if (r) keep(replies, r[0], r[1]); } catch { /* one odd line never costs the file its other replies */ }
      }, st.size);
    } catch { files.delete(p); continue; } // gone mid-read: from the start if it comes back
    for (const [key, r] of replies) if (r.at < cut) replies.delete(key);
  }
}

let reading: Promise<void> | null = null;
let readAt = 0;
/** The transcripts read: at most every 30 s, and callers that arrive together share one reading. */
async function upToDate() {
  if (!reading && Date.now() - readAt > 30_000) reading = readNew().then(() => { readAt = Date.now(); }).finally(() => { reading = null; });
  await reading?.catch((e) => console.error(`usage by model: ${e.message}`));
}

/** When each session wrote a reply in the last week, its subagents' replies counted as its own. */
export async function replyTimes(): Promise<[session: string, at: number][]> {
  await upToDate();
  const root = path.join(config.claudeDir, 'projects');
  const out: [string, number][] = [];
  for (const [p, f] of files) {
    // <project>/<session>.jsonl, or anything under <project>/<session>/
    const session = path.relative(root, p).split(path.sep)[1]?.replace(/\.jsonl$/, '');
    if (session) for (const r of f.replies.values()) out.push([session, r.at]);
  }
  return out;
}

/**
 * The week's Claude work per model. The week is the plan's own (it ends when the weekly limit
 * resets) while Claude's last report of it is still current; otherwise the last seven days.
 */
export async function byModel(rate: any): Promise<ByModel> {
  await upToDate();
  const resets = Number(rate?.unifiedWindows?.seven_day?.resetsAt) * 1000;
  const rolling = !(resets > Date.now());
  const since = rolling ? Date.now() - WEEK : resets - WEEK;
  return { since, rolling, at: readAt, models: perModel([...files.values()].map((f) => f.replies), since) };
}

// ---- the owner's other tools ----
export type ToolUse = { name: string; note: string; used: number | null; limit: number | null; unit: string; resets: number | null; error: string };
export type Others = { items: ToolUse[]; at: number; failed: boolean };

/** What the command printed, checked field by field. Throws when it is not JSON. */
export function parseUsage(out: string): ToolUse[] {
  const j = JSON.parse(out);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  // Seconds or milliseconds since 1970, or a date as text.
  const when = (v: unknown) => {
    const ms = typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  };
  return (Array.isArray(j?.items) ? j.items : []).slice(0, 20)
    .map((it: any): ToolUse => ({
      name: oneLine(it?.name, 40), note: oneLine(it?.note, 120), used: num(it?.used), limit: num(it?.limit) || null,
      unit: oneLine(it?.unit, 16), resets: when(it?.resets), error: oneLine(it?.error, 120),
    }))
    .filter((it: ToolUse) => it.name);
}

/**
 * Run the command and give what it printed. It always ends within `ms` plus a moment: the kill
 * cannot be ignored, and output that something it started keeps open is not waited for.
 */
export const runTool = (cmd: string[], ms = 30_000, maxBuffer = 64 << 10) => new Promise<string>((resolve, reject) => {
  const child = execFile(cmd[0], cmd.slice(1), { timeout: ms, killSignal: 'SIGKILL', maxBuffer, encoding: 'utf8' }, (err, stdout) => {
    clearTimeout(late);
    // The reason only, never what the command printed: it reads the owner's accounts.
    if (err) reject(new Error(err.killed ? 'timed out' : `failed: ${err.code ?? 'error'}`)); else resolve(stdout);
  });
  const late = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); reject(new Error('timed out')); }, ms + 2000);
});
const ask = async () => {
  const out = await runTool(config.usageCmd);
  try { return parseUsage(out); } catch { throw new Error('did not print the expected JSON'); }
};

/**
 * A reading that costs something to take (it runs a command of the owner's): taken at most
 * every `every` ms, or `everyFresh` when the owner asks for a fresh one, counted from when an
 * attempt starts, a failed one too, and once for everyone waiting. When an attempt fails the
 * last good reading stays, with its own time, marked as failed. `v` is null until one has worked.
 */
export function spaced<T>(what: string, take: () => Promise<T>, every: number, everyFresh: number) {
  let last: { v: T; at: number } | null = null;
  let failed = false;
  let taking: Promise<void> | null = null;
  let tried = -Infinity;
  return async (fresh = false): Promise<{ v: T | null; at: number; failed: boolean }> => {
    if (!taking && Date.now() - tried > (fresh ? everyFresh : every)) {
      tried = Date.now();
      taking = take()
        .then((v) => { last = { v, at: Date.now() }; failed = false; }, (e) => { console.error(`${what}: ${e.message}`); failed = true; })
        .finally(() => { taking = null; });
    }
    await taking;
    return { v: last?.v ?? null, at: last?.at ?? 0, failed };
  };
}

const readOthers = spaced('usage command', ask, 5 * 60_000, 30_000);

/**
 * What the owner's other tools report. Null = no command is set. The command is run at most
 * every 5 minutes (every 30 s when the owner asks for a fresh reading).
 */
export async function others(fresh = false): Promise<Others | null> {
  if (!config.usageCmd.length) return null;
  const r = await readOthers(fresh);
  return { items: r.v ?? [], at: r.at, failed: r.failed };
}
