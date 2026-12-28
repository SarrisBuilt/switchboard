// Claude's live-session registry: ~/.claude/sessions/<pid>.json, one row per running claude
// process (terminal, background or headless). Read-only. The <pid>.<hash>.key files next to
// the rows hold peer tokens and are never opened.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config } from './config.ts';

export type LiveRow = {
  pid: number | null;
  sessionId: string;
  cwd: string;
  kind: string;            // interactive | background | ...
  entrypoint: string;      // cli (terminal) | sdk-cli (headless)
  status: string | null;   // idle | busy | waiting | shell
  name: string;
  nameSource: string;
  procStart: string | null;
  startedAt: number;
  alive: boolean;
};

const DIR = path.join(config.claudeDir, 'sessions');

/** /proc/<pid>/stat field 22 (start time in clock ticks); guards against pid reuse. */
export function procStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

export function isAlive(pid: number, start?: string | null): boolean {
  try { process.kill(pid, 0); } catch (e: any) { if (e.code !== 'EPERM') return false; }
  return !start || procStart(pid) === start;
}

export class Registry extends EventEmitter {
  rows: LiveRow[] = [];
  private sig = '';
  private timer: NodeJS.Timeout | null = null;

  start() {
    fs.mkdirSync(DIR, { recursive: true });
    try {
      fs.watch(DIR, () => this.schedule());
    } catch { /* falls back to polling below */ }
    // Polling also catches processes that die without removing their row.
    setInterval(() => this.scan(), 3000).unref();
    this.scan();
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.scan(); }, 120);
  }

  scan() {
    const rows: LiveRow[] = [];
    let names: string[] = [];
    try { names = fs.readdirSync(DIR).filter((f) => /^\d+\.json$/.test(f)); } catch { /* none */ }
    for (const f of names) {
      let r: any;
      try { r = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { continue; }
      if (!r?.sessionId) continue;
      const pid = typeof r.pid === 'number' ? r.pid : null;
      rows.push({
        pid, sessionId: r.sessionId, cwd: r.cwd ?? '', kind: r.kind ?? '', entrypoint: r.entrypoint ?? '',
        status: r.status ?? null, name: r.name ?? '', nameSource: r.nameSource ?? '',
        procStart: r.procStart ?? null, startedAt: r.startedAt ?? 0,
        alive: pid !== null && isAlive(pid, r.procStart),
      });
    }
    const sig = JSON.stringify(rows.map((r) => [r.pid, r.sessionId, r.status, r.name, r.alive]).sort());
    if (sig === this.sig) return;
    const before = new Set(this.rows.map((r) => r.sessionId));
    this.rows = rows;
    this.sig = sig;
    const touched = new Set([...before, ...rows.map((r) => r.sessionId)]);
    this.emit('change', touched);
  }

  /** Live claude processes holding this session, excluding the given pids (ours). */
  holders(sessionId: string, exclude: Set<number> = new Set()) {
    return this.rows.filter((r) => r.sessionId === sessionId && r.alive && r.pid !== null && !exclude.has(r.pid));
  }

  forSession(sessionId: string) {
    return this.rows.filter((r) => r.sessionId === sessionId);
  }
}
