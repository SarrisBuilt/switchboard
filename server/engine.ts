// Sessions driven from Switchboard: one headless `claude -p` (stream-json) per session,
// owned by a shim in its own systemd unit, or a detached process where there is no systemd (platform.ts). The daemon only talks to shims over sockets.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { config, projectDirFor } from './config.ts';
import { CODEX_DEFAULT_MODEL, isBoss, journalPath, quotaFailure, readProviderState, sessionBoss, type Boss } from './provider-state.ts';
import { loginEnv } from './env.ts';
import { UserError } from './errors.ts';
import { assertSocketPathFits, ensureSafeRunDir, resolveLauncher, spawnDetached } from './platform.ts';
import { owners, prefs, compactState, meta } from './db.ts';
import type { Registry } from './registry.ts';
import { LOCKED, WORKER_POLICY, assertWorkerLaunch, execFlags, normMode, stripWorkerOverrides, type Launch } from './launch.ts';
import * as crew from './crew.ts';
import { PERSONA_HOOK, SWEAR_FILE, hasPersona } from './persona.ts';

/** What this hub expects of a shim (its hello's shimVersion). 2: every result says whether the owner stopped the turn. 3: a handoff says which messages Switchboard wrote. 4: durable idempotent user-message ack across shim restarts. */
export const SHIM_VERSION = 4;

/** Did the owner stop this turn? A shim from before version 2 does not say: there, Claude's subtype for a stopped turn is the sign. */
export function wasStopped(e: { stopped?: boolean; subtype?: string }): boolean {
  return typeof e.stopped === 'boolean' ? e.stopped : e.subtype === 'error_during_execution';
}

/** What the screen says about a turn that failed; nothing for one that finished or that the owner stopped. */
export function turnErrorNotice(e: { is_error?: boolean; stopped?: boolean; subtype?: string; result?: unknown }): string | null {
  if (!e.is_error || wasStopped(e)) return null;
  const why = e.result ? String(e.result).slice(0, 300) : '';
  // Our own subtypes mean nothing to the owner: their text says it all.
  if (why && (e.subtype === 'error_provider' || e.subtype === 'unsupported_command')) return `Turn ended with an error: ${why}`;
  return `Turn ended with an error: ${e.subtype}${why ? `: ${why}` : ''}`;
}

/**
 * What the end of a turn is worth telling the owner when they are not looking. Nothing for our
 * own automatic compaction, a turn they stopped themselves, a slash command (no words from the
 * model), or while another message is still queued behind it.
 */
export function turnAlert(e: { is_error?: boolean; stopped?: boolean; subtype?: string; usage?: { output_tokens?: number } }, ownCompaction: boolean, queued: number): string | null {
  if (ownCompaction || queued > 0 || wasStopped(e)) return null;
  if (e.is_error) return 'stopped with an error';
  return (e.usage?.output_tokens ?? 0) > 0 ? 'finished' : null;
}

/**
 * How many of the owner's messages one finished turn answered. Claude folds a message that
 * arrives mid-turn, or several waiting ones, into a single turn with a single result, and
 * lists them there. A turn Claude started by itself (autonomous) answered none. shim.mjs track() counts the same way.
 */
export const covered = (e: { autonomous?: boolean; user_message_uuids?: unknown }) =>
  (e.autonomous ? 0 : Array.isArray(e.user_message_uuids) && e.user_message_uuids.length ? e.user_message_uuids.length : 1);

export { UserError } from './errors.ts';
/** Needs an explicit yes from the owner (the client asks, then repeats the request with force). */
export class ConfirmError extends UserError {
  confirm = true;
}
/** The message may or may not have reached Claude. Never resend it under a new id. */
export class AmbiguousError extends UserError {
  ambiguous = true;
}

/** Claude was asked to change something and has not answered: it may still do it. */
export class UnconfirmedError extends UserError {}

export type Overlay = { mid: string; idx: number; kind: 'text' | 'think' | 'tool'; text: string; name?: string; done?: boolean };
/** Claude asking the human something (AskUserQuestion, plan approval, ...). */
export type Interaction = { requestId: string; tool: string; input: any; at: number };
export type BgTask = { task_id: string; description?: string; task_type?: string };
/**
 * The background tasks that are work. Claude marks the rest `ambient` (the watch it keeps on a
 * page it published, housekeeping it leaves out of the transcript) and asks a host not to show
 * them as activity. Here they also must not hold a quiet session open or keep it out of a terminal.
 */
export const working = (tasks: unknown): BgTask[] => (Array.isArray(tasks) ? tasks.filter((t) => !t?.ambient) : []);
export type Runtime = {
  boss: Boss; // who runs this chat, for good (provider-state.ts sessionBoss)
  provider: 'claude' | 'codex' | 'gemini'; providerFallback: boolean; shimVersion: number; workerPolicy: number; retryAt: number | null; codexThreadId: string | null;
  id: string;
  state: 'starting' | 'running' | 'stopping';
  sock: string;
  exitFile: string;
  conn: net.Socket | null;
  pid: number | null;
  lastSeq: number;
  helloSeq: number;      // events at or below this were already counted in the shim's inFlight
  inFlight: number;      // user messages written and not yet answered
  turn: boolean;         // a turn is running (typed, slash command, or background-triggered)
  pending: Map<string, Interaction>;
  bgTasks: BgTask[];
  slash: string[];
  permissionMode: string;   // live, as claude reports it (manual approvals normalized to "manual")
  effort: string | null;    // what this process runs with (null = claude's default)
  locked: boolean | null;   // started with the locked phone's limits (launch.ts LOCKED); null = a shim from before it said, so not known
  // Proof that a request for the unlock (http.ts request-unlock) comes from this process, for as long as what it is answering can be
  // told: random for each locked process, and gone (null) for good once a call of an earlier turn could pass for one of the next.
  lockedToken: string | null;
  sawUnlockTool: boolean;   // the unlock was asked for in this process
  controls: Map<string, { resolve: (r: any) => void; reject: (e: Error) => void }>;
  queries: Set<string>;     // our own requests (a reading, naming the session): their answers are not activity
  titled: boolean;          // claude gave this session a title in this process
  titling: boolean;         // a title request is out
  titleTries: number;
  ctx: { used: number; max: number; pct: number; at: number } | null; // context fill, as claude last reported it
  ctxStale: boolean;        // a turn started or the model changed since that reading
  turnGen: number;          // counts turns, so a reading taken before one never passes as current
  compacting: boolean;
  didCompact: boolean;      // the turn now ending included a compaction (ours or typed by the owner)
  compactFrom: number;      // fill before the automatic compaction in progress
  lastActivity: number;
  startedAt: number;
  overlay: Overlay | null;
  mid: string;
  model: string;
  acks: Map<string, (ok: boolean, gone?: boolean) => void>;
  userCids: Set<string>;  // the owner's messages handed to the shim and not yet confirmed written
  overlayTimer: NodeJS.Timeout | null;
};
export type Image = { media_type: string; data: string };
export type ExitInfo = { code: number | null; signal: string | null; stderr?: string; expected: boolean; unfinished?: boolean }; // unfinished: a turn or background tasks were running
// extra: flags and environment worked out at launch time (asked once per launch, not per message).
// fork: this session has no transcript yet and starts as a copy of another, up to the entry named
// (claude writes the copy when the first message arrives, never touching the original).
// extra: a note Claude reads at the start of every process of this session, and the environment that goes with it.
export type StartOpts = {
  resume: boolean; cwd: string; name?: string | null; launch?: Launch; fork?: { from: string; at: string } | null;
  extra?: () => Promise<Extra>;
};
export type Extra = { note: string | null; env: Record<string, string> };

