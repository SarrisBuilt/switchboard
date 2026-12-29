// One holder at a time across processes, with no program to run. The lock is a file that names its holder. It appears
// whole or not at all (a finished file is linked into place), and is taken from a holder only when that process is
// known to be gone, never because it is old.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { findOnPath, isAlive, procStart } from './platform.ts';

type Who = { pid: number; start: string | null };
/** child: a process the holder started that needs the lock as long as it runs, also when the holder itself is gone. */
type Lock = Who & { token: string; at: number; child?: Who };

export class LockBusy extends Error {}

const isWho = (w: any): boolean => Number.isInteger(w?.pid) && w.pid > 0;
/** The lock on record; null when there is none; 'unreadable' for a file that is no lock of ours. */
function read(lockPath: string): Lock | null | 'unreadable' {
  let text: string;
  try { text = fs.readFileSync(lockPath, 'utf8'); } catch (e: any) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const l = JSON.parse(text);
    return typeof l?.token === 'string' && isWho(l) && (l.child === undefined || isWho(l.child)) ? l : 'unreadable';
  } catch { return 'unreadable'; }
}
const dead = (l: Lock) => ![l, ...(l.child ? [l.child] : [])].some((w) => isAlive(w.pid, w.start));

/**
 * Removes a dead holder's lock. Looking and removing must be one step: a waiter that looked a moment ago could otherwise
 * remove the lock of whoever took it since. So only one process at a time gets here, held by a SQLite lock, which the
 * system lets go of by itself when a process dies. True when it was removed.
 */
function reclaim(lockPath: string, token: string): boolean {
  const guard = new DatabaseSync(`${lockPath}.guard`);
  try {
    try { guard.exec('BEGIN EXCLUSIVE'); } catch { return false; } // another waiter is at it
    const l = read(lockPath);
    if (!l || l === 'unreadable' || l.token !== token || !dead(l)) return false;
    const stale = `${lockPath}.stale.${randomUUID()}`;
    fs.renameSync(lockPath, stale);
    fs.unlinkSync(stale);
    return true;
  } finally { guard.close(); }
}

/**
 * Runs `fn` while holding the lock; LockBusy when it is not had within waitMs. `alsoFor(pid)` names a child process the
 * lock is for as well: should this process die, the lock stands until that child has ended too.
 */
export async function withFileLock<T>(lockPath: string, waitMs: number, fn: (alsoFor: (pid: number) => void) => Promise<T>): Promise<T> {
  const mine: Lock = { token: randomUUID(), pid: process.pid, start: procStart(process.pid), at: Date.now() };
  const tmp = `${lockPath}.${mine.token}.tmp`;
  const write = () => fs.writeFileSync(tmp, JSON.stringify(mine), { mode: 0o600, flag: 'wx' });
  const until = Date.now() + waitMs;
  try {
    write();
    for (;;) {
      try { fs.linkSync(tmp, lockPath); break; } catch (e: any) { if (e.code !== 'EEXIST') throw e; }
      const l = read(lockPath);
      if (l && l !== 'unreadable' && dead(l) && reclaim(lockPath, l.token)) continue;
      if (Date.now() >= until) {
        throw new LockBusy(l === 'unreadable' ? `${lockPath} is not a lock file of Switchboard's. If nothing uses it, delete it.` : `${lockPath} is held by process ${l ? l.pid : 'unknown'}.`);
      }
      if (l) await new Promise((r) => setTimeout(r, 50 + Math.random() * 50));
    }
  } finally { fs.rmSync(tmp, { force: true }); }
  try {
    return await fn((pid) => {
      mine.child = { pid, start: procStart(pid) };
      try { write(); fs.renameSync(tmp, lockPath); } finally { fs.rmSync(tmp, { force: true }); } // ours, and we are alive: nobody else touches it
    });
  } finally {
    // Only our own. While this process lives nobody takes it from us, so what is read here is what is removed.
    const l = read(lockPath);
    if (l && l !== 'unreadable' && l.token === mine.token) fs.rmSync(lockPath, { force: true });
  }
}

/** One try at an flock(2) lock on fd. The lock belongs to the open file, so it stays ours when the program that took it has ended. */
const tryFlock = (flock: string, fd: number) => new Promise<boolean>((resolve, reject) => {
  const child = spawn(flock, ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  let said = '';
  child.stderr!.on('data', (d) => { said += d; });
  child.once('error', reject);
  child.once('close', (code) => (code === 0 ? resolve(true) : code === 1 && !said ? resolve(false) : reject(new Error(`flock: ${said.trim() || `ended with ${code}`}`))));
});
/**
 * Runs `fn` while also holding `file` the way the `flock` program does, for other programs that lock it like that. `fn` gets
 * the open file: a child that is given it keeps the lock as long as it runs. Without the program (macOS, a small
 * container) nobody else can be using it either: `fn` gets null.
 */
export async function withFlock<T>(file: string, waitMs: number, fn: (fd: number | null) => Promise<T>, flock = process.platform === 'linux' ? findOnPath('flock') : null): Promise<T> {
  if (!flock) return fn(null);
  const until = Date.now() + waitMs;
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    while (!(await tryFlock(flock, fd))) {
      if (Date.now() >= until) throw new LockBusy(`${file} is locked by another program.`);
      await new Promise((r) => setTimeout(r, 200));
    }
    return await fn(fd);
  } finally { fs.closeSync(fd); }
}

/** given: the input was handed over, so the program may have acted on it. why: what kept it from that. */
export type Ran = { given: boolean; why?: string; timedOut: boolean; stdout: string; stderr: string };
/**
 * Runs a program the lock is for, and settles only when it has ended. It gets its input only once the lock names it: if
 * that fails it is stopped with nothing handed over, since the lock would not outlive us for it.
 */
export function runForLock(alsoFor: (pid: number) => void, cmd: string, args: string[],
  o: { cwd: string; env: Record<string, string>; input: string; timeoutMs: number; fd?: number | null; killMs?: number }): Promise<Ran> {
  return new Promise((resolve) => {
    const r: Ran = { given: false, timedOut: false, stdout: '', stderr: '' };
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe', ...(o.fd == null ? [] : [o.fd])] });
    const [stdin, stdout, stderr] = [child.stdin!, child.stdout!, child.stderr!];
    const timers: NodeJS.Timeout[] = [];
    const stop = () => { child.kill('SIGTERM'); timers.push(setTimeout(() => child.kill('SIGKILL'), o.killMs ?? 3000)); };
    for (const [s, k] of [[stdout, 'stdout'], [stderr, 'stderr']] as const) { s.setEncoding('utf8'); s.on('data', (d) => { if (r[k].length < 1e6) r[k] += d; }); }
    stdin.on('error', () => {});
    child.once('error', (e) => { if (child.pid === undefined) resolve({ ...r, why: e.message }); }); // never started
    child.once('exit', () => timers.push(setTimeout(() => { stdout.destroy(); stderr.destroy(); }, 1000))); // something it left behind may hold these open
    child.once('close', () => { for (const t of timers) clearTimeout(t); resolve(r); });
    if (child.pid === undefined) return;
    try { alsoFor(child.pid); } catch (e: any) { r.why = `the lock could not be put in its name: ${e.message}`; stop(); return; }
    timers.push(setTimeout(() => { r.timedOut = true; stop(); }, o.timeoutMs));
    r.given = true;
    stdin.end(o.input);
  });
}
