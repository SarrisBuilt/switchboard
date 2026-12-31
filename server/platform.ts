// What differs between Linux (with or without systemd), macOS and WSL2: where the sockets live, how a session's shim is
// started, how a process is recognised, and how a terminal is opened. No import of config.ts: config.ts uses this.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { UserError } from './errors.ts';

/** One argument as a single-quoted shell word. */
export const shq = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;

/** The first executable file of that name on a PATH, or null. */
export function findOnPath(name: string, dirs = (process.env.PATH ?? '').split(path.delimiter)): string | null {
  for (const d of dirs) {
    if (!path.isAbsolute(d)) continue;
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

/**
 * Where one of the AI tools is when no setting says so: on the PATH, else where the installers put things, which a service
 * manager's short PATH leaves out. Found nowhere, it is the place Claude's own installer uses, so a message can name one.
 */
export function defaultBin(name: string, home = os.homedir(), dirs = (process.env.PATH ?? '').split(path.delimiter)): string {
  const own = path.join(home, '.local/bin');
  return findOnPath(name, [...dirs, own, path.join(home, '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin']) ?? path.join(own, name);
}

/** Can this command be started: a path to an executable file, or a bare name on the PATH? */
export function isRunnable(bin: string): boolean {
  if (!bin) return false;
  if (!bin.includes('/')) return findOnPath(bin) !== null;
  try { fs.accessSync(bin, fs.constants.X_OK); return fs.statSync(bin).isFile(); } catch { return false; }
}

// ---- The run dir: sockets, exit records, launch configs ----

/** A unix socket's path has 104 bytes on macOS and 108 on Linux, its closing zero included. */
export const SOCKET_PATH_MAX = 100;
const SOCKET_NAME_BYTES = '/'.length + 36 + '.'.length + 12 + '.sock'.length; // engine.ts: <session id>.<launch>.sock

/**
 * Where the sockets go when SB_RUN does not say: the user's own runtime folder on Linux, else a private folder under the
 * temporary one. macOS's own temporary folder is so long that no socket would fit under it: then it is /tmp, which is safe
 * because ensureSafeRunDir takes only a folder that is ours alone.
 */
export function defaultRunDir(uid: number, o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; tmp?: string } = {}): string {
  if ((o.platform ?? process.platform) === 'linux') {
    const parent = (o.env ?? process.env).XDG_RUNTIME_DIR || `/run/user/${uid}`;
    try { fs.accessSync(parent, fs.constants.W_OK); if (fs.statSync(parent).isDirectory()) return path.join(parent, 'switchboard'); } catch { /* none: no login session */ }
  }
  const dir = path.join(o.tmp ?? os.tmpdir(), `sb-${uid}`);
  return Buffer.byteLength(dir) + SOCKET_NAME_BYTES <= SOCKET_PATH_MAX ? dir : `/tmp/sb-${uid}`;
}

/**
 * The run dir, made if missing, as its real path: use what this returns. Refused: a link, someone else's folder, one open
 * to others, or one below a folder where another user could swap it for theirs. Whoever can write there can pose as a session.
 */
export function ensureSafeRunDir(dir: string, uid: number | undefined = process.getuid?.()): string {
  const refuse = (why: string): never => { throw new UserError(`The run folder ${dir} is not safe to use: ${why}. Fix it, or set SB_RUN to a private folder.`); };
  /** `top` and every folder above it: root's or ours, and written to by others only when sticky, as /tmp is (there nobody moves what is not theirs). */
  const above = (top: string) => {
    for (let d = top; ; d = path.dirname(d)) {
      const st = fs.lstatSync(d);
      if (!st.isDirectory()) refuse(`${d} is not a folder`);
      if (process.getuid && st.uid !== 0 && st.uid !== uid) refuse(`${d}, above it, belongs to another user (uid ${st.uid})`);
      if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) refuse(`other users can write to ${d}, above it (mode ${(st.mode & 0o7777).toString(8)})`);
      if (d === path.dirname(d)) return;
    }
  };
  const full = path.resolve(dir), parent = path.dirname(full);
  if (full === parent) refuse('it is the root folder');
  let real: string;
  try {
    let have = parent; // the part that exists already, checked before anything is made in it
    while (!fs.existsSync(have)) have = path.dirname(have);
    above(fs.realpathSync(have)); // links followed (macOS: /tmp is /private/tmp), so what is checked is what is used
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const top = fs.realpathSync(parent);
    above(top); // again, whole: in a shared folder someone may have made a part of it first
    real = path.join(top, path.basename(full));
    try { fs.mkdirSync(real, { mode: 0o700 }); } catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  } catch (e: any) {
    if (e instanceof UserError) throw e;
    throw new UserError(`The run folder ${dir} could not be made: ${e.message}`);
  }
  const st = fs.lstatSync(real);
  if (st.isSymbolicLink()) refuse('it is a symbolic link');
  if (!st.isDirectory()) refuse('it is not a folder');
  if (process.getuid && st.uid !== uid) refuse(`it belongs to another user (uid ${st.uid})`);
  if ((st.mode & 0o077) !== 0) refuse(`other users can get in (mode ${(st.mode & 0o777).toString(8)}; run: chmod 700 ${shq(real)})`);
  return real;
}

export function assertSocketPathFits(sock: string): void {
  const n = Buffer.byteLength(sock);
  if (n > SOCKET_PATH_MAX) throw new UserError(`The session's socket path is too long (${n} bytes, ${SOCKET_PATH_MAX} at most): ${sock}. Set SB_RUN to a shorter folder, such as /tmp/sb-run.`);
}

// ---- The launcher: what a session's shim is started with ----

export type Launcher = 'systemd' | 'detached';
let probed: boolean | null = null;
/** Is there a systemd user manager to start a unit with? Asked once; `systemd-run --version` alone does not reach it. */
function userManager(): boolean {
  if (probed !== null) return probed;
  try {
    const o = { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'], encoding: 'utf8' as const };
    execFileSync('systemd-run', ['--user', '--version'], o);
    probed = /\d/.test(execFileSync('systemctl', ['--user', 'show', '--property=Version', '--value'], o));
  } catch { probed = false; }
  return probed;
}
/** systemd: a transient unit per session. detached: a process in a session of its own. Either outlives the daemon. SB_LAUNCHER picks one. */
export function resolveLauncher(o: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; probe?: () => boolean } = {}): Launcher {
  const want = (o.env ?? process.env).SB_LAUNCHER;
  if (want === 'systemd' || want === 'detached') return want;
  if (want) throw new UserError(`SB_LAUNCHER is "${want.slice(0, 40)}". It can be systemd or detached.`);
  return (o.platform ?? process.platform) === 'linux' && (o.probe ?? userManager)() ? 'systemd' : 'detached';
}

/** Starts a process that outlives this one: a session (setsid) of its own, holding none of our files. Settles once it runs or could not start. */
export function spawnDetached(cmd: string, args: string[], o: { cwd: string; env: Record<string, string> }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// ---- Processes ----

/** /proc answers here. Where it does not (macOS, a container without it), `ps` is asked. */
const hasProc = () => process.platform === 'linux' && fs.existsSync('/proc/self/stat');
// LC_ALL and TZ as Claude Code sets them when it writes a start time into its registry, so the two can be compared.
const ps = (args: string[]) => {
  try { return execFileSync('ps', args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }); } catch { return ''; }
};

/** `ps -o lstart=`: "Mon Dec 28 15:16:01 2026". Null when it says nothing of the kind. */
export function parsePsStart(out: string): string | null {
  const s = out.trim().replace(/\s+/g, ' ');
  return /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(s) ? s : null;
}
/** `ps -o uid= -o command=`: "  501 /path/to/claude --resume". */
export function parsePsUidCommand(out: string): { uid: number; command: string } | null {
  const m = out.match(/^\s*(\d+)\s+(\S.*?)\s*$/m);
  return m ? { uid: Number(m[1]), command: m[2] } : null;
}

/** When a process started; guards against pid reuse. On Linux /proc/<pid>/stat field 22 (clock ticks), else ps's date. */
export function procStart(pid: number): string | null {
  // SHORTCUT: without /proc this runs `ps` once per live session at every registry scan (3 s); one call for all pids if that is ever felt.
  if (!hasProc()) return parsePsStart(ps(['-o', 'lstart=', '-p', String(pid)]));
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

/** Two start times on record. Of different kinds (ticks and a date) they cannot be told apart, which counts as the same: no proof of another process. */
export function sameStart(a: string, b: string): boolean {
  const [x, y] = [a, b].map((s) => s.trim().replace(/\s+/g, ' '));
  return x === y || /^\d+$/.test(x) !== /^\d+$/.test(y);
}

const exists = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === 'EPERM'; } };
/** False only when the process is known to be gone, or its pid to be another's by now. */
export function isAlive(pid: number, start?: string | null): boolean {
  if (!exists(pid)) return false;
  if (!start) return true;
  const now = procStart(pid);
  return now === null ? exists(pid) : sameStart(now, start); // null: it ended just now, or its start cannot be read here
}

