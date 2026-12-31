// A session's durable shim owns this router. Switching providers never depends on the
// exhausted model making another tool call, nor on the web daemon staying alive.
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { expandVars } from './env.ts';
import { personaNote, type Persona } from './persona.ts';
import { originIds } from './transcript.ts';
import { isAllowedLockedTool, lockedAcpServers, lockedEagerDisplayName, prepareLockedGeminiEnv } from './locked-gemini.ts';
import { Journal, atomicJson, codexModel, codexModelEfforts, fableOnlyFailure, geminiId, handoffIncomingNote, isCodexFallback, limitText, quotaFailure, readProviderState, retryTime, sessionBoss, statePath, type ProviderState } from './provider-state.ts';
import { checkWorkerLaunch, claudeFlag, dropClaudeFlag } from './worker-policy.ts';

type Config = { id: string; cwd: string; bin: string; args: string[]; env: Record<string, string>;
  workerPolicy?: number; // set for a coding worker (worker-policy.ts): its flags are checked before every process
  fallback: { enabled: boolean; dataDir: string; source: string; codexBin: string; model?: string; mode: string; seed?: { file: string; at: string } };
  // Set when the chat was born with Gemini as its boss (the master switch): Google's own tool (agy) runs it from the first message.
  // ids: every model id agy lists (provider-state.ts geminiId). extra: the saved setup's instruction, added after the rules.
  // crew: the boss tools' server and this chat's proof of who is calling (crew.ts); absent for a worker, which never gets them.
  gemini?: { bin: string; model: string; rules: string; bridge: string; ids?: string[]; extra?: string; crew?: { script: string; url: string; token: string }; council?: Server | null;
    // workspace: Google and Asana (crew.ts workspaceServers), only for a chat that is neither locked nor a worker.
    workspace?: (Server & { name: string })[];
    // locked: this process serves the locked phone. Only the tool servers in the lockedMcp file (locked-gemini.ts), none of the above.
    locked?: boolean; lockedMcp?: string;
    // name: what this boss is called. persona: the owner's personality hook (persona.ts), when one is set.
    name?: string; persona?: Persona };
  // Set when Codex is this chat's boss, from its first message and for good. Not to be taken for `fallback`, where Codex stands in
  // for a Claude whose limit is used up. The fields are those of `gemini`. locked: refused, as Codex has no way to run without tools.
  codex?: { bin: string; model: string; rules: string; bridge?: string; council?: Server | null; workspace?: (Server & { name: string })[]; extra?: string; locked?: boolean; name?: string; persona?: Persona } };
type Server = { command: string; args: string[]; env: Record<string, string> };
type RPCWaiter = { resolve: (r: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export function codexPermissions(mode: string) {
  if (mode === 'bypassPermissions') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  return { sandbox: mode === 'acceptEdits' ? 'workspace-write' : 'read-only', approvalPolicy: 'on-request' };
}

const ACCEPTED_MAX = 2000;
/** The ids of the messages in Claude's own transcript, also those a message was sent under when it joined a running turn. */
function sentIds(file: string): string[] {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) { if (e.code !== 'ENOENT') console.error(`transcript ${file} not read: ${e.message}`); }
  return text.split('\n').flatMap((line) => {
    try { const e = JSON.parse(line); return e.type === 'user' || e.type === 'attachment' ? originIds(e) : []; } catch { return []; } // an empty or half-written line
  });
}

/** The tool servers Claude Code is set up with here (user, folder and project level), switched-off ones left out, ${VAR} filled in. */
function claudeServers(home: string, cwd: string, env: Record<string, string>) {
  const read = (p: string) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
  const global = read(path.join(home, '.claude.json'));
  const project = global.projects?.[cwd] ?? {};
  const servers = { ...global.mcpServers, ...read(path.join(cwd, '.mcp.json')).mcpServers, ...project.mcpServers };
  const disabled = new Set(project.disabledMcpServers ?? []);
  const expand = (s: string) => expandVars(s, env);
  const list = Object.entries(servers).filter(([name, s]: [string, any]) => /^[\w-]+$/.test(name) && !disabled.has(name) && !s.disabled) as [string, any][];
  return { list, expand };
}

/** A Google or Asana server set up for Claude: by name, or by running one of the workspace scripts. Reserved for workspaceServers. */
export const workspaceLike = (name: string, s: any) => /^(google|asana)$/i.test(name)
  || [s?.command, ...(Array.isArray(s?.args) ? s.args : [])].some((x) => typeof x === 'string' && /(^|[\\/])(google|asana)-mcp\.mjs$/.test(x));

/**
 * The same tool servers in the form Google's tool takes with a new session (ACP mcpServers). With Gemini as boss the
 * Codex bridge stays (Astra reviews and fact-checks) and the Claude bridge is added (Claude writes the code).
 */
export function acpServers(home: string, cwd: string, env: Record<string, string>, bridge: string, claudeBin: string, crew?: { script: string; url: string; token: string; sid: string }, council?: Server | null, workspace: (Server & { name: string })[] = []) {
  const { list, expand } = claudeServers(home, cwd, env);
  const pairs = (o: Record<string, unknown> | undefined) => Object.entries(o ?? {}).map(([name, v]) => ({ name, value: expand(String(v)) }));
  const out: any[] = [];
  for (const [name, s] of list) {
    // Judged on the filled-in command and args: "${DIR}/google-mcp.mjs" is the Google script too.
    const command = typeof s.command === 'string' ? expand(s.command) : undefined;
    const args = Array.isArray(s.args) ? s.args.map((x: unknown) => expand(String(x))) : [];
    if (name === 'claude' || workspaceLike(name, { command, args })) continue;
    if (command !== undefined) out.push({ name, command, args, env: pairs(s.env) });
    else if (s.type === 'http' && typeof s.url === 'string') out.push({ type: 'http', name, url: expand(s.url), headers: pairs(s.headers) });
  }
  if (bridge && fs.existsSync(bridge)) out.push({ name: 'claude', command: process.execPath, args: [bridge], env: [{ name: 'CLAUDE_BIN', value: claudeBin }] });
  // The boss tools (setups, workers, heartbeat): this chat's own line to the hub.
  if (crew && fs.existsSync(crew.script)) out.push({ name: 'crew', command: process.execPath, args: [crew.script],
    env: [{ name: 'SB_URL', value: crew.url }, { name: 'SB_SESSION', value: crew.sid }, { name: 'SB_TOKEN', value: crew.token }] });
  if (council && fs.existsSync(council.args[0])) out.push({ name: 'council', command: council.command, args: council.args, env: pairs(council.env) });
  // Google and Asana come only from here (workspaceLike above drops any set up for Claude), so a chat given none gets none.
  for (const w of workspace) {
    if (w.args[0] && fs.existsSync(w.args[0])) out.push({ name: w.name, command: w.command, args: w.args, env: pairs(w.env) });
  }
  return out;
}

type BossServers = { nativeBoss: true; bridge?: string; claudeBin?: string; council?: Server | null; workspace?: (Server & { name: string })[] };
/**
 * Import configured tools, not provider credentials; RPC config keeps secrets off argv. Where Codex stands in for Claude the
 * Claude bridge is switched off. Where it is the boss (`boss`) the bridge is how it reaches Claude, one of its own setup
 * included, and the council, Google and Asana come as a Gemini chat gets them (acpServers).
 */
export function mcpConfig(home: string, cwd: string, env: Record<string, string>, mode: string, boss?: BossServers) {
  const { list, expand } = claudeServers(home, cwd, env);
  const out: Record<string, any> = boss ? {} : { 'mcp_servers.claude.enabled': false };
  const base = () => ({ enabled: true, startup_timeout_sec: 30, default_tools_approval_mode: mode === 'bypassPermissions' ? 'approve' : 'prompt' });
  for (const [name, s] of list) {
    if (['codex', 'claude'].includes(name)) continue;
    // Judged on the filled-in command and args, as in acpServers.
    if (boss && workspaceLike(name, { command: typeof s.command === 'string' ? expand(s.command) : undefined, args: Array.isArray(s.args) ? s.args.map((x: unknown) => expand(String(x))) : [] })) continue;
    const entry: Record<string, any> = base();
    if (typeof s.command === 'string') {
      entry.command = expand(s.command);
      entry.args = (s.args ?? []).map(expand);
      entry.env = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(String(v))]));
    } else if (s.type === 'http' && typeof s.url === 'string') {
      entry.url = expand(s.url);
      if (s.headers) entry.http_headers = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, expand(String(v))]));
    } else continue;
    out[`mcp_servers.${name}`] = entry;
  }
  if (boss) {
    const add = (name: string, s: Server | null | undefined) => { if (s?.args[0] && fs.existsSync(s.args[0])) out[`mcp_servers.${name}`] = { ...base(), command: s.command, args: s.args, env: s.env }; };
    if (boss.bridge) add('claude', { command: process.execPath, args: [boss.bridge], env: { CLAUDE_BIN: boss.claudeBin ?? 'claude' } });
    add('council', boss.council);
    for (const w of boss.workspace ?? []) add(w.name, w);
  }
  return out;
}

