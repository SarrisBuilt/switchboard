// Sessions started here get the environment a terminal tab gives them: the daemon's own plus what the
// login shell's files add (PATH, version managers, API keys).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findOnPath, shq } from './platform.ts';

const MARK = '\u0000__SWITCHBOARD_ENV__\u0000';
// Session-scoped variables a parent Claude process sets for its children. They must never
// leak into a new session (CLAUDE_CODE_MESSAGING_TOKEN is a secret). Terminal-only ones go too.
const DROP = /^(CLAUDE|ANTHROPIC|MCP_TOOL_TIMEOUT$|KONSOLE_|ITERM_|TERM_SESSION_ID$|WINDOWID$|SHELL_SESSION_ID$|COLORTERM$|SHLVL$|PWD$|OLDPWD$|_$)/;

let cache: { at: number; env: Record<string, string> } | null = null;

/** The owner's own shell when it is a POSIX one that takes -lic, else bash, else sh. */
export function loginShell(shell = process.env.SHELL): string {
  if (shell && /^(bash|zsh|sh)$/.test(path.basename(shell)) && fs.existsSync(shell)) return shell;
  return findOnPath('bash') ?? 'sh';
}

/** The environment printed between the two marks (a login script may print around them); null when it is not there whole. */
export function parseMarkedEnv(out: string): Record<string, string> | null {
  const [, json, end] = out.split(MARK);
  if (end === undefined) return null;
  try { return JSON.parse(json); } catch { return null; }
}

/** An environment without what belongs to one session or to API billing. */
export const sessionEnv = (vars: NodeJS.ProcessEnv): Record<string, string> => Object.fromEntries(Object.entries(vars).filter((e): e is [string, string] => e[1] !== undefined && !DROP.test(e[0])));

export function loginEnv(): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < 10 * 60_000) return Promise.resolve(cache.env);
  return new Promise((resolve) => {
    // Node prints it, not `env -0`: macOS's env has no -0.
    const mark = MARK.replaceAll('\u0000', '\\0');
    const print = `process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")`;
    const child = execFile(loginShell(), ['-lic', `${shq(process.execPath)} -e ${shq(print)}`],
      { timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 8 << 20, encoding: 'utf8' }, (_err, stdout) => { // SIGKILL: an interactive shell ignores SIGTERM
        const env = sessionEnv({ ...process.env, ...parseMarkedEnv(stdout || '') });
        env.TERM ??= 'xterm-256color'; // what terminal tabs carry
        cache = { at: Date.now(), env };
        resolve(env);
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(); // a login script that asks something gets no answer, not a wait
  });
}

/** ${VAR} and ${VAR:-default} filled in, as Claude Code does in its MCP settings. */
export const expandVars = (s: string, env: Record<string, string>) => s.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (_m, k, fallback) => env[k] ?? fallback ?? '');
