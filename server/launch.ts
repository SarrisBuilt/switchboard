// Per-session launch settings: permission mode, model, effort. One place turns them into
// claude flags, shared by headless launches and "Open in terminal".
import fs from 'node:fs';
import { UserError } from './engine.ts';
import { config } from './config.ts';
import { LOCKED_SERVER_NAME } from './locked-gemini.ts';
import { checkWorkerLaunch, workerFlags } from './worker-policy.ts';
export { WORKER_POLICY, WORKER_TOOLS, stripWorkerOverrides, workerFlags } from './worker-policy.ts';

// Stored names. Claude reports manual approvals as "default"; normalize at the boundary.
export const MODES = ['bypassPermissions', 'auto', 'acceptEdits', 'manual', 'locked'] as const;
/**
 * A chat started on the owner's phone while it is locked (the phone app): no built-in tools at all,
 * so nothing that runs code or commands, reads files or searches; only the MCP servers in config.lockedMcp (the owner's
 * choice: home controls, alarms, reminders), each allowed outright. Claude (lockedFlags) or Gemini (locked-gemini.ts) runs it.
 * Set when the chat is made and never changed (http.ts 'mode').
 */
export const LOCKED = 'locked';
/** A task opened from the owner's own tools on this computer (over loopback, its context "task:<id>") may name its boss on a new chat. */
export const canPickBoss = (via: string, contextId: unknown): boolean => via === 'local' && typeof contextId === 'string' && /^task:\d+$/.test(contextId);
/**
 * Who runs a chat made now: the master switch, unless the chat may ask for the other one. Two kinds may ask: a spoken
 * message that named the other one ("Gemini, ..." or "Claude, ..."), and a task opened from the owner's own tools
 * (canPickBoss, passed as allow), which never applies to a chat started on the locked phone. A typed message from the page always gets the switch.
 */
export const bossFor = (master: 'claude' | 'gemini', mode: unknown, voice: boolean, asked: unknown, allow = false): 'claude' | 'gemini' =>
  (voice || (allow && mode !== LOCKED)) && (asked === 'claude' || asked === 'gemini') ? asked : master;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// The aliases Claude Code itself offers for /model.
export const MODELS = ['fable', 'opus', 'sonnet', 'haiku', 'opus[1m]', 'sonnet[1m]', 'fable[1m]', 'opusplan', 'best'] as const;

/** worker: a coding worker of a Gemini-run chat (crew.ts, prefs.worker_of): no tool servers, coding tools only (worker-policy.ts). */
export type Launch = { model: string | null; effort: string | null; mode: string | null; worker?: boolean };
export const DEFAULT_MODE = 'bypassPermissions';

export const normMode = (m: unknown): string => (m === 'default' ? 'manual' : typeof m === 'string' ? m : '');

/** Validate one setting from a client. 'default' (or empty) means "not set". */
export function pick<T extends readonly string[]>(list: T, v: unknown, what: string): T[number] | null {
  if (v === undefined || v === null || v === '' || v === 'default') return null;
  if (typeof v !== 'string' || !list.includes(v)) throw new UserError(`Unknown ${what}: ${String(v).slice(0, 40)}`);
  return v;
}

/** Flags that mean the same in a headless launch and in a terminal. */
export function execFlags(l: Launch): string[] {
  const mode = l.mode ?? DEFAULT_MODE;
  return [
    ...(mode === LOCKED ? lockedFlags()
      // Not starting in bypass still allows switching to it later from the menu.
      : mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : ['--allow-dangerously-skip-permissions', '--permission-mode', mode]),
    // The locked phone's limits are the tighter ones: they stand alone, also for a worker.
    ...(l.worker && mode !== LOCKED ? workerFlags() : []),
    ...(l.model ? ['--model', l.model] : []),
    ...(l.effort ? ['--effort', l.effort] : []),
  ];
}

/** checkWorkerLaunch, its refusal told to the owner (a UserError is shown as it is). */
export function assertWorkerLaunch(args: string[], env: Record<string, string>): void {
  try { checkWorkerLaunch(args, env); } catch (e: any) { throw new UserError(e.message); }
}

/** No built-in tools, only the locked MCP servers (none when the file is missing or unreadable), nothing to approve. */
export function lockedFlags(file = config.lockedMcp): string[] {
  let names: string[] = [];
  try { names = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers ?? {}).filter((n) => LOCKED_SERVER_NAME.test(n)); } catch { /* none */ }
  return ['--permission-mode', 'manual', '--tools', '', '--strict-mcp-config',
    ...(names.length ? ['--mcp-config', file, '--allowedTools', names.map((n) => `mcp__${n}`).join(',')] : [])];
}
