// What a coding worker may start with, and how claude reads its own command line. No imports, on purpose: the shim loads this
// (through provider.ts) for every session, and must stay free of the database and the server.

/** What a worker launch promises (its shim's hello says workerPolicy). Raise it when the promise changes: only workers are restarted for it, never another chat (that is SHIM_VERSION). 1: no tool servers, WORKER_TOOLS only. */
export const WORKER_POLICY = 1;
/** The only built-in tools a worker has. A list of what is allowed, so a tool Claude Code adds later stays out until it is named here. */
export const WORKER_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit', 'Task', 'Agent', 'TaskStop', 'SendMessage', 'ListAgents', 'Monitor', 'ToolSearch',
  'EnterWorktree', 'ExitWorktree', 'EnterPlanMode', 'ExitPlanMode', 'WebSearch', 'WebFetch', 'AskUserQuestion'] as const;
/** No tool servers at all (none are named, and strict leaves out every configured one), and only the coding tools. */
export const workerFlags = (): string[] => ['--strict-mcp-config', '--tools', WORKER_TOOLS.join(',')];

// ---------- claude's options, by how many values each takes (2.1.330) ----------
const BOOL_FLAGS = new Set(['-p', '--print', '--verbose', '-v', '--include-partial-messages', '--replay-user-messages', '--fork-session', '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--continue', '-c', '--chrome', '--no-chrome', '--ide',
  '--brief', '--restricted', '--bare']);
const ONE_VALUE_FLAGS = new Set(['--input-format', '--output-format', '--permission-prompt-tool', '--session-id', '--resume', '-r', '--resume-session-at', '--name', '-n', '--model',
  '--fallback-model', '--effort', '--permission-mode', '--settings', '--setting-sources', '--system-prompt', '--system-prompt-file', '--append-system-prompt',
  '--append-system-prompt-file', '--max-turns', '--max-budget-usd', '--json-schema', '--agent', '--agents', '--debug-file', '--from-pr', '--worktree', '-w', '--plugin-dir', '--plugin-url']);
const VARIADIC_FLAGS = new Set(['--tools', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--add-dir', '--mcp-config', '--betas']);
const DEBUG_FLAGS = new Set(['-d', '--debug']);
/** Claude also takes these without a value: a next word that starts with a dash is then an option of its own, not their value. */
const OPTIONAL_VALUE_FLAGS = new Set([...DEBUG_FLAGS, '--resume', '-r', '--from-pr', '--worktree', '-w']);

/** One option with its values, and where it stands. inline: written as --flag=value. */
type Option = { at: number; flag: string; inline: boolean; values: string[] };
/**
 * The arguments as claude reads them: the word after a flag that needs a value is that value, whatever it looks like (a chat
 * can be named "--resume"). A word that belongs to no option comes as an entry of its own; reading ends at a -- .
 */
function readOptions(args: string[]): Option[] {
  const out: Option[] = [];
  const dash = (i: number) => args[i].startsWith('-');
  for (let i = 0; i < args.length;) {
    const at = i, word = args[i++], eq = word.startsWith('--') ? word.indexOf('=') : -1;
    const inline = eq > 2, flag = inline ? word.slice(0, eq) : word, values = inline ? [word.slice(eq + 1)] : [];
    out.push({ at, flag, inline, values });
    if (word === '--') break;
    if (inline) continue;
    if (VARIADIC_FLAGS.has(flag)) while (i < args.length && !dash(i)) values.push(args[i++]);
    else if (i < args.length && (OPTIONAL_VALUE_FLAGS.has(flag) ? !dash(i) : ONE_VALUE_FLAGS.has(flag))) values.push(args[i++]);
  }
  return out;
}

/** The values of a flag (the last one, which is the one that counts), or null when it is not there as a flag of its own. */
export const claudeFlag = (args: string[], name: string): string[] | null => readOptions(args).findLast((o) => o.flag === name)?.values ?? null;

/** Every copy of a flag (with its value when it takes one) out of an argument list, in place. The same word as another flag's value stays. */
export function dropClaudeFlag(args: string[], name: string, values = 1): void {
  for (const o of readOptions(args).reverse()) {
    if (o.flag !== name || (o.inline && values !== 1)) continue;
    args.splice(o.at, o.inline ? 1 : 1 + Math.min(values, o.values.length));
  }
}

/** Instance-wide flags without the two that would widen a worker, each with all its values. A -- stays, with what follows: checkWorkerLaunch refuses it. */
export function stripWorkerOverrides(args: string[]): string[] {
  const out = [...args];
  for (const o of readOptions(args).reverse()) if (o.flag === '--mcp-config' || o.flag === '--tools') out.splice(o.at, o.inline ? 1 : 1 + o.values.length);
  return out;
}

/**
 * The last check before a worker starts, on the flags and environment exactly as they will be used. Anything that would widen
 * it stops the launch, and so does anything not known here: a flag of unknown arity could take one of the limits as its value.
 */
export function checkWorkerLaunch(args: string[], env: Record<string, string>): void {
  const refuse = (why: string) => { throw new Error(`The worker was not started: ${why}.`); };
  if (args.includes('--')) refuse('an end-of-options separator (--) is not allowed'); // claude would read every flag after it as text
  let strict = false, tools = false;
  for (const { flag, inline, values } of readOptions(args)) {
    if (flag === '--mcp-config') refuse('a worker gets no tool servers (--mcp-config)');
    else if (flag === '--tools') {
      if (inline) refuse('its tool list was overridden (--tools=)');
      if (values.length !== 1 || values[0] !== WORKER_TOOLS.join(',')) refuse('its tool list is missing or was overridden (--tools)');
      tools = true;
    } else if (BOOL_FLAGS.has(flag)) {
      if (inline) refuse(`${flag} takes no value`);
      if (flag === '--strict-mcp-config') strict = true;
    } else if (ONE_VALUE_FLAGS.has(flag) || VARIADIC_FLAGS.has(flag)) {
      if (!values.length) refuse(`${flag} has no value`);
    } else if (!DEBUG_FLAGS.has(flag)) refuse(flag.startsWith('-') ? `${flag.slice(0, 40)} is not an option known here` : 'there is text that belongs to no option');
  }
  if (!strict) refuse('--strict-mcp-config is missing');
  if (!tools) refuse('its tool list is missing (--tools)');
  if (env.CLAUDE_CODE_ARTIFACT !== undefined) refuse('CLAUDE_CODE_ARTIFACT is set');
}