const CLAUDE = (arg: string) => /(^|\/)claude$/.test(arg) || arg.includes('/claude/versions/');
/** What isOurClaude makes of ps's line. */
export const isClaudeLine = (out: string, uid: number): boolean => {
  const p = parsePsUidCommand(out);
  return !!p && p.uid === uid && p.command.split(/\s+/).some(CLAUDE);
};
/** Is this process the owner's, and Claude? Asked before it is stopped. */
export function isOurClaude(pid: number, uid: number): boolean {
  // Two -o: in one, everything after the first "=" would be that column's heading. -ww: never cut short.
  if (!hasProc()) return isClaudeLine(ps(['-ww', '-o', 'uid=', '-o', 'command=', '-p', String(pid)]), uid);
  try {
    const owner = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s+(\d+)/m)?.[1];
    return Number(owner) === uid && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some(CLAUDE);
  } catch {
    return false;
  }
}

// ---- "Open in terminal" ----

const TERMINALS = ['konsole', 'gnome-terminal', 'kitty', 'alacritty', 'xterm'];
/** SB_TERMINAL's default: Terminal on macOS, else the first known one that is installed. */
export const defaultTerminal = (platform = process.platform, dirs?: string[]): string =>
  platform === 'darwin' ? 'Terminal' : TERMINALS.find((t) => findOnPath(t, dirs)) ?? 'konsole';

