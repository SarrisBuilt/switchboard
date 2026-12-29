// The optional .env file at the top of the repo: KEY=VALUE lines for the SB_* settings. scripts/setup.mjs writes one.
// Built-ins only, and no import of config.ts: config.ts loads this first.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DOTENV_FILE = path.resolve(import.meta.dirname, '..', '.env');
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * KEY=VALUE, one per line. `#` starts a comment at the start of a line or after a space. 'Single quotes' are taken as they
 * are; "double quotes" know \n, \t, \" and \\. A line that is none of this is skipped, its number handed to `bad`.
 */
export function parseDotenv(text: string, bad: (line: number) => void = () => {}): Record<string, string> {
  const got: [string, string][] = [];
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = line.slice(0, Math.max(eq, 0)).trim();
    const rest = line.slice(eq + 1).trim();
    if (eq < 1 || !KEY.test(key)) return bad(i + 1);
    if (rest[0] === "'" || rest[0] === '"') {
      const m = rest[0] === "'" ? rest.match(/^'([^']*)'\s*(?:#.*)?$/) : rest.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);
      if (!m) return bad(i + 1);
      got.push([key, rest[0] === "'" ? m[1] : m[1].replace(/\\(.)/g, (all, c) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\' } as Record<string, string>)[c] ?? all)]);
    } else {
      got.push([key, rest.startsWith('#') ? '' : rest.replace(/\s+#.*$/, '')]);
    }
  });
  return Object.fromEntries(got); // defines each key outright, so not even __proto__ is special
}

/** A value as one line of the file, quoted when it needs to be. */
const written = (v: string) => (/^[\w@%+=:,./-]*$/.test(v) ? v
  : `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`);

/** The file with the settings it does not have yet added at the end. Every line already there stays as it is. */
export function mergeDotenv(text: string, add: Record<string, string>): { text: string; added: string[] } {
  const have = parseDotenv(text);
  const added = Object.keys(add).filter((k) => !Object.hasOwn(have, k));
  if (!added.length) return { text, added };
  const start = text && !text.endsWith('\n') ? `${text}\n` : text;
  return { text: start + added.map((k) => `${k}=${written(add[k])}\n`).join(''), added };
}

/** Writes the file for the owner's eyes only, whole or not at all: a new file of a name nobody can guess, moved into place. A link is refused, not replaced. */
export function writeDotenv(file: string, text: string): void {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a symbolic link`);
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

/** Puts the file's settings into `env`. What the environment already has always wins, also when it is empty. */
export function loadDotenv(file = DOTENV_FILE, env: NodeJS.ProcessEnv = process.env): void {
  if (env.SB_NO_DOTENV === '1') return;
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) {
    if (e.code !== 'ENOENT') console.error(`${file} was not read: ${e.message}`);
    return;
  }
  // The line's number only: what is on it may be a secret.
  const vars = parseDotenv(text, (n) => console.error(`${file}: line ${n} is not KEY=VALUE and was skipped`));
  for (const [k, v] of Object.entries(vars)) if (env[k] === undefined) env[k] = v;
}
