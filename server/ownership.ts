// Moving a session between a terminal and Switchboard. One transition per session at a
// time; every step is recorded so a daemon restart mid-way can be explained afterwards.
// The registry check is a check, not a lock: someone resuming the same session by hand
// at the same moment can still collide, and the list then shows two holders.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { config } from './config.ts';
import { owners } from './db.ts';
import { loginEnv } from './env.ts';
import { isAlive, type Registry } from './registry.ts';
import { UserError, ConfirmError, validId, noteArgs, type Engine, type Extra, type StartOpts } from './engine.ts';
import { LOCKED, assertWorkerLaunch, execFlags, type Launch } from './launch.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Ownership {
  private chains = new Map<string, Promise<unknown>>();
  private active = new Set<string>();
  private registry: Registry;
  private engine: Engine;

  constructor(registry: Registry, engine: Engine) {
    this.registry = registry;
    this.engine = engine;
  }

  busy(id: string) { return this.active.has(id); }

  /** The one per-session gate: sends, stops and moves all run through it, start to finish. */
  exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      this.active.add(id);
      try { return await fn(); } finally { this.active.delete(id); }
    });
    this.chains.set(id, next);
    next.finally(() => { if (this.chains.get(id) === next) this.chains.delete(id); }).catch(() => {});
    return next;
  }

  /**
   * Close the terminal copy (only when idle), then resume the session here. Background tasks
   * belong to the process, so stopping it ends them: that needs an explicit `force`.
   */
  takeover(id: string, opts: () => StartOpts, bgTasks = 0, force = false, check: () => void = () => {}) {
    if (!validId(id)) throw new UserError('Bad session id');
    if (config.takeoverScope && !opts().cwd.startsWith(config.takeoverScope)) throw new UserError('Outside this instance\'s take-over scope.');
    return this.exclusive(id, async () => {
      check(); // the caller may have been signed out while this waited its turn
      if (this.engine.runtimes.has(id)) return;
      this.registry.scan(); // fresh status, not the last poll
      const holders = this.registry.holders(id, this.engine.ourPids());
      if (holders.length > 1) throw new UserError('Open in more than one place. Close the extra copies first.');
      const h = holders[0];
      if (h) {
        if (h.status === 'busy') throw new UserError('Busy in the terminal. Take over once it finishes.');
        if (h.status === 'waiting') throw new UserError('Waiting for an answer in the terminal. Answer it there, then take over.');
        if (bgTasks > 0 && !force) {
          throw new ConfirmError(`It has ${bgTasks} background task${bgTasks > 1 ? 's' : ''} still running in the terminal. Taking over stops ${bgTasks > 1 ? 'them' : 'it'}. Take over anyway?`);
        }
        const pid = h.pid!;
        if (!isAlive(pid, h.procStart)) throw new UserError('That terminal process just changed. Try again.');
        if (!isOurClaude(pid)) throw new UserError(`Process ${pid} does not look like your claude. Nothing was stopped.`);
        owners.set(id, 'takeover', `stopping terminal pid ${pid}`, pid);
        try {
          process.kill(pid, 'SIGTERM');
        } catch (e: any) {
          owners.clear(id);
          throw new UserError(`Could not stop pid ${pid}: ${e.message}`);
        }
        const until = Date.now() + 10_000;
        while (isAlive(pid, h.procStart) && Date.now() < until) await sleep(100);
        if (isAlive(pid, h.procStart)) {
          owners.clear(id);
          throw new UserError('The terminal session did not exit. Nothing else was changed; close it there with /exit.');
        }
      }
      try {
        owners.set(id, 'takeover', 'starting here');
        // Settings are read here, inside the gate, so a change queued just before is honored.
        await this.engine.start(id, { ...opts(), resume: true });
      } catch (e: any) {
        owners.set(id, 'error', `Closed in the terminal but could not start here: ${e.message}. Open it in a terminal or try again.`);
        throw e;
      }
    });
  }

  /** Stop the copy here, then open the session in a new Konsole tab. */
  openInTerminal(id: string, cwd: string, launch: () => Launch, more: () => Promise<Extra>, check: () => void = () => {}) {
    if (!validId(id)) throw new UserError('Bad session id');
    return this.exclusive(id, async () => {
      check();
      const rt = this.engine.runtimes.get(id);
      if (rt && (rt.inFlight > 0 || rt.turn)) throw new UserError('Still replying. Stop it first, then open in a terminal.');
      if (rt && rt.bgTasks.length) throw new UserError(`${rt.bgTasks.length} background task${rt.bgTasks.length > 1 ? 's are' : ' is'} still running here; moving it would stop ${rt.bgTasks.length > 1 ? 'them' : 'it'}. Wait, or stop ${rt.bgTasks.length > 1 ? 'them' : 'it'} from the header.`);
      if (this.registry.holders(id, this.engine.ourPids()).length) throw new UserError('Already open in a terminal.');
      const extra = noteArgs(await more(), `${config.runDir}/${id}.t${Date.now().toString(36)}.note`); // before anything stops: if this cannot be had, the copy here keeps running
      fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 }); // the hook's marker lives there
      check();
      const command = terminalCommand(id, launch(), extra); // read inside the gate, and also before anything stops: it throws for a worker that would start too wide
      owners.set(id, 'handoff', 'stopping here');
      try {
        if (rt) await this.engine.stop(id);
        const dir = fs.existsSync(cwd) ? cwd : config.home;
        let failed = '';
        const child = spawn(config.terminal, ['--new-tab', '--workdir', dir, '-e', 'bash', '-ic', command], {
          detached: true, stdio: 'ignore', env: await loginEnv(),
        });
        child.on('error', (e) => { failed = e.message; });
        child.unref();
        // Hold the session until the terminal copy shows up, so a message sent meanwhile
        // cannot start a second copy here.
        const until = Date.now() + 20_000;
        while (!failed && Date.now() < until) {
          this.registry.scan();
          if (this.registry.holders(id, this.engine.ourPids()).length) break;
          await sleep(250);
        }
        if (failed) throw new UserError(`Could not start ${config.terminal}: ${failed}`);
        if (!this.registry.holders(id, this.engine.ourPids()).length) {
          owners.set(id, 'error', 'Asked Konsole for a new tab, but the session has not shown up there. Check Konsole, or send a message to continue here.');
          return;
        }
        owners.clear(id);
      } catch (e: any) {
        owners.set(id, 'error', `Open in terminal failed: ${e.message}`);
        throw e;
      }
    });
  }
}

