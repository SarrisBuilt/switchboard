// Per-session launch settings: permission mode, model, effort. One place turns them into
// claude flags, shared by headless launches and "Open in terminal".
import fs from 'node:fs';
import { UserError } from './engine.ts';
import { config } from './config.ts';
import { LOCKED_SERVER_NAME } from './locked-gemini.ts';
import { isBoss, type Boss } from './provider-state.ts';
import { checkWorkerLaunch, workerFlags } from './worker-policy.ts';
export { WORKER_POLICY, WORKER_TOOLS, stripWorkerOverrides, workerFlags } from './worker-policy.ts';

// Stored names. Claude reports manual approvals as "default"; normalize at the boundary.
export const MODES = ['bypassPermissions', 'auto', 'acceptEdits', 'manual', 'locked'] as const;
/**
 * A process that answers the owner's phone while it is locked (the phone app): no built-in tools at all,
 * so nothing that runs code or commands, reads files or searches; only the MCP servers in config.lockedMcp (the owner's
 * choice: home controls, alarms, reminders), each allowed outright. Claude (lockedFlags) or Gemini (locked-gemini.ts) runs it;
 * Codex has no such mode, so it never does.
 * It belongs to the phone, never to a chat: any chat runs this way for what a locked phone sends it, and as usual again after
 * that (http.ts swapRuntime). So it is a launch's mode only, never a chat's stored one.
 */
export const LOCKED = 'locked';
/** A chat's stored permission mode (null = the default). A chat from before locking belonged to the phone may have LOCKED stored: that means nothing now. */
export const storedMode = (mode: string | null | undefined): string | null => (mode === LOCKED ? null : mode ?? null);
/** A task opened from the owner's own tools on this computer (over loopback, its context "task:<id>") may name its boss on a new chat. */
export const canPickBoss = (via: string, contextId: unknown): boolean => via === 'local' && typeof contextId === 'string' && /^task:\d+$/.test(contextId);
/**
 * Who runs a chat made now. The first that applies decides:
 * 1. a spoken message: the boss the page says it named ("Gemini, ...", "Claude, ..." or "Codex, ..."), else the master switch;
 * 2. a task opened from the owner's own tools (canPickBoss, passed as allow), never on the locked phone: the boss it asks for, else the switch;
 * 3. a typed message that opens with a name: that boss (`named`, read here from the message's own words), locked or not;
 * 4. the master switch. What a typed message's request asks for (`asked`) counts for nothing.
 * It only says who answers. What a locked phone may do is held apart from it (LOCKED), whoever that is.
 */
export const bossFor = (master: Boss, mode: unknown, voice: boolean, asked: unknown, allow = false, named: Boss | null = null): Boss =>
  voice || (allow && mode !== LOCKED) ? (isBoss(asked) ? asked : master) : named ?? master;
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
