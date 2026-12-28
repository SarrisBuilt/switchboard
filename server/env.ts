// Sessions started here get the environment a Konsole tab gives them: the user manager's
// environment plus what ~/.bashrc and ~/.profile add (PATH, fnm, API keys).
import { execFile } from 'node:child_process';

const MARK = '\u0000__SWITCHBOARD_ENV__\u0000';
// Session-scoped variables a parent Claude process sets for its children. They must never
// leak into a new session (CLAUDE_CODE_MESSAGING_TOKEN is a secret). Terminal-only ones go too.
const DROP = /^(CLAUDE|ANTHROPIC|MCP_TOOL_TIMEOUT$|KONSOLE_|WINDOWID$|SHELL_SESSION_ID$|COLORTERM$|SHLVL$|PWD$|OLDPWD$|_$)/;

let cache: { at: number; env: Record<string, string> } | null = null;

export function loginEnv(): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < 10 * 60_000) return Promise.resolve(cache.env);
  return new Promise((resolve) => {
    execFile('bash', ['-lic', `printf '${MARK.replace(/\u0000/g, '\\0')}'; env -0`], { timeout: 15_000, maxBuffer: 8 << 20, encoding: 'utf8' }, (err, stdout) => {
      const base: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) base[k] = v;
      const at = stdout ? stdout.indexOf(MARK) : -1;
      if (!err && at >= 0) {
        for (const kv of stdout.slice(at + MARK.length).split('\u0000')) {
          const eq = kv.indexOf('=');
          if (eq > 0) base[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(base)) if (!DROP.test(k)) env[k] = v;
      env.TERM ??= 'xterm-256color'; // what Konsole tabs carry
      cache = { at: Date.now(), env };
      resolve(env);
    });
  });
}

/** ${VAR} and ${VAR:-default} filled in, as Claude Code does in its MCP settings. */
export const expandVars = (s: string, env: Record<string, string>) => s.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (_m, k, fallback) => env[k] ?? fallback ?? '');