/** The arguments that open `cwd` and run a shell command there. A terminal not known here gets Konsole's, as SB_TERMINAL always has. */
export function terminalArgs(terminal: string, cwd: string, command: string): string[] {
  const shell = ['bash', '-ic', command];
  switch (path.basename(terminal)) {
    case 'gnome-terminal': return ['--tab', `--working-directory=${cwd}`, '--', ...shell];
    case 'kitty': return ['--directory', cwd, ...shell];
    case 'alacritty': return ['--working-directory', cwd, '-e', ...shell];
    case 'xterm': return ['-e', ...shell]; // starts in the folder it is itself started in
    default: return ['--new-tab', '--workdir', cwd, '-e', ...shell];
  }
}

/** What a macOS terminal is given to open: a script that removes itself, then does what terminalArgs does elsewhere. The app hands no environment on, so PATH is set here. */
export const macScript = (cwd: string, command: string, PATH: string | undefined) =>
  `#!/bin/bash\nrm -f -- "$0"\n${PATH ? `export PATH=${shq(PATH)}\n` : ''}cd -- ${shq(cwd)} || exit 1\nexec bash -ic ${shq(command)}\n`;

/** Opens a terminal in `cwd` running `command`. Its 'error' event says when it could not. */
export function launchTerminal(terminal: string, cwd: string, command: string, env: Record<string, string>, runDir: string): ChildProcess {
  if (process.platform !== 'darwin') {
    const child = spawn(terminal, terminalArgs(terminal, cwd, command), { cwd, detached: true, stdio: 'ignore', env });
    child.unref();
    return child;
  }
  // The command is only ever in the file, and the file's name is ours: no AppleScript is written, so there is nothing to inject into.
  const file = path.join(runDir, `${crypto.randomUUID()}.command`);
  fs.writeFileSync(file, macScript(cwd, command, env.PATH), { mode: 0o700, flag: 'wx' });
  const child = spawn('/usr/bin/open', ['-a', terminal, file], { stdio: 'ignore', env });
  child.on('exit', (code) => { if (code) { fs.rmSync(file, { force: true }); child.emit('error', new Error(`there is no app of that name, or it would not open (${code})`)); } });
  setTimeout(() => fs.rmSync(file, { force: true }), 60_000).unref(); // one the app never ran
  child.unref();
  return child;
}