const NOTE_VAR = 'SB_LAUNCH_NOTE';
const MARK_VAR = 'SB_LAUNCH_NOTE_MARK';
// The note goes in through hooks that print it: Claude Code adds a hook's output to the context,
// where --append-system-prompt reaches only a session's first process (2.1.296: a resumed or forked
// one never sees it). Once per process, with its first message (a SessionStart hook fires before a
// fork's first message, and the copy made at that moment drops its output), and again after a compaction.
const NOTE_HOOK = JSON.stringify({ hooks: {
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: `[ -e "$${MARK_VAR}" ] || { printf '%s\\n' "$${NOTE_VAR}"; touch "$${MARK_VAR}" 2>/dev/null; }` }] }],
  SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: `printf '%s\\n' "$${NOTE_VAR}"` }] }],
} });
/** The flags and environment that carry a launch's note, when it has one. `mark`: a file of this launch's own, made once the note is given. */
export const noteArgs = (x: Extra | undefined, mark: string) => (x?.note ? { args: ['--settings', NOTE_HOOK], env: { ...x.env, [NOTE_VAR]: x.note, [MARK_VAR]: mark } } : { args: [], env: x?.env ?? {} });

/**
 * What a branch is told at launch. A fork inherits the whole conversation and, with its first
 * message, Claude Code's notices that the original's background tasks "didn't finish before the
 * previous session ended". The note says whose they are, so a branch does not treat the parent's
 * background tasks as its own. Later launches resume the branch's own record.
 */
export const branchNote = (parent: string, forking: boolean) =>
  `This session is a branch of session ${parent}, made by the owner in Switchboard: it ${forking ? 'begins' : 'began'} as a copy of that chat's conversation up to a point and goes its own way from here. ` +
  'The inherited conversation is context, not work of yours: the original chat goes on separately and may still be running its own background tasks and agents. ' +
  (forking
    ? "Notices arriving with the first message here that a task \"didn't finish before the previous session ended\" describe the original's tasks, which keep running there. "
    : "Notices about unfinished tasks now concern this chat's own earlier process, not the original. ") +
  'Unless the owner asks for it in this chat, do not relaunch, stop, duplicate or take over the original\'s work, do not message the original to stand down, and do not repeat its reports. ' +
  "Do what the owner asks here; when a request would overlap the original's active work and the owner has not said how, ask.";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const validId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
// Each launch gets its own socket and exit file, so an old shim shutting down can never
// remove a replacement's socket.
const RUN_FILE = /^([0-9a-f-]{36})\.([a-z0-9]+)\.(sock|exit\.json|note)$/;

const UNLOCK_TOOL = /(?:^|__)request_unlock$/; // scripts/unlock-mcp.mjs, as Claude names it

const run = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) => (err ? reject(new Error(`${cmd}: ${stderr || err.message}`)) : resolve(stdout)));
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One user message as claude's stdin expects it. The uuid becomes the transcript entry's id. */
const userLine = (uuid: string, content: unknown[]) => JSON.stringify({ type: 'user', uuid, session_id: '', parent_tool_use_id: null, message: { role: 'user', content } });

/**
 * Everything a launch hands its shim (the config file it reads once): flags, environment, fallback and, for a chat Gemini
 * or Codex runs, its side of it. Pure but for the chat's stored rows, so what a chat is really started with can be checked.
 * `lockedToken`: what one answering the locked phone asks for the unlock with (Runtime); no other is given one.
 */
export function buildClaudeLaunch(id: string, opts: StartOpts, extra: { args: string[]; env: Record<string, string> }, login: Record<string, string>, files: { sock: string; exitFile: string }, lockedToken: string | null = null) {
  const p = prefs.get(id);
  // The stored row alone is enough: a caller that forgets to say so still gets an isolated worker.
  const isWorker = !!(opts.launch?.worker || p?.worker_of);
  const launch: Launch = { ...(opts.launch ?? { model: null, effort: null, mode: null }), ...(isWorker ? { worker: true } : {}) };
  const locked = launch.mode === LOCKED;
  const mixedParent = opts.fork && fs.existsSync(journalPath(config.dataDir, opts.fork.from)) ? opts.fork : null;
  const council = isWorker ? null : crew.councilServer(id, launch.mode);
  const chatBoss = sessionBoss(readProviderState(config.dataDir, id));
  const persona = hasPersona() ? { hook: PERSONA_HOOK, name: chatBoss === 'codex' ? config.codexName : config.geminiName, swearFile: SWEAR_FILE, ...(chatBoss === 'codex' ? { boss: chatBoss } : {}) } : undefined;
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--replay-user-messages',
    // Headless transport for anything claude must ask a person: questions, plan approval,
    // and (outside skip-permissions mode) tool approvals. They arrive as can_use_tool.
    '--permission-prompt-tool', 'stdio',
    ...(mixedParent ? ['--session-id', id] : opts.fork ? ['--resume', opts.fork.from, '--fork-session', '--session-id', id, '--resume-session-at', opts.fork.at]
      : opts.resume ? ['--resume', id] : ['--session-id', id]),
    ...(opts.name ? ['--name', opts.name] : []),
    // The council's tools, beside whatever tool servers Claude is set up with.
    ...(council ? ['--mcp-config', JSON.stringify({ mcpServers: { council } })] : []),
    // A Codex chat reads its model and effort from these flags, so Claude's defaults stay out of them.
    ...(isWorker ? stripWorkerOverrides(config.claudeArgs) : chatBoss === 'codex' ? [] : config.claudeArgs),
    // Per-session choices last, so they win over instance-wide defaults.
    ...execFlags(launch)];
  const finalArgs = [...args, ...extra.args];
  // CLAUDE_CODE_ARTIFACT: Claude Code leaves its page tool (Artifact: publish a page on claude.ai) off in a
  // session another program runs, as every session here is. This turns it on, as in a terminal.
  // The login environment cannot carry it (its CLAUDE variables are dropped). One answering the locked phone, and a worker, stay without it.
  // Only one answering the locked phone can ask for its unlock (scripts/unlock-mcp.mjs request_unlock).
  const finalEnv: Record<string, string> = { ...login, ...(locked || isWorker ? {} : { CLAUDE_CODE_ARTIFACT: '1' }), ...extra.env,
    ...(locked && lockedToken ? { SB_LOCKED_URL: `http://127.0.0.1:${config.port}`, SB_LOCKED_SID: id, SB_LOCKED_TOKEN: lockedToken } : {}) };
  if (locked || isWorker) delete finalEnv.CLAUDE_CODE_ARTIFACT;
  if (isWorker && !locked) assertWorkerLaunch(finalArgs, finalEnv);
  return { id, ...files, cwd: opts.cwd, bin: config.claudeBin, args: finalArgs, env: finalEnv, workerPolicy: isWorker ? WORKER_POLICY : 0,
    // A locked chat never falls back to Codex: Codex has no tool-free mode and could run commands.
    // Nor does a worker (crew.ts): it is Claude on the model sheet's pick, and a used-up limit is reported to its boss instead.
    // A chat Codex runs has nothing to fall back from: Claude never answers in it.
    fallback: { enabled: config.quotaFallback && !locked && !isWorker && chatBoss !== 'codex', dataDir: config.dataDir, source: path.join(projectDirFor(opts.cwd), `${id}.jsonl`),
      codexBin: config.codexBin, model: config.codexModel, mode: launch.mode || 'bypassPermissions',
      ...(mixedParent ? { seed: { file: journalPath(config.dataDir, mixedParent.from), at: mixedParent.at } } : {}) },
    // A chat made while the master switch was on Gemini, or that called it by name (http.ts 'new'): Google's tool runs it, never Claude.
    // One answering the locked phone gets the locked tool servers and nothing else (locked-gemini.ts).
    ...(chatBoss === 'gemini'
      ? { gemini: locked ? { name: config.geminiName, persona, bin: config.geminiBin, model: config.geminiModel, rules: '', bridge: '', ids: crew.gemini.ids(), council: null, workspace: [], extra: '', locked: true, lockedMcp: config.lockedMcp }
        : { name: config.geminiName, persona, bin: config.geminiBin, model: config.geminiModel, rules: config.geminiRules, bridge: config.claudeBridge, ids: crew.gemini.ids(), council,
          // Google Workspace and Asana: never for a locked chat or a worker (crew.ts workspaceServers).
          workspace: crew.workspaceServers(id, launch.mode),
          extra: p?.setup_prompt ? crew.setupNote(p.setup_prompt) : '',
          // The boss tools go to a chat the owner started, never to a worker: a worker cannot start workers.
          ...(isWorker ? {} : { crew: { script: config.bossMcp, url: `http://localhost:${config.port}`, token: crew.crewToken(id) } }) } } : {}),
    // One made under Codex, or that called it by name: Codex runs it, never Claude. It has no tool-free mode, so one that is
    // locked is refused before anything starts (provider.ts startCodex, http.ts sendInto).
    ...(chatBoss === 'codex' ? { codex: { name: config.codexName, persona, bin: config.codexBin, model: config.codexModel || CODEX_DEFAULT_MODEL, rules: config.codexRules, bridge: locked ? '' : config.claudeBridge, council,
      workspace: crew.workspaceServers(id, launch.mode), extra: p?.setup_prompt ? crew.setupNote(p.setup_prompt) : '', locked } } : {}) };
}