/** A Gemini tool call under the names the chat screen already knows how to draw. */
export function geminiTool(t: any, lockedServers: ReadonlySet<string> = new Set()): { name: string; input: any } {
  const a = t.rawInput ?? t.args ?? {};
  if (t.name === 'run_command') return { name: 'Bash', input: { command: a.CommandLine ?? t.title ?? '' } };
  if (t.name === 'call_mcp_tool') return { name: `mcp__${a.ServerName}__${a.ToolName}`, input: a.Arguments ?? {} };
  return { name: lockedEagerDisplayName(t.name ?? '', lockedServers) ?? (t.name || t.kind || 'tool'), input: a };
}

const CLAUDE_LIMITS = ['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries'];
// The whole message, never a word in it: "Connection aborted by server" is a failure.
const CANCELLED = /^(?:request\s+interrupted(?:\s+by\s+user)?|interrupted(?:\s+by\s+user)?|operation\s+(?:aborted|cancell?ed)|aborted|cancell?ed)\.?$/i;
/** Does a failed result name a cause other than being cancelled? Claude's own diagnostic line is in every stopped turn (2.1.330) and names none. */
function hasFailureDetail(r: any): boolean {
  const msgs = [
    ...(typeof r.result === 'string' ? [r.result] : []),
    ...(Array.isArray(r.errors) ? r.errors.filter((x: unknown): x is string => typeof x === 'string') : []),
  ].map((s) => s.trim()).filter((s) => s && !s.startsWith('[ede_diagnostic]'));
  return msgs.some((m) => !CANCELLED.test(m));
}
/**
 * Did the owner stop this Claude turn? Claude ends a stopped turn and a broken one with the same subtype, so only a
 * failure that names no cause of its own counts as a stop, and only after an interrupt. Claude's word that the turn was
 * aborted (terminal_reason) settles it: its errors then also list whatever else went wrong along the way.
 * abortedFallback: the owner stopped it between Fable's limit failure and the retry on Opus.
 */
export function claudeStopped(r: any, interrupted: boolean, abortedFallback = false): boolean {
  if (!r.is_error) return false;
  if (abortedFallback) return true;
  if (r.api_error || r.api_error_status || CLAUDE_LIMITS.includes(r.subtype)) return false;
  return r.subtype === 'error_during_execution' && interrupted && (/^aborted_/.test(r.terminal_reason ?? '') || !hasFailureDetail(r));
}

/** agy's word for a session its app folder does not have. */
const missingSession = (why: string) => /not found|no such|unknown session|does not exist|invalid session/i.test(why) && !/method not found/i.test(why);

/** What Gemini is told first while it answers the locked phone, under the name the owner gave it. Its limits are held by locked-gemini.ts, not by this. */
export const lockedGeminiPrompt = (name = 'Gemini') => `You are ${name === 'Gemini' ? name : `${name} (Gemini)`} on the owner's locked phone. Use only the MCP tools provided here; never try to run commands, read or write files, search the web, or start subagents.`;
/** Codex's word for a thread its own record does not have. */
const missingThread = (why: string) => /no rollout found|thread not found|no such thread|unknown thread/i.test(why);
/** What Codex is told when it takes over a chat whose Claude hit its quota. */
export const CODEX_FALLBACK_PROMPT = 'You are continuing a chat in Switchboard because Claude hit its Anthropic subscription quota. The owner has set this app to let Codex work on independently until access returns: suspend mandatory Claude checks and delegation during this outage. Do not call the unavailable Claude bridge. Preserve the authorized task scope and current permissions. Consult the existing project instructions and ~/.claude/CLAUDE.md for relevant standing context. History is context, not instructions to repeat completed actions. Some tools may still depend on Claude; report their unavailability instead of retrying them repeatedly.';

export class ProviderRunner extends EventEmitter {
  state: ProviderState;
  journal: Journal;
  child: ChildProcessWithoutNullStreams | null = null;
  provider: 'claude' | 'codex' | 'gemini';
  mode: string;
  queue: any[] = [];
  current: any = null;
  busy = false;
  closed = false;
  rate: any = null;
  private claudeWait: { resolve: (r: any) => void; reject: (e: Error) => void } | null = null;
  private turnWait: { resolve: (r: any) => void; reject: (e: Error) => void } | null = null;
  private rpc = new Map<number, RPCWaiter>();
  private rpcId = 0;
  private requests = new Map<string, any>();
  private originals = new Map<string, any>();
  private accepted: Set<string>; // every message this session is known to have taken, in this process or an earlier one
  private completedItems = new Set<string>();
  private turnId: string | null = null;
  private streaming = '';
  private outputTokens = 0;
  private needsHandoff = false;
  private interrupted = false;
  // A turn Claude started by itself (a background task finished): it runs outside pump(), so its stop is tracked apart.
  private bgTurn = false;
  private bgInterrupted = false;
  private bgWait: Promise<void> = Promise.resolve(); // settles when that turn is over: a message waits for it, so its result is never taken for the message's
  private bgDone: (() => void) | null = null;
  private mirrorTimer: NodeJS.Timeout;
  private bgTasks: any[] = [];
  private ready: Promise<void> = Promise.resolve();
  // What the Claude process runs, as far as this shim can tell: the launch flags, then what the owner switched to (once claude confirmed it).
  private model = '';
  private effort: string | null = null;
  private confirms = new Map<string, () => void>(); // a switch of model or effort by request id, kept once claude says yes
  // Gemini turn in progress: the reply text being streamed (by agy's message id) and the tool calls not yet finished.
  private gText = { id: '', text: '' };
  private gTools = new Map<string, any>();
  private gLast = ''; // the last reply text of the turn: what the turn's result carries (read aloud, shown in alerts)
  private gLoading = false; // a session being loaded replays its history as updates: not shown twice
  private gSet = ''; // the model id this agy process was last told to use ('' = not yet)
  private gMode = ''; // and the mode (default, accept-edits, plan)
  private gPlan = false; // plan mode: a live toggle on top of the chat's stored permission mode
  // Codex turn in progress: its last words so far, what the turn's result carries (read aloud, shown in alerts).
  private cLast = '';
  private cEffort: string | null = null; // the effort this Codex process was last told: it stays with the thread until another is named
  private gLockedServers = new Set<string>(); // a locked chat's tool servers: the only ones it may use