/** What the new tab's shell runs. Throws when a worker would start with more than it may have. */
export function terminalCommand(id: string, l: Launch, extra: { args: string[]; env: Record<string, string> }): string {
  // No page tool for a worker or a locked chat (engine.ts buildClaudeLaunch), not even one ~/.bashrc or the terminal itself turned on.
  const noPages = !!l.worker || l.mode === LOCKED;
  const env = noPages ? Object.fromEntries(Object.entries(extra.env).filter(([k]) => k !== 'CLAUDE_CODE_ARTIFACT')) : extra.env;
  const flagsArr = [...execFlags(l), ...extra.args];
  if (l.worker && l.mode !== LOCKED) assertWorkerLaunch(flagsArr, env);
  // `command claude`: the shell alias must not add its own skip-permissions flag to a
  // session that is meant to ask. Quoted for the shell: the [1m] aliases, and free text in the extras.
  const flags = flagsArr.map(shq).join(' ');
  // Set on the command itself: a tab of an already running terminal does not inherit our environment.
  const vars = Object.entries(env).map(([k, v]) => `${k}=${shq(v)} `).join('');
  return `${noPages ? 'unset CLAUDE_CODE_ARTIFACT; ' : ''}${vars}command claude --resume ${id} ${flags}; exec bash`;
}

/** One argument as a single-quoted shell word. */
export const shq = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;

function isOurClaude(pid: number) {
  try {
    const uid = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s+(\d+)/m)?.[1];
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return Number(uid) === config.uid && cmd.some((a) => /(^|\/)claude$/.test(a) || a.includes('/claude/versions/'));
  } catch {
    return false;
  }
}