export class Engine extends EventEmitter {
  runtimes = new Map<string, Runtime>();
  // The plan limits as claude last reported them, each window with the time it was reported (`at`).
  // Kept across restarts: claude only reports while a session works here.
  rate: any = (() => { try { return JSON.parse(meta.get('rate') ?? 'null'); } catch { return null; } })();
  lastSlash: string[] = []; // slash commands from the most recent init, for sessions not running yet
  private registry: Registry;
  private stopping = new Set<string>();
  private starts = new Map<string, Promise<Runtime>>();

  constructor(registry: Registry) {
    super();
    this.registry = registry;
  }

  ourPids() {
    return new Set([...this.runtimes.values()].map((r) => r.pid).filter((p): p is number => p !== null));
  }

  /** Launch a shim + claude for this session. Concurrent callers share one launch. */
  start(id: string, opts: StartOpts): Promise<Runtime> {
    if (!validId(id)) return Promise.reject(new UserError('Bad session id'));
    const pending = this.starts.get(id); // checked first: a launching runtime is not usable yet
    if (pending) return pending;
    const have = this.runtimes.get(id);
    if (have) return Promise.resolve(have);
    const p = this.launch(id, opts).finally(() => this.starts.delete(id));
    this.starts.set(id, p);
    return p;
  }

