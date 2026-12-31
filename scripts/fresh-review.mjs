#!/usr/bin/env node
// An independent second look at a plan, a change or a text, by a fresh reader that shares no history with any chat, has no tool
// servers and may only read (server/isolated-runner.ts says how it is held to that). It prints its findings; whoever asked rules.
// This is how a boss gets its work checked when no other provider's reviewer is there: the same model family, never the same chat.
//   node scripts/fresh-review.mjs --provider <claude|gemini|codex|auto> [--kind plan|code|fact|review] [--cwd <folder>]
//        [--model <model>] [--effort <effort>] [--file <prompt file>] [--timeout <seconds>] [--json]
// What to review comes from --file, else from stdin. Exit 0 with the findings on stdout; anything else is no review, and says why on stderr.
import fs from 'node:fs';
import path from 'node:path';

const PROVIDERS = ['claude', 'gemini', 'codex', 'auto'];
const USAGE = 'usage: node scripts/fresh-review.mjs --provider <claude|gemini|codex|auto> [--kind plan|code|fact|review] [--cwd <folder>] [--model <model>] [--effort <effort>] [--file <prompt file>] [--timeout <seconds>] [--json]';
const MAX = 2 << 20;
let json = process.argv.includes('--json');
const fail = (why, code = 1, more = {}) => {
  if (json) console.log(JSON.stringify({ ok: false, error: why, ...more }));
  console.error(why);
  process.exit(code);
};

// Every argument is understood before anything runs.
const given = {}, args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const [name, inline] = args[i].startsWith('--') && args[i].includes('=') ? [args[i].slice(0, args[i].indexOf('=')), args[i].slice(args[i].indexOf('=') + 1)] : [args[i]];
  if (name === '--help' || name === '-h') { console.log(USAGE); process.exit(0); }
  if (name === '--json' && inline === undefined) { json = true; continue; }
  if (!['--provider', '--kind', '--cwd', '--model', '--effort', '--file', '--timeout'].includes(name)) fail(`${name.startsWith('-') ? 'unknown option' : 'unexpected argument'}: ${name}\n${USAGE}`, 2);
  if (Object.hasOwn(given, name)) fail(`${name} is given twice`, 2);
  const v = inline ?? args[++i];
  if (!v || (inline === undefined && v.startsWith('--'))) fail(`${name} needs a value`, 2);
  given[name] = v;
}

const { REVIEW_KINDS, runIsolatedReview } = await import('../server/isolated-runner.ts');
const { config } = await import('../server/config.ts').catch((e) => fail(`The settings could not be read: ${e.message}`, 2));
const { sessionEnv } = await import('../server/env.ts');
const { findOnPath, isRunnable } = await import('../server/platform.ts');

const kind = given['--kind'] ?? 'review', want = given['--provider'], cwd = path.resolve(given['--cwd'] ?? process.cwd());
if (!want || !PROVIDERS.includes(want)) fail(want ? `--provider must be one of ${PROVIDERS.join(', ')}, not ${want}` : `--provider is needed\n${USAGE}`, 2);
if (!REVIEW_KINDS.includes(kind)) fail(`--kind must be one of ${REVIEW_KINDS.join(', ')}, not ${kind}`, 2);
if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) fail(`--cwd is not a folder: ${cwd}`, 2);
for (const k of ['--model', '--effort']) if (given[k] && !/^[A-Za-z0-9][\w.[\]-]{0,79}$/.test(given[k])) fail(`${k} is not a usable name`, 2);
const seconds = Number(given['--timeout'] ?? 1800);
if (!(seconds >= 1 && seconds <= 7200)) fail('--timeout must be between 1 and 7200 seconds', 2);

// The command the settings name, else the one of that name on the PATH: the same tools the hub uses.
const bins = Object.fromEntries([['claude', config.claudeBin, 'claude'], ['codex', config.codexBin, 'codex'], ['gemini', config.geminiBin, 'agy']]
  .map(([b, set, name]) => [b, isRunnable(set) ? set : findOnPath(name)]));
// auto: the strongest reviewer there is, in the order the owner's rules give the work: Codex, then Claude, then Gemini.
const provider = want === 'auto' ? ['codex', 'claude', 'gemini'].find((b) => bins[b]) : want;
if (!provider) fail('No reviewer: none of claude, codex and agy is installed.');
if (!bins[provider]) fail(`No reviewer: ${provider === 'gemini' ? 'agy (Gemini)' : provider} is not installed. Nothing was reviewed.`, 1, { provider });

let prompt = '';
try {
  if (!given['--file'] && process.stdin.isTTY) fail(`Give what to review with --file or on stdin.\n${USAGE}`, 2);
  prompt = fs.readFileSync(given['--file'] ?? 0, 'utf8');
} catch (e) { fail(`${given['--file'] ?? 'stdin'} could not be read: ${e.message}`, 2); }
if (!prompt.trim()) fail('There is nothing to review: the prompt is empty.', 2);
if (Buffer.byteLength(prompt) > MAX) fail(`The prompt is over ${MAX >> 20} MB. Give the change alone and let the reviewer read the files.`, 2);

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(130)); // leaving stops the reviewer too (isolated-runner.ts)
const r = await runIsolatedReview({ provider, bin: bins[provider], model: given['--model'], effort: given['--effort'], kind, cwd, prompt, timeoutMs: seconds * 1000, env: sessionEnv(process.env), dataDir: config.dataDir });
if (!r.ok) fail(`The work was not reviewed. ${r.error}`, 1, { provider });
if (json) console.log(JSON.stringify({ ok: true, provider, model: r.model, effort: r.effort, kind, text: r.text }));
else process.stdout.write(`${r.text}\n`);