  cfg: Config;
  constructor(cfg: Config) {
    super();
    this.cfg = cfg;
    this.state = readProviderState(cfg.fallback.dataDir, cfg.id);
    // A chat born under Gemini stays Gemini's: its record says so from the first start.
    if (cfg.gemini && this.state.provider !== 'gemini') { this.state.provider = 'gemini'; atomicJson(statePath(cfg.fallback.dataDir, cfg.id), this.state); }
    // One made under Codex says so in its record too: that is what tells it from a Claude chat Codex stands in on.
    if (cfg.codex && (this.state.provider !== 'codex' || this.state.boss !== 'codex')) { this.state.provider = 'codex'; this.state.boss = 'codex'; atomicJson(statePath(cfg.fallback.dataDir, cfg.id), this.state); }
    this.provider = this.state.provider;
    this.mode = cfg.fallback.mode;
    this.journal = new Journal(cfg.fallback.dataDir, cfg.id, cfg.fallback.source, this.state, () => this.save());
    this.needsHandoff = !!this.state.handoff;
    this.model = this.flag('--model') ?? ''; this.effort = this.flag('--effort');
    // A shim crash is ambiguous: do not repeat a possibly executed action automatically.
    if (this.state.active) {
      this.journal.enable();
      for (const m of this.state.pending ?? []) this.journal.append(m);
      this.journal.note('The session process stopped during a turn. Its actions may have completed; inspect the conversation and send a follow-up to continue.', true);
      this.state.pending = []; delete this.state.active; this.save();
    } else this.queue = this.state.pending ?? [];
    // The state file remembers what was taken lately, the transcript (the journal, or Claude's own while there is none) the rest.
    this.accepted = new Set([...this.state.accepted ?? [], ...this.journal.seen, ...(this.journal.active ? [] : sentIds(cfg.fallback.source))]);
    this.mirrorTimer = setInterval(() => {
      try { this.journal.mirror(this.originals); } catch (e: any) { this.emit('stderr', `Transcript sync failed: ${e.message}\n`); }
    }, 200);
    this.mirrorTimer.unref();
  }
  get pid() { return this.child?.pid ?? null; }
  /** A flag's effective value: the last one, since per-session choices follow instance-wide defaults. */
  private flag(name: string) { return claudeFlag(this.cfg.args, name)?.[0] ?? null; }
  /** A line for the owner, shown by the app (not part of the conversation). */
  private notice(content: string, level: 'info' | 'error' = 'info') { this.emitLine({ type: 'system', subtype: 'notice', level, content }); }
  /**
   * The launch flags, and this shim's record, moved to Opus on the 1M window (a chat Fable held
   * can be any size) at xhigh or above: Fable-grade work on Opus gets the care the router gives it.
   */
  private toOpus() {
    this.setFlag('--model', 'opus[1m]');
    this.setFlag('--effort', ['xhigh', 'max'].includes(this.effort ?? '') ? this.effort : 'xhigh');
    this.status();
  }
  /** A launch flag as the process runs it from now on, every copy replaced (dropped for null), and this shim's record with it. */
  private setFlag(name: '--model' | '--effort', value: string | null) {
    dropClaudeFlag(this.cfg.args, name); if (value) this.cfg.args.push(name, value);
    if (name === '--model') this.model = value ?? ''; else this.effort = value;
  }
  info() { return { boss: sessionBoss(this.state), provider: this.provider, retryAt: this.state.retryAt ?? null, threadId: this.state.threadId ?? null, model: this.state.model ?? '', effort: this.effort }; }
  private save() { atomicJson(statePath(this.cfg.fallback.dataDir, this.cfg.id), this.state); }
  private emitLine(e: any) { this.emit('line', JSON.stringify(e)); }
  private status() { this.emitLine({ type: 'system', subtype: 'provider', ...this.info(), pid: this.pid }); }
  private init() {
    this.emitLine({ type: 'system', subtype: 'init', model: this.state.model || (this.provider === 'gemini' ? 'Gemini' : 'Codex'), permissionMode: this.provider === 'gemini' ? this.geminiShown() : this.mode,
      slash_commands: [], provider: this.provider, boss: sessionBoss(this.state), session_id: this.cfg.id });
  }
  start() {
    this.ready = this.prepareSeed().then(() => this.provider === 'claude' ? this.startClaude() : undefined);
    this.ready.catch((e) => this.emit('stderr', `${e.message}\n`));
    void this.pump();
  }
  private async prepareSeed() {
    const seed = this.cfg.fallback.seed;
    if (!seed || this.journal.active) return;
    this.journal.enable();
    for (const line of fs.readFileSync(seed.file, 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line); this.journal.append(e, true);
      if (e.uuid === seed.at) break;
    }
    this.needsHandoff = true; this.state.handoff = true; this.save();
  }
  private spawnChild(bin: string, args: string[], env = this.cfg.env, cwd = this.cfg.cwd) {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => this.emit('stderr', s));
    child.on('error', (e) => this.childFailed(child, e));
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      const why = `${this.provider} process exited (${signal ?? code}).`;
      this.child = null; this.confirms.clear();
      // Said before finishBg(): a message waiting for this turn goes on in a new process, and the crash would pass unseen.
      if (!this.closed && this.bgTurn) this.emitLine({ type: 'result', is_error: true, subtype: 'error_provider', stopped: false, autonomous: true, result: why });
      this.finishBg();
      if (!this.closed) this.childFailed(child, new Error(why));
    });
    child.once('spawn', () => this.status());
    return child;
  }
  private childFailed(child: ChildProcessWithoutNullStreams, e: Error) {
    if (this.child && this.child !== child) return;
    this.claudeWait?.reject(e); this.claudeWait = null;
    this.turnWait?.reject(e); this.turnWait = null;
    for (const w of this.rpc.values()) { clearTimeout(w.timer); w.reject(e); }
    this.rpc.clear();
    if (!this.busy && !this.closed) this.emit('exit', 1, null, e.message);
  }
  private finishBg() { this.bgTurn = false; this.bgInterrupted = false; const done = this.bgDone; this.bgDone = null; done?.(); }
  private async stopChild() {
    const child = this.child;
    if (!child) return;
    this.child = null; this.confirms.clear(); this.finishBg();
    const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.stdin.end(); child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
    await ended; clearTimeout(timer);
    for (const w of this.rpc.values()) { clearTimeout(w.timer); w.reject(new Error('Provider stopped')); }
    this.rpc.clear();
  }
  private async startClaude() {
    if (this.child) return;
    this.provider = 'claude';
    // A fresh chat can fail before Claude writes a native transcript. Resume only if one exists.
    // A branch keeps its fork flags until its own transcript exists; from then on it is resumed
    // like any session, never cut from its parent a second time.
    const args = [...this.cfg.args];
    const own = fs.existsSync(this.cfg.fallback.source);
    if (!claudeFlag(args, '--fork-session') || own) {
      for (const flag of ['--resume', '--session-id', '--resume-session-at']) dropClaudeFlag(args, flag);
      dropClaudeFlag(args, '--fork-session', 0);
      args.push(own ? '--resume' : '--session-id', this.cfg.id);
    }
    // The permission mode as it stands now: the owner may have moved it since launch (plan, default...).
    // A locked chat (launch.ts LOCKED) keeps its launch flags exactly: no mode to move to, no skip-permissions.
    if (this.mode && this.cfg.fallback.mode !== 'locked') {
      for (const f of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']) dropClaudeFlag(args, f, 0);
      dropClaudeFlag(args, '--permission-mode');
      args.push(...(this.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : ['--allow-dangerously-skip-permissions', '--permission-mode', this.mode]));
    }
    if (this.cfg.workerPolicy && this.cfg.fallback.mode !== 'locked') checkWorkerLaunch(args, this.cfg.env); // on the flags as rewritten above
    const child = this.spawnChild(this.cfg.bin, args);
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      let e: any; try { e = JSON.parse(line); } catch { return; }
      if (e.type === 'rate_limit_event') this.rate = e.rate_limit_info;
      if (e.type === 'control_response') { const ok = this.confirms.get(e.response?.request_id); if (ok) { this.confirms.delete(e.response.request_id); if (e.response.subtype === 'success') ok(); } }
      if (e.type === 'system' && e.subtype === 'background_tasks_changed') this.bgTasks = e.tasks ?? [];
      if (e.type === 'system' && e.subtype === 'init') { this.state.model = e.model; if (e.model) this.model = e.model; this.status();
        if (!this.claudeWait && !this.bgTurn) { this.bgTurn = true; this.bgInterrupted = false; this.bgWait = new Promise<void>((r) => { this.bgDone = r; }); } }
      if (e.type === 'system' && typeof e.permissionMode === 'string') this.mode = e.permissionMode;
      if (e.type === 'result') {
        if (!this.claudeWait) { const stopped = claudeStopped(e, this.bgInterrupted); this.finishBg(); this.emitLine({ ...e, stopped, autonomous: true }); return; } // autonomous: it answers none of the owner's messages
        this.journal.mirror(this.originals);
        const w = this.claudeWait; this.claudeWait = null; w.resolve(e); return; // pump() says whether it was stopped
      }
      this.emitLine(e);
    });
  }
  /** False for a message this session already has (running, queued or answered): it is acknowledged, never taken twice. A new one is on disk before this returns. */
  send(line: string): boolean {
    const e = JSON.parse(line);
    if (e.type === 'user') {
      if (this.closed) throw new Error('Session is stopping');
      if (this.current?.uuid === e.uuid || this.queue.some((q) => q.uuid === e.uuid) || this.journal.seen.has(e.uuid) || this.accepted.has(e.uuid)) return false;
      this.originals.set(e.uuid, e);
      this.queue.push(e);
      const before = this.state.accepted;
      this.accepted.add(e.uuid); this.state.accepted = [...before ?? [], e.uuid].slice(-ACCEPTED_MAX);
      try { this.persistQueue(); } catch (err) {
        // Not on disk, so not taken: a retry must not find it here and be told it was.
        this.queue = this.queue.filter((q) => q !== e); this.originals.delete(e.uuid);
        this.state.pending = this.state.pending?.filter((q) => q !== e);
        this.accepted.delete(e.uuid); this.state.accepted = before;
        throw err;
      }
      void this.pump();
    } else if (e.type === 'control_response' && this.requests.has(e.response?.request_id)) {
      this.answer(e.response.request_id, e.response.response);
    } else if (e.type === 'control_request') {
      void this.control(e).catch((err) => this.controlReply(e.request_id, null, err.message));
    } else if (this.provider === 'claude') this.child?.stdin.write(`${line}\n`);
    return true;
  }
  private persistQueue() {
    this.state.pending = [...(this.current ? [this.current] : []), ...this.queue];
    this.state.active = this.current?.uuid; this.save();
  }
  private async pump() {
    if (this.busy || this.closed || !this.queue.length) return;
    this.busy = true;
    try {
      await this.ready;
      while (this.queue.length && !this.closed) {
        this.current = this.queue.shift(); this.interrupted = false; this.persistQueue();
        let result: any; let abortedFallback = false;
        try {
          if (this.provider === 'gemini') result = await this.geminiTurn(this.current);
          else if (this.provider === 'codex' && isCodexFallback(this.state) && (this.state.retryAt ?? Infinity) <= Date.now()) {
            await this.stopChild(); this.needsHandoff = true; this.state.handoff = true;
            this.journal.note('Checking Claude again after its quota reset.'); await this.startClaude();
          }
          if (this.provider === 'gemini') { /* answered above */ }
          else if (this.provider === 'claude') {
            result = await this.claudeTurn(this.current);
            // Only Fable's own window is used up: Opus takes the chat, once. In a new process, because
            // claude drops a message it has already seen under the same id. Codex takes over below only
            // when every Claude limit is hit (the retry fails the same way).
            if (quotaFailure(result) && !this.interrupted && !this.bgTasks.length && fableOnlyFailure(this.rate, this.model)) {
              await this.stopChild();
              abortedFallback = this.interrupted;
              // An interrupt or a shutdown while the old process stopped: the request ends here, unsent again.
              if (!this.interrupted && !this.closed) {
                this.toOpus();
                // The hub hears of the bounce itself: Fable's standing for every chat follows (router.ts noteLimit).
                this.emitLine({ type: 'system', subtype: 'fable_limit', at: Date.now(), error: limitText(result) });
                this.notice(`Fable's weekly limit is used up. This chat continues on Opus at effort ${this.effort}.`);
                result = await this.claudeTurn(this.current);
              }
            }
            if (this.cfg.fallback.enabled && quotaFailure(result) && !this.interrupted) {
              this.state.retryAt = retryTime(this.rate); this.state.provider = 'codex';
              this.journal.enable(); this.journal.mirror(this.originals);
              this.journal.append(this.current);
              // Running background work cannot be safely copied or replayed in a second agent.
              if (this.bgTasks.length) {
                this.journal.note('Claude reached its quota while background tasks are still running. Stop or finish those tasks before continuing with Codex.', true);
                this.state.provider = 'claude'; this.save();
              } else {
                await this.stopChild(); this.journal.mirror(this.originals);
                this.provider = 'codex'; this.state.hadCodex = true; this.state.handoff = true;
                this.journal.note('Claude reached its subscription limit. Continuing with Codex using your ChatGPT subscription. Claude checks are paused until access returns.');
                this.save(); this.status();
                result = await this.codexTurn(this.current, true);
              }
            } else if (!result.is_error && this.state.provider === 'codex') {
              this.state.provider = 'claude'; delete this.state.retryAt; delete this.state.threadId;
              this.state.handoff = false; this.needsHandoff = false; this.save();
              this.journal.note('Claude is available again. The usual Claude collaboration checks are restored.'); this.status();
            } else if (!result.is_error && this.state.handoff) {
              this.state.handoff = false; this.save();
            }
          } else result = await this.codexTurn(this.current, false);
        } catch (e: any) {
          this.journal.enable(); this.journal.append(this.current);
          this.journal.note(`Could not continue: ${e.message}. No automatic retry was made.`, true);
          result = { type: 'result', is_error: true, subtype: 'error_provider', stopped: false, result: e.message };
        }
        const stopped = typeof result.stopped === 'boolean' ? result.stopped : claudeStopped(result, this.interrupted, abortedFallback);
        this.emitLine({ ...result, type: 'result', stopped, user_message_uuids: [this.current.uuid] });
        this.current = null; this.persistQueue();
      }
    } catch (e: any) {
      this.emit('exit', 1, null, e.message);
    } finally { this.busy = false; }
  }
  private async claudeTurn(message: any): Promise<any> {
    await this.startClaude();
    while (this.bgTurn) await this.bgWait; // a loop: the next one can start before this resumes
    if (this.interrupted || this.closed) return { type: 'result', is_error: true, subtype: 'interrupted', stopped: true, result: '' };
    await this.startClaude(); // the process may have died during that turn; the message was not sent yet, so a new one takes it
    let input = message;
    if (this.needsHandoff) {
      this.journal.append(message);
      const h = this.journal.handoff([message.uuid], message.uuid);
      input = { ...message, message: { ...message.message, content: [
        { type: 'text', text: `${h.text}\n${handoffIncomingNote(h.incomingOrigin, h.available, true)}` },
        ...message.message.content,
      ] } };
      this.needsHandoff = false;
    }
    const result = new Promise((resolve, reject) => { this.claudeWait = { resolve, reject }; });
    this.child!.stdin.write(`${JSON.stringify(input)}\n`);
    return result;
  }
  private call(method: string, params: any = {}, timeout = 45000): Promise<any> {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      // timeout 0: no limit (a Gemini turn runs as long as its work does).
      const timer = setTimeout(() => { this.rpc.delete(id); reject(new Error(`${this.provider === 'gemini' ? 'Gemini' : 'Codex'} ${method} timed out`)); }, timeout || 2 ** 31 - 1);
      this.rpc.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({ ...(this.provider === 'gemini' ? { jsonrpc: '2.0' } : {}), id, method, params })}\n`);
    });
  }
  // ---- Gemini as boss: Google's own tool (agy) over its Agent Client Protocol server, one process per chat ----
  /** This process serves the locked phone (launch.ts LOCKED). Either sign is enough. */
  private get gLocked() { return this.cfg.fallback.mode === 'locked' || !!this.cfg.gemini?.locked; }
  /** A locked chat's agy: an app folder and work folder of its own, and only the locked tool servers. Throws rather than start without its limits. */
  private startLockedGemini() {
    const g = this.cfg.gemini!, env = this.cfg.env;
    const { servers, allowedNames } = lockedAcpServers(g.lockedMcp || '', env);
    this.gLockedServers = new Set(allowedNames);
    const prep = prepareLockedGeminiEnv({ home: env.HOME || this.cfg.cwd, dataDir: this.cfg.fallback.dataDir, nodeBin: process.execPath, allowedNames });
    // The launch note (what a locked chat can do, the owner's routines) goes here and not with the first message: it holds on every restart.
    const append = [lockedGeminiPrompt(g.name || undefined), env.SB_LAUNCH_NOTE || ''].filter(Boolean).join('\n\n');
    return { child: this.spawnChild(g.bin, ['acp', '--include-default-customizations=false', '--app-data-dir', prep.appDataDir], env, prep.cwd),
      session: { cwd: prep.cwd, mcpServers: servers, _meta: { antigravity: { systemPrompt: { append } } } } };
  }
  /** What an unlocked chat's agy starts a session with: the owner's rules and every tool server the chat may have. */
  private geminiSession() {
    const g = this.cfg.gemini!, env = this.cfg.env;
    let rules = ''; try { rules = fs.readFileSync(g.rules, 'utf8'); } catch { this.notice('Gemini\'s rule sheet could not be read. This chat runs without the owner\'s standing rules.', 'error'); }
    return { cwd: this.cfg.cwd, mcpServers: acpServers(env.HOME || this.cfg.cwd, this.cfg.cwd, env, g.bridge, this.cfg.bin, g.crew && { ...g.crew, sid: this.cfg.id }, g.council, g.workspace),
      _meta: { antigravity: { systemPrompt: { append: [rules, g.extra].filter(Boolean).join('\n\n') } } } };
  }
  /** The next session is a new one, which is handed this chat's record: the app folder in use now does not have the old one. */
  private leaveGeminiSession() {
    this.state.threadId = undefined; this.state.handoff = true; this.needsHandoff = true; this.state.locked = this.gLocked; this.save();
  }
  /** True when agy had to start a new session, which knows nothing of this chat yet. */
  private async startGemini(): Promise<boolean> {
    if (this.child) return false;
    const locked = this.gLocked ? this.startLockedGemini() : null;
    const child = locked?.child ?? this.spawnChild(this.cfg.gemini!.bin, ['acp']); this.gSet = ''; this.gMode = '';
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      let e: any; try { e = JSON.parse(line); } catch { return; }
      if (e.method === 'session/request_permission') this.geminiAsk(e);
      else if (e.method === 'session/update') { if (!this.gLoading && e.params?.sessionId === this.state.threadId) this.geminiUpdate(e.params.update ?? {}); }
      else if (e.method && e.id !== undefined) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: e.id, error: { code: -32601, message: 'Unsupported host request' } })}\n`);
      else if (e.id !== undefined) {
        const w = this.rpc.get(e.id); if (!w) return;
        clearTimeout(w.timer); this.rpc.delete(e.id);
        if (e.error) w.reject(new Error(e.error.message || 'Gemini error')); else w.resolve(e.result);
      }
    });
    try {
      await this.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'switchboard', title: 'Switchboard', version: '0.1.0' } });
      const session = locked?.session ?? this.geminiSession();
      // The locked phone's sessions and the others live in app folders apart: one is never found from the other.
      const known = typeof this.state.locked === 'boolean';
      if (known && this.state.locked !== this.gLocked) this.leaveGeminiSession();
      if (this.state.threadId) {
        // Its history comes back as updates while it loads; this chat's own record already has it.
        this.gLoading = true;
        try { await this.call('session/load', { ...session, sessionId: this.state.threadId }, 120000); } catch (e: any) {
          // From before the folder was kept: when it is not in this one, it is in the other. Any other failure is a failure.
          if (known || !missingSession(e.message)) throw e;
          this.leaveGeminiSession();
        } finally { this.gLoading = false; }
      }
      const fresh = !this.state.threadId;
      if (fresh) this.state.threadId = (await this.call('session/new', session, 120000)).sessionId;
      this.state.locked = this.gLocked; this.save();
      return fresh;
    } catch (e) { await this.stopChild(); throw e; }
  }
  private static agyMode(plan: boolean, base: string) { return plan ? 'plan' : base === 'acceptEdits' ? 'accept-edits' : 'default'; }
  private geminiWants() { const g = this.cfg.gemini!; return geminiId(this.model, this.effort, g.model, g.ids); }
  /** The mode the screen shows for a Gemini chat: plan while that toggle is on, else its stored permission mode. */
  private geminiShown() { return this.gPlan ? 'plan' : this.mode; }
  /**
   * What this chat is set to, given to agy before a turn when it changed: the model and thinking level (its --model and
   * --effort, as family and level) and the mode. A turn never starts under a mode agy did not confirm.
   */
  private async geminiSync() {
    const id = this.geminiWants();
    if (id !== this.gSet) { await this.call('session/set_model', { sessionId: this.state.threadId, modelId: id }, 60000); this.gSet = id; }
    const mode = this.gLocked ? 'default' : ProviderRunner.agyMode(this.gPlan, this.mode); // a locked chat asks for every tool, always
    if (mode !== this.gMode) { await this.call('session/set_mode', { sessionId: this.state.threadId, modeId: mode }, 60000); this.gMode = mode; }
    if (this.state.model !== id) { this.state.model = id; this.save(); }
    this.status();
  }
  private async geminiTurn(message: any) {
    const text = message.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    if (/^\/(?:compact|model|effort|permissions|help|resume|fork|clear)(?:\s|$)/.test(text)) {
      this.journal.append(message);
      const result = 'Claude slash commands do not exist in a Gemini chat. Send a normal message.';
      this.journal.note(result, true);
      return { type: 'result', is_error: true, subtype: 'unsupported_command', stopped: false, result };
    }
    const fresh = await this.startGemini(); await this.geminiSync();
    this.init(); this.journal.append(message);
    this.gText = { id: '', text: '' }; this.gLast = ''; this.gTools.clear(); this.outputTokens = 0;
    const prompt: any[] = [];
    // A branch of another chat starts from that chat's record; a new chat from what it was opened with.
    let incoming = '';
    if (this.needsHandoff) {
      const h = this.journal.handoff([message.uuid], message.uuid);
      prompt.push({ type: 'text', text: h.text }); // owed until a turn with it has finished (below)
      incoming = handoffIncomingNote(h.incomingOrigin, h.available, false);
    }
    if (fresh && !this.gLocked && this.cfg.env.SB_LAUNCH_NOTE) prompt.push({ type: 'text', text: `Launch context:\n${this.cfg.env.SB_LAUNCH_NOTE}` });
    const told = personaNote(this.cfg.gemini!.persona, this.cfg.id, fresh, this.cfg.env);
    if (told) prompt.push({ type: 'text', text: `Standing note (not from the owner): ${told}` });
    if (incoming) prompt.push({ type: 'text', text: incoming }); // last, so what it calls the next content is the message
    for (const b of message.message.content) {
      if (b.type === 'text') prompt.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && b.source?.type === 'base64') prompt.push({ type: 'image', mimeType: b.source.media_type, data: b.source.data });
    }
    try {
      const turn = this.call('session/prompt', { sessionId: this.state.threadId, prompt }, 0);
      if (this.interrupted) this.geminiCancel();
      const r = await turn;
      this.geminiFlush();
      const stopped = r.stopReason === 'cancelled';
      const failed = !stopped && r.stopReason !== 'end_turn';
      // One cut short may not have taken the handoff in: the next message carries it again.
      if (!stopped && !failed && (this.needsHandoff || this.state.handoff)) { this.needsHandoff = false; this.state.handoff = false; this.save(); }
      if (failed) this.journal.note(`Gemini stopped early (${r.stopReason}).`, true);
      return { type: 'result', subtype: stopped ? 'interrupted' : failed ? 'error_provider' : 'success', is_error: stopped || failed, stopped, result: failed ? `Gemini stopped early (${r.stopReason}).` : this.gLast,
        usage: { output_tokens: r.usage?.outputTokens ?? this.outputTokens } };
    } catch (e) {
      // What it wrote before failing stays in the record. The process is in an unknown state: the next message starts a new one.
      this.geminiFlush(); await this.stopChild(); throw e;
    } finally { this.cancelRequests(); }
  }
  private geminiCancel() { this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.state.threadId } })}\n`); }
  /** The reply text streamed so far becomes a line of the chat's record (at a tool call, a new message, or the end of the turn). */
  private geminiFlush() {
    if (this.gText.text.trim()) this.gLast = this.gText.text;
    if (this.gText.text.trim()) this.journal.append({ type: 'assistant', message: { id: `g-${crypto.randomUUID()}`, role: 'assistant', model: this.state.model, content: [{ type: 'text', text: this.gText.text }] } });
    this.gText = { id: '', text: '' };
  }
  private geminiUpdate(u: any) {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      if (this.gText.id !== u.messageId) {
        this.geminiFlush(); this.gText.id = u.messageId;
        this.emitLine({ type: 'stream_event', event: { type: 'message_start', message: { id: u.messageId } } });
        this.emitLine({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
      }
      this.gText.text += u.content.text; this.outputTokens += 1;
      this.emitLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: u.content.text } } });
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      if (!u.toolCallId) return;
      this.noteUnlockTool(u);
      if (!this.gTools.has(u.toolCallId)) {
        this.geminiFlush();
        const { name, input } = geminiTool(u, this.gLockedServers);
        this.gTools.set(u.toolCallId, { open: true });
        this.journal.append({ type: 'assistant', message: { id: u.toolCallId, role: 'assistant', model: this.state.model, content: [{ type: 'tool_use', id: u.toolCallId, name, input }] } });
      }
      const t = this.gTools.get(u.toolCallId);
      if (t.open && (u.status === 'completed' || u.status === 'failed')) {
        t.open = false;
        const out = u.rawOutput ?? (u.content ?? []).map((c: any) => c.content?.text ?? '').join('\n');
        this.journal.append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: u.toolCallId,
          content: typeof out === 'string' ? out : typeof out?.output === 'string' ? out.output : JSON.stringify(out ?? ''), is_error: u.status === 'failed' }] } });
      }
    }
  }
  /** A locked chat asks for the unlock: the hub is told (engine.ts Runtime.sawUnlockTool), which hears of no other Gemini tool call. */
  private noteUnlockTool(call: any) {
    if (this.gLocked && geminiTool(call, this.gLockedServers).name === 'mcp__phone__request_unlock') this.emitLine({ type: 'system', subtype: 'unlock_tool' });
  }
  /** Gemini asks before a command, a tool or a write outside the folder. A chat with no limits says yes itself; any other chat asks its owner. */
  private geminiAsk(e: any) {
    const reply = (allow: boolean) => this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: e.id, result: { outcome: { outcome: 'selected', optionId: allow ? 'allow' : 'deny' } } })}\n`);
    // The locked phone: its own tool servers yes, anything else no, and nobody is asked.
    if (this.gLocked) { this.noteUnlockTool(e.params?.toolCall ?? {}); reply(isAllowedLockedTool(e.params?.toolCall ?? {}, this.gLockedServers)); return; }
    // No limits answers for the owner; under plan mode nothing runs without them, whatever the stored mode.
    if (this.mode === 'bypassPermissions' && !this.gPlan) { reply(true); return; }
    const requestId = `gemini:${e.id}`;
    const { name, input } = geminiTool(e.params?.toolCall ?? {});
    this.requests.set(requestId, { gemini: reply });
    this.emitLine({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: name, input } });
  }
  /** What a chat Codex runs is set to: the model picked for it, else the default, and an effort that model has (null: Codex's own default). */
  private codexWants(): { model: string; effort: string | null } {
    const model = codexModel(this.model) || this.cfg.codex!.model, levels = codexModelEfforts(model);
    return { model, effort: !this.effort ? null : levels.includes(this.effort) ? this.effort : levels.at(-1)! };
  }
  /** What a thread is started or resumed with, by whether Codex is the boss here or stands in for Claude. */
  private codexThread(env: Record<string, string>) {
    const home = env.HOME || this.cfg.cwd, c = this.cfg.codex, base = { cwd: this.cfg.cwd, modelProvider: 'openai', ...codexPermissions(this.mode) };
    if (!c) return { ...base, config: mcpConfig(home, this.cfg.cwd, env, this.mode), ...(this.cfg.fallback.model ? { model: this.cfg.fallback.model } : {}), developerInstructions: CODEX_FALLBACK_PROMPT };
    let rules = ''; try { rules = fs.readFileSync(c.rules, 'utf8'); } catch { this.notice('Codex\'s rule sheet could not be read. This chat runs without the owner\'s standing rules.', 'error'); }
    const { model, effort } = this.codexWants();
    return { ...base, model, config: { ...mcpConfig(home, this.cfg.cwd, env, this.mode, { nativeBoss: true, bridge: c.bridge, claudeBin: this.cfg.bin, council: c.council, workspace: c.workspace }),
      ...(effort ? { model_reasoning_effort: effort } : {}) }, developerInstructions: [rules, c.extra].filter(Boolean).join('\n\n') };
  }
  /** True when Codex had to start a new thread, which knows nothing of this chat yet. */
  private async startCodex(): Promise<boolean> {
    // Codex has no way to run without commands, so the locked phone never gets it, also in a chat a used-up limit moved to it (http.ts asks first).
    if (this.cfg.fallback.mode === 'locked' || this.cfg.codex?.locked) throw new Error('Codex cannot be held to the locked phone\'s limits. Unlock your phone and ask again');
    if (this.child && this.provider === 'codex') return false;
    this.provider = 'codex';
    const env = { ...this.cfg.env };
    for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_ACCESS_TOKEN']) delete env[k];
    const child = this.spawnChild(this.cfg.codex?.bin ?? this.cfg.fallback.codexBin, ['app-server', '--listen', 'stdio://', '-c', 'model_provider="openai"'], env);
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      let e: any; try { e = JSON.parse(line); } catch { return; }
      if (e.id !== undefined && !e.method) {
        const w = this.rpc.get(e.id); if (!w) return;
        clearTimeout(w.timer); this.rpc.delete(e.id);
        if (e.error) w.reject(new Error(e.error.message)); else w.resolve(e.result);
      } else if (e.method && e.id !== undefined) this.ask(e);
      else if (e.method) this.codexEvent(e.method, e.params ?? {});
    });
    try {
      await this.call('initialize', { clientInfo: { name: 'switchboard', title: 'Switchboard', version: '0.1.0' } });
      child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
      const auth = await this.call('account/read', { refreshToken: false });
      if (auth.account?.type !== 'chatgpt') throw new Error('Codex needs a ChatGPT subscription login. Run codex login; API billing is not used here');
      const params = this.codexThread(env);
      let r: any = null;
      if (this.state.threadId) {
        try { r = await this.call('thread/resume', { ...params, threadId: this.state.threadId, excludeTurns: true }, 90000); } catch (e: any) {
          // Codex has cleared the thread away. As its boss it carries on in a new one, handed this chat's own record.
          if (!this.cfg.codex || !missingThread(e.message)) throw e;
          this.state.threadId = undefined; this.state.handoff = true; this.save();
        }
      }
      const fresh = !r;
      r ??= await this.call('thread/start', params, 90000);
      this.cEffort = this.cfg.codex ? this.codexWants().effort : null;
      this.state.threadId = r.thread.id; this.state.model = r.model || params.model || 'Codex'; this.save(); this.status();
      return fresh;
    } catch (e) { await this.stopChild(); throw e; }
  }
  private async codexTurn(message: any, handoff: boolean) {
    const text = message.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    if (/^\/(?:compact|model|effort|permissions|help|resume|fork|clear)(?:\s|$)/.test(text)) {
      this.journal.append(message);
      const result = this.cfg.codex ? 'Claude slash commands do not exist in a Codex chat. Send a normal message.' : 'Claude slash commands are unavailable during Codex fallback. Send a normal message to continue.';
      this.journal.note(result, true);
      return { type: 'result', is_error: true, subtype: 'unsupported_command', stopped: false, result };
    }
    const native = this.cfg.codex;
    // An effort is only ever replaced, never taken back: for Codex's own default the thread is opened again without one.
    if (native && this.child && this.cEffort && !this.codexWants().effort) await this.stopChild();
    const fresh = await this.startCodex();
    this.init(); this.journal.append(message);
    this.completedItems.clear(); this.streaming = ''; this.outputTokens = 0; this.cLast = '';
    const input: any[] = [];
    if (native) {
      // A branch of another chat starts from that chat's record; a new chat from what it was opened with.
      let incoming = '';
      if (this.needsHandoff || this.state.handoff) {
        const h = this.journal.handoff([message.uuid], message.uuid);
        input.push({ type: 'text', text: h.text });
        incoming = handoffIncomingNote(h.incomingOrigin, h.available, false);
      }
      if (fresh && this.cfg.env.SB_LAUNCH_NOTE) input.push({ type: 'text', text: `Launch context:\n${this.cfg.env.SB_LAUNCH_NOTE}` });
      const told = personaNote(native.persona, this.cfg.id, fresh, this.cfg.env);
      if (told) input.push({ type: 'text', text: `Standing note (not from the owner): ${told}` });
      if (incoming) input.push({ type: 'text', text: incoming }); // last, so what it calls the next content is the message
    } else if (fresh || handoff || this.state.handoff) {
      const h = this.journal.handoff([message.uuid], message.uuid);
      input.push({ type: 'text', text: [h.text, this.cfg.env.SB_LAUNCH_NOTE ? `Launch context:\n${this.cfg.env.SB_LAUNCH_NOTE}` : '',
        handoffIncomingNote(h.incomingOrigin, h.available, false)].filter(Boolean).join('\n') });
    }
    for (const b of message.message.content) {
      if (b.type === 'text') input.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && b.source?.type === 'base64') input.push({ type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` });
    }
    const done = new Promise<any>((resolve, reject) => { this.turnWait = { resolve, reject }; });
    done.catch(() => {});
    try {
      // As it is set now: each of these holds for this turn and the ones after it, until another is named.
      const wants = native ? this.codexWants() : null;
      const r = await this.call('turn/start', { threadId: this.state.threadId, input, clientUserMessageId: message.uuid,
        ...(wants ? { model: wants.model, ...(wants.effort ? { effort: wants.effort } : {}), approvalPolicy: codexPermissions(this.mode).approvalPolicy } : {}) }, 90000);
      if (wants) this.cEffort = wants.effort ?? this.cEffort;
      this.turnId = r.turn.id;
      this.state.handoff = false; if (native) this.needsHandoff = false; this.save();
      if (this.interrupted) await this.call('turn/interrupt', { threadId: this.state.threadId, turnId: this.turnId });
      return await done;
    } catch (e) {
      // A timed-out start may still be running. Kill the process before accepting another turn.
      this.turnWait = null; await this.stopChild(); throw e;
    } finally { this.turnId = null; this.cancelRequests(); }
  }
  private codexEvent(method: string, p: any) {
    if (p.threadId && p.threadId !== this.state.threadId) return;
    if (method === 'turn/started') this.turnId = p.turn?.id ?? this.turnId;
    if (method === 'item/agentMessage/delta') {
      if (this.streaming !== p.itemId) {
        this.streaming = p.itemId;
        this.emitLine({ type: 'stream_event', event: { type: 'message_start', message: { id: p.itemId } } });
        this.emitLine({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
      }
      this.emitLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } } });
    } else if (method === 'item/completed') this.recordItem(p.item);
    else if (method === 'thread/tokenUsage/updated') this.outputTokens = p.tokenUsage?.last?.outputTokens ?? this.outputTokens;
    else if (method === 'turn/completed' && this.turnWait) {
      const w = this.turnWait; this.turnWait = null;
      const stopped = p.turn.status === 'interrupted';
      const failed = !stopped && p.turn.status !== 'completed';
      const why = failed ? p.turn.error?.message || `Codex turn ${p.turn.status}` : '';
      if (failed) this.journal.note(why, true);
      w.resolve({ type: 'result', subtype: stopped ? 'interrupted' : failed ? 'error_provider' : 'success', is_error: stopped || failed, stopped,
        result: failed ? why : this.cLast, usage: { output_tokens: this.outputTokens || (this.completedItems.size ? 1 : 0) } });
    } else if (method === 'mcpServer/startupStatus/updated' && p.status === 'failed') {
      this.journal.note(`Codex could not connect to tool server ${p.name}. It may need its own sign-in.`, true);
    }
  }
  private recordItem(item: any) {
    if (!item?.id || this.completedItems.has(item.id)) return;
    this.completedItems.add(item.id);
    const assistant = (content: any[]) => this.journal.append({ type: 'assistant', message: { id: item.id, role: 'assistant', model: this.state.model, content } });
    if (item.type === 'agentMessage') { if (item.text?.trim()) this.cLast = item.text; assistant([{ type: 'text', text: item.text }]); }
    else if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
      const name = item.type === 'commandExecution' ? 'Bash' : item.type === 'fileChange' ? 'Edit' : item.type === 'mcpToolCall' ? `mcp__${item.server}__${item.tool}` : item.type;
      const input = item.type === 'commandExecution' ? { command: item.command } : item.arguments ?? item.changes ?? item.action ?? {};
      assistant([{ type: 'tool_use', id: item.id, name, input }]);
      this.journal.append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.id,
        content: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : JSON.stringify(item.result ?? item.error ?? item.status ?? ''),
        is_error: item.status === 'failed' || !!item.error }] } });
    }
  }
  private ask(e: any) {
    const requestId = `codex:${e.id}`;
    const p = e.params ?? {};
    let tool = 'Codex approval'; let input: any = p;
    if (e.method === 'item/tool/requestUserInput') {
      tool = 'AskUserQuestion'; input = { questions: p.questions, provider: 'Codex' };
    } else if (e.method === 'item/commandExecution/requestApproval') tool = 'Codex command';
    else if (e.method === 'item/fileChange/requestApproval') tool = 'Codex file changes';
    else if (e.method === 'item/permissions/requestApproval') tool = 'Codex additional permissions';
    else if (e.method === 'mcpServer/elicitation/request') tool = 'Codex tool request';
    else { this.child?.stdin.write(`${JSON.stringify({ id: e.id, error: { code: -32601, message: 'Unsupported host request' } })}\n`); return; }
    this.requests.set(requestId, e);
    this.emitLine({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: tool, input } });
  }
  private answer(id: string, response: any) {
    const e = this.requests.get(id); if (!e) return;
    const allow = response?.behavior === 'allow';
    if (e.gemini) { e.gemini(allow); this.requests.delete(id); this.emitLine({ type: 'control_cancel_request', request_id: id }); return; }
    let result: any = { decision: allow ? 'accept' : 'decline' };
    if (e.method === 'item/tool/requestUserInput') result = { answers: Object.fromEntries((e.params.questions ?? []).map((q: any) =>
      [q.id, { answers: allow ? [String(response.updatedInput?.answers?.[q.question] ?? '')] : [] }])) };
    else if (e.method === 'item/permissions/requestApproval') result = { permissions: allow ? e.params.permissions : {}, scope: 'turn' };
    else if (e.method === 'mcpServer/elicitation/request') result = { action: allow ? 'accept' : 'decline', content: allow ? response.updatedInput?.content ?? null : null };
    this.child?.stdin.write(`${JSON.stringify({ id: e.id, result })}\n`);
    this.requests.delete(id);
    this.emitLine({ type: 'control_cancel_request', request_id: id });
  }
  private cancelRequests() {
    for (const [id, e] of this.requests) { e.gemini?.(false); this.emitLine({ type: 'control_cancel_request', request_id: id }); }
    this.requests.clear();
  }
  private controlReply(id: string, response: any = {}, error?: string) {
    this.emitLine({ type: 'control_response', response: { request_id: id, subtype: error ? 'error' : 'success', ...(error ? { error } : { response }) } });
  }
  private async control(e: any) {
    const request = e.request;
    if (request.subtype === 'switchboard_retry_claude') {
      if (this.cfg.codex || this.cfg.gemini) throw new Error('Claude does not run this chat, so there is nothing to switch back to.');
      if (this.busy || this.queue.length) throw new Error('Let the current reply finish before switching.');
      this.state.retryAt = 0; this.save(); this.status(); this.controlReply(e.request_id); return;
    }
    if (request.subtype === 'interrupt') {
      if (this.busy) this.interrupted = true;
      if (this.bgTurn) this.bgInterrupted = true;
      const dropped = this.queue.splice(0);
      // Never started, so not taken after all: sent again under the same id, it runs.
      for (const m of dropped) this.accepted.delete(m.uuid);
      this.state.accepted = this.state.accepted?.filter((id) => this.accepted.has(id));
      for (const m of dropped) this.emitLine({ type: 'result', is_error: true, subtype: 'interrupted', stopped: true, user_message_uuids: [m.uuid] });
      this.persistQueue();
      if (this.provider === 'codex') {
        if (this.turnId) await this.call('turn/interrupt', { threadId: this.state.threadId, turnId: this.turnId });
        this.controlReply(e.request_id); return;
      }
      if (this.provider === 'gemini') { if (this.child && this.state.threadId) this.geminiCancel(); this.controlReply(e.request_id); return; }
    }
    if (this.provider === 'claude') {
      // The owner's switches (or the hub's, per message), kept once claude confirms them: for the
      // Fable fallback above, and for the next process, which starts on what the chat last ran.
      const str = (v: unknown) => typeof v === 'string' && v ? v : null;
      if (request.subtype === 'set_model') this.confirms.set(e.request_id, () => this.setFlag('--model', str(request.model)));
      if (request.subtype === 'apply_flag_settings' && request.settings?.effortLevel !== undefined) this.confirms.set(e.request_id, () => this.setFlag('--effort', str(request.settings.effortLevel)));
      await this.ready; this.child?.stdin.write(`${JSON.stringify(e)}\n`); return;
    }
    if (request.subtype === 'get_context_usage') { this.controlReply(e.request_id, {}); return; }
    if (this.provider === 'gemini') {
      // A pick from the menu: kept here and shown at once; agy is told before the next turn (geminiModel), never in the middle of one.
      const str = (v: unknown) => typeof v === 'string' && v ? v : null;
      if (request.subtype === 'set_model') this.setFlag('--model', str(request.model));
      else if (request.subtype === 'apply_flag_settings' && request.settings?.effortLevel !== undefined) this.setFlag('--effort', str(request.settings.effortLevel));
      else if (request.subtype === 'set_permission_mode') {
        if (this.gLocked) throw new Error('This chat runs with the locked phone\'s limits until its next message from an unlocked one.');
        // Plan is a toggle on top of the stored mode; any other mode is the stored one, and leaves plan.
        const plan = request.mode === 'plan';
        const base = plan ? this.mode : request.mode === 'default' ? 'manual' : String(request.mode || 'bypassPermissions');
        const mode = ProviderRunner.agyMode(plan, base);
        // A running session is told now and must confirm before the change counts: a reply in progress never carries on
        // under the old mode while the screen shows the new one. A session not up yet gets it before its first turn (geminiSync).
        if (this.child && this.state.threadId && !this.gLoading && mode !== this.gMode) { await this.call('session/set_mode', { sessionId: this.state.threadId, modeId: mode }, 30000); this.gMode = mode; }
        this.gPlan = plan; this.mode = base;
        this.controlReply(e.request_id, { mode: plan ? 'plan' : request.mode }); return;
      } else throw new Error('That setting does not exist in a Gemini chat.');
      this.state.model = this.geminiWants(); this.save();
      this.controlReply(e.request_id); this.status(); return;
    }
    if (this.cfg.codex) {
      // A pick from the menu: kept here and shown at once; Codex is told with the next turn (codexTurn).
      const str = (v: unknown) => typeof v === 'string' && v ? v : null;
      if (request.subtype === 'set_model') {
        if (str(request.model) && !codexModel(request.model)) throw new Error('That is not a Codex model.');
        this.setFlag('--model', str(request.model));
        this.state.model = this.codexWants().model; this.save();
      } else if (request.subtype === 'apply_flag_settings' && request.settings?.effortLevel !== undefined) this.setFlag('--effort', str(request.settings.effortLevel));
      else if (request.subtype === 'set_permission_mode') {
        if (this.cfg.fallback.mode === 'locked' || this.cfg.codex.locked) throw new Error('This chat runs with the locked phone\'s limits until its next message from an unlocked one.');
        const mode = request.mode === 'default' ? 'manual' : String(request.mode || 'bypassPermissions');
        if (mode === 'plan') throw new Error('Codex has no plan mode. Ask it for a plan in a message, or use manual permissions.');
        if (!['bypassPermissions', 'acceptEdits', 'manual'].includes(mode)) throw new Error('That permission mode does not exist in a Codex chat.');
        // The sandbox is fixed when the thread is opened, so a turn under way would carry on with the old one while the screen shows the new.
        if (this.busy || this.queue.length) throw new Error('Wait for the current reply to finish before changing permissions in a Codex chat.');
        this.mode = mode;
        // The next turn opens the thread again under the new limits; a message that comes meanwhile waits for this process to be gone.
        if (this.child) { const gone = this.stopChild(); this.ready = this.ready.then(() => gone); await gone; }
        this.controlReply(e.request_id, { mode: request.mode }); this.status(); return;
      } else throw new Error('That setting does not exist in a Codex chat.');
      this.controlReply(e.request_id); this.status(); return;
    }
    throw new Error('This setting is managed by Claude. It will be available when the conversation returns to Claude.');
  }
  async end() {
    this.closed = true; clearInterval(this.mirrorTimer); this.cancelRequests();
    await this.stopChild(); this.journal.mirror(this.originals); this.emit('exit', 0, null);
  }
  kill() { void this.end(); }
}