  private async launch(id: string, opts: StartOpts): Promise<Runtime> {
    const holders = this.registry.holders(id, this.ourPids());
    if (holders.length) {
      throw new UserError(`Open in ${holders[0].entrypoint === 'cli' ? 'a terminal' : 'another process'} (pid ${holders.map((h) => h.pid).join(', ')}). Take it over first.`);
    }
    const runDir = ensureSafeRunDir(config.runDir);
    const gen = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const sock = path.join(runDir, `${id}.${gen}.sock`);
    const exitFile = path.join(runDir, `${id}.${gen}.exit.json`);
    const cfgPath = path.join(runDir, `${id}.${gen}.cfg.json`);
    assertSocketPathFits(sock);
    const launcher = resolveLauncher();
    const rt = this.blank(id, sock, exitFile, 'starting');
    rt.effort = opts.launch?.effort ?? null;
    rt.locked = opts.launch?.mode === LOCKED;
    rt.lockedToken = rt.locked ? crypto.randomBytes(32).toString('hex') : null;
    const st = readProviderState(config.dataDir, id);
    rt.provider = st.provider; rt.boss = sessionBoss(st); // a Gemini or Codex chat is one from its first moment on screen
    this.runtimes.set(id, rt);
    this.emit('state', id);

    try {
      const extra = noteArgs(await opts.extra?.(), path.join(runDir, `${id}.${gen}.note`));
      const cfg = buildClaudeLaunch(id, opts, extra, await loginEnv(), { sock, exitFile }, rt.lockedToken); // throws before anything is written when a worker would start too wide
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), { mode: 0o600 });
      // The same shim, given the same file, either way: what a session may do is settled in that file.
      if (launcher === 'systemd') await run('systemd-run', ['--user', '--collect', '--quiet', `--unit=${config.unitPrefix}-${id.slice(0, 8)}-${gen}`, '--property=KillMode=process',
        `--description=Switchboard session ${id}`, `--working-directory=${opts.cwd}`, config.nodeBin, config.shimPath, cfgPath]);
      // The shim gets the session's environment, so nothing env.ts keeps from a session reaches it through its shim.
      else await spawnDetached(config.nodeBin, [config.shimPath, cfgPath], { cwd: opts.cwd, env: cfg.env });
      await this.connect(rt, 15_000);
    } catch (e) {
      fs.rmSync(cfgPath, { force: true });
      if (this.runtimes.get(id) === rt) this.runtimes.delete(id);
      this.emit('state', id);
      throw e;
    }
    owners.set(id, 'ui', null, rt.pid);
    return rt;
  }

  private blank(id: string, sock: string, exitFile: string, state: Runtime['state']): Runtime {
    return {
      id, state, sock, exitFile, conn: null, pid: null, lastSeq: 0, helloSeq: 0, inFlight: 0,
      boss: 'claude', provider: 'claude', providerFallback: false, shimVersion: 0, workerPolicy: 0, retryAt: null, codexThreadId: null,
      turn: false, pending: new Map(), bgTasks: [], slash: [], permissionMode: '', effort: null, locked: null, lockedToken: null, sawUnlockTool: false, controls: new Map(),
      queries: new Set(), titled: false, titling: false, titleTries: 0, ctx: null, ctxStale: true, turnGen: 0, compacting: false, didCompact: false, compactFrom: 0,
      lastActivity: Date.now(), startedAt: Date.now(), overlay: null, mid: '', model: '', acks: new Map(), userCids: new Set(), overlayTimer: null,
    };
  }

  /** Reattach to shims that survived a daemon restart; collect exits that happened meanwhile. */
  async recover() {
    let names: string[] = [];
    if (!fs.existsSync(config.runDir)) return;
    const runDir = ensureSafeRunDir(config.runDir); // before anything in it is believed
    names = fs.readdirSync(runDir);
    const socks = new Map<string, string[]>();
    for (const f of names) {
      const m = f.match(RUN_FILE);
      if (!m) continue;
      const [, id, gen, kind] = m;
      if (kind === 'note') {
        // A terminal's marker (gen t…) stays while a terminal holds the session; a shim's while its sock is there.
        const live = gen.startsWith('t') ? this.registry.holders(id).length > 0 : names.includes(`${id}.${gen}.sock`);
        if (!live) fs.rmSync(path.join(runDir, f), { force: true });
        continue;
      }
      if (kind === 'exit.json') {
        if (!names.includes(`${id}.${gen}.sock`)) {
          // The session ended while the daemon was down: say so if it was not a clean exit.
          try {
            const x = JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8'));
            // Kept on the session (shown as its error) since nobody is connected yet at startup.
            if (x.code !== 0) owners.set(id, 'error', `This session stopped while Switchboard was restarting (${x.signal ?? `code ${x.code}`}). Send a message to start it again.`);
          } catch { /* unreadable record */ }
          fs.rmSync(path.join(runDir, f), { force: true });
        }
      } else {
        if (!socks.has(id)) socks.set(id, []);
        socks.get(id)!.push(gen);
      }
    }
    for (const [id, gens] of socks) {
      // Normally one per session. If several survived, the newest is the one we talk to.
      gens.sort();
      const gen = gens.at(-1)!;
      if (gens.length > 1) console.error(`session ${id} has ${gens.length} shims; attaching to the newest (${gen})`);
      const rt = this.blank(id, path.join(runDir, `${id}.${gen}.sock`), path.join(runDir, `${id}.${gen}.exit.json`), 'running');
      // The stored effort is what the process was launched with or last confirmed.
      rt.effort = prefs.get(id)?.effort ?? null;
      this.runtimes.set(id, rt);
      try {
        await this.connect(rt, 2000);
      } catch {
        this.runtimes.delete(id);
        fs.rmSync(rt.sock, { force: true });
      }
    }
    // Workers from before their limits go now if they are quiet; a busy one goes once it is done (main.ts).
    for (const id of this.staleWorkers()) await this.stopIfStaleWorker(id).catch(() => {});
    for (const o of owners.all()) if (o.state === 'ui' && !this.runtimes.has(o.session_id)) owners.clear(o.session_id);
    this.emit('state', '*');
  }

  private connect(rt: Runtime, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const c = net.createConnection(rt.sock);
        let buf = '';
        let hello = false;
        c.setEncoding('utf8');
        c.on('data', (d: string) => {
          buf += d;
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line[0] === 'H' && !hello) {
              hello = true;
              rt.conn = c;
              this.onHello(rt, JSON.parse(line.slice(1)));
              resolve();
            } else if (hello) {
              this.onLine(rt, line);
            }
          }
        });
        c.on('error', () => {
          if (hello) return;
          if (Date.now() < deadline) setTimeout(attempt, 150);
          else reject(new UserError(`The session process did not start. ${resolveLauncher() === 'systemd' ? `See \`journalctl --user -u ${config.unitPrefix}-*\`.`
            : `Check that ${config.shimPath} and ${rt.sock} can be read and written, and that nothing stops background processes here.`}`));
        });
        c.on('close', () => { if (hello && rt.conn === c) this.onDisconnect(rt); });
      };
      attempt();
    });
  }

  private onHello(rt: Runtime, h: any) {
    rt.pid = h.pid ?? null;
    rt.providerFallback = h.providerFallback === true;
    rt.shimVersion = typeof h.shimVersion === 'number' ? h.shimVersion : h.providerFallback ? 1 : 0;
    rt.workerPolicy = typeof h.workerPolicy === 'number' ? h.workerPolicy : 0; // a shim from before workers were isolated does not say
    if (typeof h.locked === 'boolean') rt.locked = h.locked; // one that does not say stays unknown, never taken for unlocked
    rt.provider = h.provider === 'codex' || h.provider === 'gemini' ? h.provider : 'claude';
    rt.boss = isBoss(h.boss) ? h.boss : sessionBoss({ provider: rt.provider }); // a shim from before Codex could be the boss does not say
    rt.retryAt = h.retryAt ?? null; rt.codexThreadId = h.threadId ?? null;
    if (h.model) rt.model = h.model;
    if (typeof h.effort === 'string') rt.effort = h.effort;
    // The shim's count is where we start; replayed results up to its seq are already in it.
    // (A shim from before folded messages were counted can report one too many: the minute
    // check corrects that once claude has been quiet.) From here on we count ourselves.
    rt.inFlight = h.inFlight ?? 0;
    rt.turn = !!h.turn;
    rt.userCids.clear();
    // Background tasks too: their last update may be older than the shim's line buffer.
    if (Array.isArray(h.bgTasks)) { rt.bgTasks = working(h.bgTasks); this.emit('bg', rt.id, rt.bgTasks); }
    rt.helloSeq = h.seq ?? 0;
    // Questions still waiting, per the shim (replayed events cannot tell answered from open).
    rt.pending = new Map();
    for (const l of h.pending ?? []) {
      try { const e = JSON.parse(l); rt.pending.set(e.request_id, { requestId: e.request_id, tool: e.request.tool_name, input: e.request.input, at: Date.now() }); } catch { /* skip */ }
    }
    this.emit('interactions', rt.id, [...rt.pending.values()]);
    if (rt.state === 'starting') rt.state = 'running';
    // A gap means stream lines were dropped from the shim's ring while we were away;
    // the transcript is the record, so only the live overlay is lost.
    if (rt.lastSeq && h.minSeq > rt.lastSeq + 1) { rt.overlay = null; this.emit('overlay', rt.id, null); }
    this.raw(rt, { t: 'replay', after: rt.lastSeq });
    // An automatic compaction we sent cannot still be running when nothing is in flight.
    const op = compactState.get(rt.id)?.op;
    if (op && !rt.turn && rt.inFlight === 0) compactState.end(rt.id);
    rt.compacting = !!op && rt.inFlight > 0;
    if (!rt.turn && rt.inFlight === 0) void this.refreshContext(rt);
    this.emit('state', rt.id);
  }

  private onLine(rt: Runtime, line: string) {
    const tag = line[0];
    if (tag === 'E') {
      const sp = line.indexOf(' ');
      const seq = Number(line.slice(1, sp));
      if (!(seq > rt.lastSeq)) return;
      rt.lastSeq = seq;
      let e: any;
      try { e = JSON.parse(line.slice(sp + 1)); } catch { return; }
      this.onEvent(rt, e, seq > rt.helloSeq);
    } else if (tag === 'A') {
      const a = JSON.parse(line.slice(1));
      // Counted on the shim's word that it wrote the message, also when that word comes after
      // the sender stopped waiting. A duplicate retry was counted the first time.
      if (rt.userCids.delete(a.cid) && a.ok && !a.dup) { rt.inFlight += 1; this.emit('state', rt.id); }
      rt.acks.get(a.cid)?.(a.ok, !!a.gone);
      rt.acks.delete(a.cid);
    } else if (tag === 'X') {
      this.onExit(rt, JSON.parse(line.slice(1)));
    }
  }

  private onEvent(rt: Runtime, e: any, fresh: boolean) {
    // Answers to our own read-only requests are not activity: they must not delay idle stop
    // or the quiet time before an automatic compaction.
    if (fresh && !(e.type === 'control_response' && rt.queries.has(e.response?.request_id))) rt.lastActivity = Date.now();
    switch (e.type) {
      case 'system':
        if (e.subtype === 'provider') {
          rt.provider = e.provider === 'codex' || e.provider === 'gemini' ? e.provider : 'claude';
          if (isBoss(e.boss)) rt.boss = e.boss;
          rt.pid = e.pid ?? rt.pid; rt.retryAt = e.retryAt ?? null; rt.codexThreadId = e.threadId ?? null;
          if (e.model) rt.model = e.model;
          if (typeof e.effort === 'string') rt.effort = e.effort; // the shim's record, e.g. after its Fable fallback
          rt.ctx = null; rt.ctxStale = true;
          this.emit('state', rt.id);
        } else if (e.subtype === 'init') {
          rt.model = e.model ?? rt.model;
          rt.slash = Array.isArray(e.slash_commands) ? e.slash_commands : rt.slash;
          if (rt.slash.length) this.lastSlash = rt.slash;
          rt.permissionMode = normMode(e.permissionMode) || rt.permissionMode;
          if (fresh) { rt.turn = true; this.emit('turnStart', rt.id); rt.turnGen += 1; rt.ctxStale = true; this.emit('state', rt.id); }
        } else if (e.subtype === 'status') {
          // e.g. back to bypassPermissions once a plan is approved
          if (typeof e.permissionMode === 'string') rt.permissionMode = normMode(e.permissionMode);
          // {status: 'compacting'} while a compaction runs, then {status: null, compact_result}.
          // The turn's init only arrives after it, so this is what marks the start.
          if (fresh && 'status' in e) {
            rt.compacting = e.status === 'compacting';
            if (rt.compacting) { rt.turnGen += 1; rt.ctxStale = true; rt.didCompact = true; }
          }
          this.emit('state', rt.id);
        } else if (e.subtype === 'background_tasks_changed') {
          rt.bgTasks = working(e.tasks);
          this.emit('bg', rt.id, rt.bgTasks);
          this.emit('state', rt.id);
        } else if (e.subtype === 'unlock_tool') { // Gemini's call, which its runner tells (provider.ts)
          rt.sawUnlockTool = true;
        } else if (e.subtype === 'notice') {
          // The shim's word to the owner (e.g. Fable's limit reached, the chat moved to Opus).
          if (fresh && typeof e.content === 'string') this.emit('notice', rt.id, e.level === 'error' ? 'error' : 'info', e.content);
        } else if (e.subtype === 'fable_limit') {
          // The shim saw a message to Fable bounce off its limit: Fable's standing for every chat hears it (router.ts).
          // Replayed lines count too (a bounce while the hub was away): each carries its own time, and an old one is ignored there.
          const at = typeof e.at === 'number' ? e.at : fresh ? Date.now() : null;
          if (at !== null) this.emit('fable_limit', at, typeof e.error === 'string' ? e.error : 'usage limit');
        }
        return;
      case 'control_response': {
        // Claude's verdict on a request we sent (model, effort, permission mode, ...).
        const r = e.response ?? {};
        rt.queries.delete(r.request_id);
        const w = rt.controls.get(r.request_id);
        if (w) {
          rt.controls.delete(r.request_id);
          if (r.subtype === 'success') w.resolve(r.response ?? {});
          else w.reject(new UserError(String(r.error ?? 'Claude refused the change').slice(0, 300)));
        }
        return;
      }
      case 'control_request':
        if (fresh && e.request?.subtype === 'can_use_tool') {
          if (!rt.pending.size) this.emit('alert', rt.id, 'needs an answer');
          rt.pending.set(e.request_id, { requestId: e.request_id, tool: e.request.tool_name, input: e.request.input, at: Date.now() });
          this.emit('interactions', rt.id, [...rt.pending.values()]);
          this.emit('state', rt.id);
        }
        return;
      case 'control_cancel_request':
        if (fresh && rt.pending.delete(e.request_id)) {
          this.emit('interactions', rt.id, [...rt.pending.values()]);
          this.emit('state', rt.id);
        }
        return;
      case 'user':
        if (e.isReplay && e.uuid) this.emit('accepted', rt.id, e.uuid);
        return;
      case 'rate_limit_event':
        // A replayed one (after a reconnect) is old news and would pass as a new reading.
        if (fresh && e.rate_limit_info) this.noteRate(e.rate_limit_info);
        return;
      case 'result':
        if (fresh) { rt.inFlight = Math.max(0, rt.inFlight - covered(e)); rt.turn = false; }
        rt.overlay = null;
        this.emit('overlay', rt.id, null);
        if (fresh) this.afterTurn(rt, e);
        this.emit('state', rt.id);
        if (fresh) { const failure = turnErrorNotice(e); if (failure) this.emit('notice', rt.id, 'error', failure); }
        return;
      case 'assistant':
        if (Array.isArray(e.message?.content) && e.message.content.some((b: any) => b?.type === 'tool_use' && UNLOCK_TOOL.test(b.name))) rt.sawUnlockTool = true;
        return;
      case 'stream_event':
        this.onStream(rt, e.event);
        return;
    }
  }

  private onStream(rt: Runtime, ev: any) {
    if (!ev) return;
    if (ev.type === 'message_start') { rt.mid = ev.message?.id ?? ''; return; }
    if (ev.type === 'content_block_start') {
      const b = ev.content_block ?? {};
      if (b.type === 'tool_use' && UNLOCK_TOOL.test(b.name)) rt.sawUnlockTool = true;
      const kind = b.type === 'thinking' ? 'think' : b.type === 'tool_use' ? 'tool' : 'text';
      rt.overlay = { mid: rt.mid, idx: ev.index ?? 0, kind, text: '', name: b.name };
    } else if (ev.type === 'content_block_delta' && rt.overlay) {
      const d = ev.delta ?? {};
      if (d.type === 'text_delta') rt.overlay.text += d.text ?? '';
      else if (d.type === 'thinking_delta') rt.overlay.text += d.thinking ?? '';
      else return;
    } else if (ev.type === 'content_block_stop' && rt.overlay) {
      rt.overlay.done = true;
    } else {
      return;
    }
    // Coalesce deltas: at most ~15 overlay frames a second per session.
    if (rt.overlayTimer) return;
    rt.overlayTimer = setTimeout(() => {
      rt.overlayTimer = null;
      this.emit('overlay', rt.id, rt.overlay && { ...rt.overlay });
    }, 66);
  }

  private onDisconnect(rt: Runtime) {
    rt.conn = null;
    // A message written just before the drop may or may not have reached claude.
    for (const cb of rt.acks.values()) cb(false, false);
    rt.acks.clear();
    // The shim writes its exit record before closing; without one it may only have dropped
    // the connection, so try to reattach for a little while.
    setTimeout(async () => {
      if (this.runtimes.get(rt.id) !== rt) return;
      if (fs.existsSync(rt.exitFile)) {
        try { this.onExit(rt, JSON.parse(fs.readFileSync(rt.exitFile, 'utf8'))); return; } catch { /* fall through */ }
      }
      try { await this.connect(rt, 3000); } catch { this.onExit(rt, { code: null, signal: null, stderr: 'The session process went away.' }); }
    }, 300);
  }

  private onExit(rt: Runtime, x: { code: number | null; signal: string | null; stderr?: string }) {
    if (this.runtimes.get(rt.id) !== rt) return;
    this.runtimes.delete(rt.id);
    rt.lockedToken = null;
    rt.conn?.destroy();
    fs.rmSync(rt.exitFile, { force: true });
    fs.rmSync(rt.exitFile.replace(/exit\.json$/, 'note'), { force: true });
    owners.clear(rt.id);
    if (compactState.get(rt.id)?.op) compactState.end(rt.id);
    if (rt.pending.size) { rt.pending.clear(); this.emit('interactions', rt.id, []); }
    for (const w of rt.controls.values()) w.reject(new UserError('The session process stopped before confirming.'));
    rt.controls.clear();
    const unfinished = rt.turn || rt.inFlight > 0 || working(rt.bgTasks).length > 0;
    if (rt.bgTasks.length) { rt.bgTasks = []; this.emit('bg', rt.id, []); }
    const expected = this.stopping.delete(rt.id) || (x.code === 0 && rt.inFlight === 0);
    this.emit('overlay', rt.id, null);
    this.emit('state', rt.id);
    const info: ExitInfo = { ...x, expected, ...(unfinished ? { unfinished } : {}) };
    this.emit('exit', rt.id, info);
    if (!expected) {
      const tail = (x.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
      this.emit('notice', rt.id, 'error', `The session process stopped unexpectedly (${x.signal ?? `code ${x.code}`})${tail ? `: ${tail}` : ''}. Send a message to start it again.`);
    }
  }

  private raw(rt: Runtime, msg: object) {
    rt.conn?.write(`${JSON.stringify(msg)}\n`);
  }

  /** Write one line to claude's stdin. Resolves once the shim confirms it wrote it. */
  private deliver(rt: Runtime, cid: string, line: string, user: boolean, answers?: string): Promise<void> {
    if (!rt.conn) return Promise.reject(new UserError('Not connected to the session process. Nothing was sent.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rt.acks.delete(cid);
        reject(new AmbiguousError('Delivery not confirmed. It may still arrive; check the conversation before sending again.'));
      }, 8000);
      if (user) rt.userCids.add(cid);
      rt.acks.set(cid, (ok, gone) => {
        clearTimeout(timer);
        if (ok) resolve();
        else if (gone) reject(new UserError('That question is no longer waiting (answered or cancelled).'));
        else reject(new AmbiguousError('The connection to the session process dropped while sending. It may still arrive.'));
      });
      this.raw(rt, { t: 'in', cid, line, user, ...(answers ? { answers } : {}) });
    });
  }

  /** `check` throws when the sender may no longer send (signed out, the phone locked or unlocked meanwhile): asked again once the process is up, right before the message goes. */
  async send(id: string, msg: { uuid: string; text: string; images: Image[] }, startOpts: StartOpts, check?: () => void) {
    if (!validId(msg.uuid)) throw new UserError('Bad message id');
    let rt = this.runtimes.get(id);
    // Old shims survive deployment. Upgrade them at the next idle send, preserving busy turns.
    if (rt && (rt.shimVersion < SHIM_VERSION || this.staleWorker(rt)) && this.settled(rt)) { await this.stop(id); rt = undefined; }
    if (rt?.state === 'stopping') throw new UserError('The session is stopping. Send again in a moment.');
    // Not settled, else it was replaced above: what it does may end, but it is given nothing more under limits it should not have.
    if (rt?.state === 'running' && this.staleWorker(rt)) throw new UserError('This worker is busy in a process started under older limits, so it takes no new work. It restarts under today\'s limits once it is quiet; to have that now, stop it and send again.');
    if (!rt || rt.state === 'starting') rt = await this.start(id, startOpts);
    check?.(); // starting was a wait; from here to the write there is none
    const content = [
      ...msg.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })),
      ...(msg.text ? [{ type: 'text', text: msg.text }] : []),
    ];
    // A /compact the owner types counts as the compaction: the automatic one stands down until
    // another ordinary turn has finished. Recorded before delivery so a restart cannot lose it.
    if (/^\/compact\b/.test(msg.text.trim())) compactState.disarm(id);
    await this.deliver(rt, msg.uuid, userLine(msg.uuid, content), true);
    rt.lastActivity = Date.now();
    this.emit('state', id);
  }

  /**
   * A plan reading, from a session's stream or from a check of Fable's window (router.ts): each
   * window stamped with the time, kept for the page and across restarts. A window this report
   * leaves out keeps its last reading; the page drops it once its reset time has passed.
   */
  noteRate(info: any, at = Date.now()) {
    const now = Object.fromEntries(Object.entries(info.unifiedWindows ?? {}).map(([k, w]) => [k, { ...(w as object), at }]));
    this.rate = { ...info, unifiedWindows: { ...this.rate?.unifiedWindows, ...now } };
    meta.set('rate', JSON.stringify(this.rate));
    this.emit('rate', this.rate);
  }

  /** Does this come from the locked process now answering this chat? See Runtime.lockedToken. */
  lockedTokenOk(id: string, token: unknown): boolean {
    const rt = this.runtimes.get(id);
    return rt?.locked === true && !!rt.lockedToken && typeof token === 'string' && /^[0-9a-f]{64}$/.test(token) && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(rt.lockedToken));
  }

  async interrupt(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt) throw new UserError('Not running here.');
    rt.lockedToken = null; // a tool call of what is stopped may still be on its way
    const cid = crypto.randomUUID();
    await this.deliver(rt, cid, JSON.stringify({ type: 'control_request', request_id: cid, request: { subtype: 'interrupt' } }), false);
  }

  /** Answer one of claude's questions. `response` is the PermissionResult claude expects. */
  async respond(id: string, requestId: string, response: { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }) {
    const rt = this.runtimes.get(id);
    if (!rt || !rt.pending.has(requestId)) throw new UserError('That question is no longer waiting (answered or cancelled).');
    const line = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    await this.deliver(rt, `answer:${requestId}`, line, false, requestId);
    rt.pending.delete(requestId);
    this.emit('interactions', id, [...rt.pending.values()]);
    this.emit('state', id);
  }

  /**
   * Session-only switches (the same requests the official SDK sends); nothing global changes.
   * Resolves only once claude itself confirms, so callers never record a change that did not
   * take. A confirmation that arrives after the wait gave up is still applied, and `onLate`
   * lets the caller save it then.
   */
  async control(id: string, request: Record<string, unknown>, onLate?: () => void): Promise<any> {
    const rt = this.runtimes.get(id);
    if (!rt) throw new UserError('Not running here. Send a message first to start it.');
    rt.lastActivity = Date.now(); // a settings change is the owner at work
    const cid = crypto.randomUUID();
    let gaveUp = false;
    const apply = (res: any) => {
      if (request.subtype === 'set_model') {
        rt.model = typeof request.model === 'string' ? request.model : ''; // '' = back to the default; the next turn reports the real id
        // Another model can have another window: the old reading no longer counts.
        rt.turnGen += 1; rt.ctxStale = true;
        void this.refreshContext(rt);
      }
      if (request.subtype === 'set_permission_mode') rt.permissionMode = normMode(res?.mode ?? request.mode);
      if (request.subtype === 'apply_flag_settings') {
        const lvl = (request.settings as { effortLevel?: string | null } | undefined)?.effortLevel;
        if (lvl !== undefined) rt.effort = lvl;
      }
      this.emit('state', id);
    };
    const verdict = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        gaveUp = true; // the waiter stays: a late answer still has to be reconciled
        reject(new UnconfirmedError('Claude has not confirmed the change yet. If it does, the setting updates by itself.'));
      }, 10_000);
      rt.controls.set(cid, {
        resolve: (r) => {
          clearTimeout(timer);
          if (!gaveUp) { resolve(r); return; }
          apply(r);
          onLate?.();
          this.emit('notice', id, 'info', 'An earlier settings change was confirmed late and is now in effect.');
        },
        reject: (e) => { clearTimeout(timer); if (!gaveUp) reject(e); },
      });
    });
    verdict.catch(() => {}); // surfaced through the await below
    try {
      await this.deliver(rt, cid, JSON.stringify({ type: 'control_request', request_id: cid, request }), false);
    } catch (e) {
      // Not written for sure: forget it. Possibly written: keep the waiter for a late answer.
      if (e instanceof AmbiguousError) gaveUp = true; else rt.controls.delete(cid);
      throw e;
    }
    const res = await verdict;
    apply(res);
    return res;
  }

  /** A request of our own to claude (a reading, naming the session). Not activity, no notices; rejects after `ms`. */
  private query(rt: Runtime, request: Record<string, unknown>, ms = 8000): Promise<any> {
    if (!rt.conn) return Promise.reject(new Error('not connected'));
    const cid = crypto.randomUUID();
    rt.queries.add(cid);
    return new Promise((resolve, reject) => {
      // On a timeout the id stays in `queries`: an answer that comes late is still not activity.
      if (rt.queries.size > 200) rt.queries.delete(rt.queries.values().next().value!);
      const timer = setTimeout(() => { rt.controls.delete(cid); reject(new Error('no answer')); }, ms);
      rt.controls.set(cid, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.raw(rt, { t: 'in', cid, line: JSON.stringify({ type: 'control_request', request_id: cid, request }), user: false });
    });
  }

  /** Ask claude how full the context is. A failed reading is asked again by the minute timer. */
  async refreshContext(rt: Runtime) {
    if (rt.provider !== 'claude') return;
    const gen = rt.turnGen;
    try {
      const r = await this.query(rt, { subtype: 'get_context_usage' });
      if (typeof r?.percentage !== 'number' || this.runtimes.get(rt.id) !== rt) return;
      rt.ctx = { used: Number(r.totalTokens) || 0, max: Number(r.maxTokens) || 0, pct: r.percentage, at: Date.now() };
      // A reading that raced a new turn is shown, never acted on.
      rt.ctxStale = rt.turnGen !== gen;
      this.emit('state', rt.id);
    } catch { /* asked again later */ }
  }

  /**
   * Have claude name the session from what was said in it: the request its own SDK makes.
   * Claude saves the title in the transcript, which is where the list reads it. Not the owner
   * at work, so it never delays idle stop or compaction.
   */
  async title(id: string, about: string) {
    const rt = this.runtimes.get(id);
    // SHORTCUT: two tries per process, not per session. One that claude cannot name is asked
    // about again after each restart; count them in the database if that ever adds up.
    if (!rt || rt.provider !== 'claude' || rt.titled || rt.titling || rt.titleTries >= 2) return;
    rt.titling = true;
    rt.titleTries += 1;
    try {
      const r = await this.query(rt, { subtype: 'generate_session_title', description: about, persist: true }, 30_000);
      if (typeof r?.title === 'string' && r.title.trim()) rt.titled = true;
    } catch { /* asked again after the next turn */ } finally { rt.titling = false; }
  }

  /** Bookkeeping at the end of a turn: was it our compaction, and how full is the context now. */
  private afterTurn(rt: Runtime, e: any) {
    const compacted = rt.didCompact;
    rt.compacting = false;
    rt.didCompact = false;
    const op = compactState.get(rt.id)?.op;
    const mine = !!op && (e.user_message_uuid === op || (Array.isArray(e.user_message_uuids) && e.user_message_uuids.includes(op)));
    if (op && (mine || rt.inFlight === 0)) compactState.end(rt.id);
    const stopped = wasStopped(e);
    if (stopped || e.is_error || rt.sawUnlockTool) rt.lockedToken = null;
    const alert = turnAlert(e, mine, rt.inFlight);
    if (alert) this.emit('alert', rt.id, alert);
    // Which messages this turn answered, and its final words: a page that sent one by voice reads them out.
    // One Claude began by itself (autonomous) is told too: a worker's finish may wait for it (crew.ts WorkerSettler).
    const uuids = Array.isArray(e.user_message_uuids) ? e.user_message_uuids.map(String) : e.user_message_uuid ? [String(e.user_message_uuid)] : [];
    if ((uuids.length || e.autonomous) && !mine) this.emit('turn', rt.id, { uuids, text: typeof e.result === 'string' ? e.result : '', error: !!e.is_error && !stopped, stopped, autonomous: !!e.autonomous,
      // What broke it, as Claude names it: a worker's turn cut off by a temporary error is tried again (crew.ts WorkerRetrier).
      ...(e.is_error && !stopped ? {
        subtype: typeof e.subtype === 'string' ? e.subtype : undefined,
        apiError: typeof e.api_error === 'string' ? e.api_error : undefined,
        apiErrorStatus: typeof e.api_error_status === 'number' ? e.api_error_status : undefined,
        errors: Array.isArray(e.errors) ? e.errors.filter((x: unknown): x is string => typeof x === 'string').slice(0, 6) : undefined,
        quota: quotaFailure(e),
      } : {}) });
    if (mine) {
      const from = rt.compactFrom;
      void this.refreshContext(rt).then(() => {
        const to = rt.ctx && !rt.ctxStale ? rt.ctx.pct : null;
        this.emit('notice', rt.id, 'info', e.is_error ? 'Automatic compaction did not finish.' : `Compacted automatically: context was ${from}% full${to !== null ? `, now ${to}%` : ''}.`);
      });
      return;
    }
    // Only a turn in which the model wrote something re-arms automatic compaction; a slash
    // command does not, and a /compact typed by the owner disarms it (it just happened).
    if (compacted) compactState.disarm(rt.id);
    else if ((e.usage?.output_tokens ?? 0) > 0) { compactState.arm(rt.id); if (!e.is_error) this.emit('said', rt.id); }
    void this.refreshContext(rt);
  }

  /**
   * The owner just asked for something on this session (send, stop, move, a setting). Called
   * when the request arrives, before it waits for the session gate, so an automatic compaction
   * that is about to go out sees it and stands down.
   */
  noteUser(id: string) {
    const rt = this.runtimes.get(id);
    if (rt) rt.lastActivity = Date.now();
  }

  /** Nothing running, queued, waiting or half-delivered, and the shim is connected. */
  private settled(rt: Runtime) {
    return rt.state === 'running' && !!rt.conn && rt.inFlight === 0 && !rt.turn && !rt.pending.size && !rt.bgTasks.length && !rt.acks.size && !rt.compacting;
  }
  isSettled(id: string) {
    const rt = this.runtimes.get(id);
    return !!rt && this.settled(rt);
  }

  /** At or past either limit (percent of the window, or tokens), by the last reading. */
  private over(rt: Runtime) {
    return !!rt.ctx && ((config.compactPct > 0 && rt.ctx.pct >= config.compactPct) || (config.compactTokens > 0 && rt.ctx.used >= config.compactTokens));
  }

  /** Claude's own word that this process is idle (its registry entry). */
  private claudeIdle(rt: Runtime) {
    return this.registry.forSession(rt.id).some((r) => r.pid === rt.pid && r.status === 'idle');
  }

  /** Readings that failed or went stale while a session sat settled: ask again. */
  refreshStale() {
    // "A message is in flight" while claude itself has sat idle for a minute is a miscount.
    // Left alone the session would show as working forever and never be stopped or compacted.
    for (const rt of this.runtimes.values()) {
      if (rt.inFlight > 0 && !rt.turn && !rt.acks.size && Date.now() - rt.lastActivity > 60_000 && this.claudeIdle(rt)) {
        rt.inFlight = 0;
        this.emit('state', rt.id);
      }
    }
    for (const rt of this.runtimes.values()) if (this.settled(rt) && rt.ctxStale) void this.refreshContext(rt);
  }

  /**
   * Sessions due for an automatic compaction: settled and quiet for the configured time, armed
   * (an ordinary turn has finished since the last one), not switched off by the owner, and at
   * or over a limit by the last reading. With no current reading it is still listed:
   * autoCompact asks first. Never a worker due for a restart (staleWorkers): it gets no more
   * turns on its old process.
   */
  compactDue(): string[] {
    if (!(config.compactPct > 0) && !(config.compactTokens > 0)) return [];
    const now = Date.now();
    return [...this.runtimes.values()]
      .filter((rt) => rt.provider === 'claude' && this.settled(rt) && !this.staleWorker(rt) && now - rt.lastActivity >= config.compactQuietMs
        && (rt.ctxStale || !rt.ctx || this.over(rt))
        && !prefs.get(rt.id)?.no_compact && compactState.get(rt.id)?.armed === 1)
      .map((rt) => rt.id);
  }

  /** Runs inside the session gate: a fresh reading, every check again, then /compact. */
  async autoCompact(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt || !this.compactDue().includes(id)) return;
    await this.refreshContext(rt);
    if (this.runtimes.get(id) !== rt || !this.compactDue().includes(id) || rt.ctxStale || !rt.ctx || !this.over(rt)) return;
    const op = crypto.randomUUID();
    compactState.begin(id, op); // disarmed before anything is sent: a lost receipt can never cause a second one
    rt.compacting = true;
    rt.compactFrom = rt.ctx.pct;
    this.emit('state', id);
    try {
      await this.deliver(rt, op, userLine(op, [{ type: 'text', text: '/compact' }]), true);
    } catch (e) {
      rt.compacting = false;
      // Certainly not sent: put things back. Possibly sent: its result, or the next start, settles it.
      if (!(e instanceof AmbiguousError)) { compactState.end(id); compactState.arm(id); }
      this.emit('state', id);
    }
  }

  /** Close claude's stdin: it finishes nothing new and exits. Resolves when it has gone. */
  async stop(id: string, waitMs = 20_000) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    this.stopping.add(id);
    rt.state = 'stopping';
    rt.lockedToken = null;
    this.emit('state', id);
    this.raw(rt, { t: 'eof' });
    const until = Date.now() + waitMs;
    while (this.runtimes.get(id) === rt && Date.now() < until) await sleep(100);
    if (this.runtimes.get(id) === rt) {
      this.raw(rt, { t: 'kill', sig: 'SIGTERM' });
      while (this.runtimes.get(id) === rt && Date.now() < until + 5000) await sleep(100);
    }
    if (this.runtimes.get(id) === rt) throw new UserError('The session process did not stop.');
  }

  /** Sessions idle past the limit; the next message resumes them in a second or two. */
  idle(): string[] {
    return [...this.runtimes.values()]
      // Never while a turn runs, a question waits, or background tasks are still going.
      .filter((rt) => rt.state === 'running' && rt.inFlight === 0 && !rt.turn && !rt.pending.size && !rt.bgTasks.length && !rt.acks.size
        && Date.now() - rt.lastActivity >= config.idleReapMs)
      .map((rt) => rt.id);
  }

  /** Stop only if still idle (checked again inside the session gate). */
  async stopIfIdle(id: string) {
    if (this.idle().includes(id)) await this.stop(id);
  }

  /** A worker whose process started under an older worker policy (launch.ts WORKER_POLICY), so with more tools than it may have. */
  private staleWorker(rt: Runtime) {
    return !!prefs.get(rt.id)?.worker_of && rt.workerPolicy < WORKER_POLICY;
  }
  /** Those of them with nothing going on: stopped here, their next message starts them with today's limits. */
  staleWorkers(): string[] {
    return [...this.runtimes.values()].filter((rt) => this.settled(rt) && this.staleWorker(rt)).map((rt) => rt.id);
  }
  /** Stop only if still so (checked again inside the session gate). */
  async stopIfStaleWorker(id: string) {
    if (this.staleWorkers().includes(id)) await this.stop(id);
  }
}
