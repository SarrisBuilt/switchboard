// Per-session launch settings: permission mode, model, effort. One place turns them into
// claude flags, shared by headless launches and "Open in terminal".
import { UserError } from './engine.ts';
import { isBoss, type Boss } from './provider-state.ts';
import { checkWorkerLaunch, workerFlags } from './worker-policy.ts';
export { WORKER_POLICY, WORKER_TOOLS, stripWorkerOverrides, workerFlags } from './worker-policy.ts';

// Stored names. Claude reports manual approvals as "default"; normalize at the boundary.
export const MODES = ['bypassPermissions', 'auto', 'acceptEdits', 'manual'] as const;
/** A chat's stored permission mode (null = the default). An older version stored a mode there is none of any more: that is the default now. */
export const storedMode = (mode: string | null | undefined): string | null => ((MODES as readonly (string | null | undefined)[]).includes(mode) ? mode! : null);
/** A task opened from the owner's own tools on this computer (over loopback, its context "task:<id>") may name its boss on a new chat. */
export const canPickBoss = (via: string, contextId: unknown): boolean => via === 'local' && typeof contextId === 'string' && /^task:\d+$/.test(contextId);
/**
 * Who runs a chat made now. The first that applies decides:
 * 1. a task opened from the owner's own tools (canPickBoss, passed as allow): the boss it asks for, else the master switch;
 * 2. a message that opens with a name: that boss (`named`, read here from the message's own words);
 * 3. the master switch. What any other message's request asks for (`asked`) counts for nothing.
 */
export const bossFor = (master: Boss, asked: unknown, allow = false, named: Boss | null = null): Boss =>
  allow ? (isBoss(asked) ? asked : master) : named ?? master;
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
    // Not starting in bypass still allows switching to it later from the menu.
    ...(mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : ['--allow-dangerously-skip-permissions', '--permission-mode', mode]),
    ...(l.worker ? workerFlags() : []),
    ...(l.model ? ['--model', l.model] : []),
    ...(l.effort ? ['--effort', l.effort] : []),
  ];
}

/** checkWorkerLaunch, its refusal told to the owner (a UserError is shown as it is). */
export function assertWorkerLaunch(args: string[], env: Record<string, string>): void {
  try { checkWorkerLaunch(args, env); } catch (e: any) { throw new UserError(e.message); }
}
