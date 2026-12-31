#!/usr/bin/env node
// Codex as a tool of a chat Claude or Gemini runs: an independent review (codex_review, codex_second_opinion) and a piece of
// work done in one folder (codex_run). Off until SB_CODEX_MCP is set; the hub gives it to chats Claude or Gemini runs, never to a
// worker or a chat Codex runs (server/crew.ts codexMcpServer). Each call runs to its end and then answers: there are no
// background jobs. MCP over stdio, one JSON-RPC message per line.
//
// What holds for every call, whatever is asked:
//   billing   the ChatGPT sign-in only. No API key of this process is handed on, and with any other sign-in nothing starts. A job is
//             checked and run on a copy of the sign-in made for it (snapshotCodexAuth), so a change to the live one never reaches it.
//   folder    SB_CODEX_MCP_ROOT (else the folder this was started in) or one inside it, links followed.
//   review    may read that folder and nothing else, with no shell (server/isolated-runner.ts says how).
//   run       Codex's own sandbox, read-only or workspace-write, never without one. That sandbox limits what is written, and the
//             network: a command Codex runs can still read what you can read.
//   reach     no settings, tool servers, apps, browser, sub-agents or web search of the owner's Codex.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolError, int, makeRedactor, oneOf, serve, str } from './lib/mcp-stdio.mjs';
import { CODEX_NEVER, CODEX_NO_LOGIN, REVIEW_DEFAULTS, REVIEW_KINDS, codexHome, codexSecrets, plainEnv, runGroup, runIsolatedReview, snapshotCodexAuth } from '../server/isolated-runner.ts';
import { CODEX_EFFORTS, codexModel, codexModelEfforts } from '../server/provider-state.ts';
import { defaultBin, isRunnable } from '../server/platform.ts';

const HOME = process.env.HOME || os.homedir();
const BIN = process.env.CODEX_BIN || process.env.SB_CODEX_BIN || defaultBin('codex', HOME);
const DATA = process.env.SB_DATA || path.join(HOME, '.local/share/switchboard');
const ROOT = process.env.SB_CODEX_MCP_ROOT || process.cwd();
const ENV = plainEnv({ ...process.env, HOME }); // all that a Codex started here gets, but for CODEX_HOME: that is its job's own
const LIVE = codexHome(ENV);
const DEFAULTS = REVIEW_DEFAULTS.codex;
const SANDBOXES = ['read-only', 'workspace-write'];
const MAX_IN = 2 << 20, MAX_OUT = 200_000, SECONDS = 1800, MAX_SECONDS = 7200;

// ---- What never leaves in an answer: keys this process was started with, and Codex's own tokens ----

const redact = makeRedactor();
for (const [k, v] of Object.entries(process.env)) if (/(KEY|TOKEN|SECRET|PASSWORD)$/i.test(k)) redact.add(v);
/** The tokens in these Codex homes, as they are now. Asked again as soon as a run is over, before anything it said is cut: a token may be new by then. */
const learnTokens = (...homes) => { for (const h of homes) for (const v of codexSecrets(h)) redact.add(v); };
/** The end of what a run printed, scrubbed whole first: a cut through a token would leave a piece nobody recognises. */
const tail = (s, n) => redact(s).trim().slice(-n);

// ---- The checks every call passes ----

/** The frozen sign-in of one job, or a refusal. */
function freeze(timeoutMs) {
  let job; try { job = snapshotCodexAuth(ENV, timeoutMs, DATA); } catch (e) { throw Object.assign(new ToolError(`${e.message} Nothing was started.`), { login: e.login ?? 'unknown' }); }
  learnTokens(job.dir, LIVE);
  return job;
}
/** Which sign-in Codex has in a job's home, asked of Codex itself: 'chatgpt', another kind, or null for none. Nothing else of the account is kept. */
async function signIn(job) {
  let type, broke = '';
  const send = (c, m) => c.write(`${JSON.stringify(m)}\n`);
  const r = await runGroup(BIN, ['app-server', '--listen', 'stdio://', '-c', 'model_provider="openai"'], { cwd: os.tmpdir(), env: job.env, ms: 20_000,
    begin: (c) => send(c, { id: 1, method: 'initialize', params: { clientInfo: { name: 'switchboard', title: 'Switchboard', version: '0.1.0' } } }),
    onLine: (line, c) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (e?.error && (e.id === 1 || e.id === 2)) { broke = String(e.error.message ?? 'it refused'); c.close(); }
      else if (e?.id === 1) { send(c, { method: 'initialized', params: {} }); send(c, { id: 2, method: 'account/read', params: { refreshToken: false } }); }
      else if (e?.id === 2) { type = typeof e.result?.account?.type === 'string' ? e.result.account.type : null; c.close(); }
    } });
  learnTokens(job.dir, LIVE);
  if (type === undefined) throw new ToolError(`Codex did not say how it is signed in, so nothing was started. ${redact(broke) || r.why || tail(r.stderr, 300)}`.trim());
  return type;
}

/** The folder a call works in, as its real path. Refused when it is not there or leads out of the root. */
function folder(a) {
  const real = (p, what) => { try { return fs.realpathSync(p); } catch { throw new ToolError(`${what} is not there: ${p}`); } };
  const root = real(path.resolve(ROOT), 'The folder this chat works in');
  const cwd = real(path.resolve(root, str(a, 'cwd', { max: 4096 }) ?? '.'), 'cwd');
  if (!fs.statSync(cwd).isDirectory()) throw new ToolError(`cwd is not a folder: ${cwd}`);
  if (cwd !== root && !cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) throw new ToolError(`cwd leads out of the folder this chat works in (${root}), so nothing was started.`);
  return cwd;
}

/** Model, effort and time, each checked before it is part of a command. */
function choices(a) {
  const asked = str(a, 'model', { max: 80 }), model = asked === undefined ? DEFAULTS.model : codexModel(asked);
  if (!model) throw new ToolError('model is not a Codex model.');
  const levels = codexModelEfforts(model), effort = oneOf(a, 'effort', levels, levels.includes(DEFAULTS.effort) ? DEFAULTS.effort : levels.at(-1));
  return { model, effort, timeoutMs: int(a, 'timeout_seconds', SECONDS, 1, MAX_SECONDS) * 1000 };
}
const installed = () => { if (!isRunnable(BIN)) throw new ToolError(`Codex is not installed: ${BIN} cannot be run. Nothing was started.`); };
/** Scrubbed first: a cut through a secret would leave the rest of it unrecognised. */
const clip = (raw) => { const s = redact(raw); return s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}\n[Cut here: ${s.length} characters in all.]` : s; };

// ---- The tools ----

async function status() {
  const out = { ok: false, installed: isRunnable(BIN), bin: BIN, login: 'none', root: ROOT, model: DEFAULTS.model, effort: DEFAULTS.effort };
  if (!out.installed) return { ...out, note: 'Codex is not installed.' };
  // The very checks a job of the usual length has to pass.
  let job, type;
  try { job = freeze(SECONDS * 1000); type = await signIn(job); } catch (e) { return { ...out, login: e.login ?? 'unknown', note: e.message }; } finally { job?.remove(); }
  return type === 'chatgpt' ? { ...out, ok: true, login: 'chatgpt' } : { ...out, login: type === null ? 'none' : 'not chatgpt', note: CODEX_NO_LOGIN };
}

async function review(a, usual) {
  const kind = oneOf(a, 'kind', REVIEW_KINDS, usual), cwd = folder(a), { model, effort, timeoutMs } = choices(a);
  const artifact = str(a, 'artifact', { required: true, max: MAX_IN }), goal = str(a, 'goal', { max: 100_000 }), context = str(a, 'context', { max: MAX_IN });
  installed();
  const prompt = [goal && `WHAT IT IS MEANT TO DO\n\n${goal}`, context && `BACKGROUND\n\n${context}`, goal || context ? `THE WORK ITSELF\n\n${artifact}` : artifact].filter(Boolean).join('\n\n');
  const r = await runIsolatedReview({ provider: 'codex', bin: BIN, model, effort, kind, cwd, prompt, timeoutMs, env: ENV, dataDir: DATA });
  learnTokens(LIVE); // those of its own copy it has scrubbed itself
  if (!r.ok) throw new ToolError(`The work was not reviewed. ${r.error}`);
  return { ok: true, provider: 'codex', model: r.model, effort: r.effort, kind, text: clip(r.text) };
}

const temps = new Set();
process.on('exit', () => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); }); // a run cut off by the end of this process
async function work(a) {
  const prompt = str(a, 'prompt', { required: true, max: MAX_IN }), sandbox = oneOf(a, 'sandbox', SANDBOXES, 'read-only'), cwd = folder(a), { model, effort, timeoutMs } = choices(a);
  installed();
  const job = freeze(timeoutMs);
  let tmp;
  try {
    if (await signIn(job) !== 'chatgpt') throw new ToolError(`${CODEX_NO_LOGIN} Nothing was started.`);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-run-')); // made for this user alone (0700)
    temps.add(tmp);
    const last = path.join(tmp, 'last.txt');
    // --ignore-rules: a .rules file, the folder's own included, can let a command out of the sandbox.
    const r = await runGroup(BIN, ['exec', '--ignore-user-config', '--ignore-rules', ...CODEX_NEVER.flatMap((f) => ['--disable', f]), '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
      '--skip-git-repo-check', '--ephemeral', '-s', sandbox, '--cd', cwd, '-o', last, '-m', model, '-c', `model_reasoning_effort="${effort}"`, '-'], { cwd, env: job.env, ms: timeoutMs, stdin: prompt });
    learnTokens(job.dir, LIVE);
    let text = ''; try { text = fs.readFileSync(last, 'utf8').trim(); } catch { /* no answer */ }
    if (r.why || r.code !== 0 || !text) {
      throw new ToolError(`Codex did not finish. ${r.why ?? `It gave no answer (exit ${r.code}).`}${sandbox === 'workspace-write' ? ' What it changed until then is still there: look before you go on.' : ''} ${tail(r.stderr, 400)}`.trim());
    }
    return { ok: true, provider: 'codex', model, effort, sandbox, cwd, text: clip(text) };
  } finally {
    job.remove();
    if (tmp) { fs.rmSync(tmp, { recursive: true, force: true }); temps.delete(tmp); }
  }
}

const pick = {
  cwd: { type: 'string', description: 'The folder to work in: the one this chat works in (the default), or one inside it.' },
  model: { type: 'string', description: `A Codex model. Default ${DEFAULTS.model}.` },
  effort: { type: 'string', enum: [...CODEX_EFFORTS], description: `Reasoning effort. Default ${DEFAULTS.effort}.` },
  timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: `How long it may take. Default ${SECONDS}.` },
};
const reviewArgs = (usual) => ({ type: 'object', required: ['artifact'], properties: {
  artifact: { type: 'string', description: 'What to look at, whole: the plan, the diff, or the exact final text with its data. The reviewer has seen nothing of this chat.' },
  kind: { type: 'string', enum: [...REVIEW_KINDS], description: `Default ${usual}.` },
  goal: { type: 'string', description: 'What the work is meant to do.' }, context: { type: 'string', description: 'What else the reviewer has to know: constraints, the spec, source data.' }, ...pick } });
const TOOLS = [
  { name: 'codex_status', description: 'Is Codex installed here and signed in with a ChatGPT subscription? Starts no model.', inputSchema: { type: 'object', properties: {} } },
  { name: 'codex_review', description: 'An independent review by Codex: a fresh reader that shares nothing with this chat, may only read files in one folder, and returns findings. You rule on them. Waits for the answer, often several minutes. An error means the work was NOT reviewed.', inputSchema: reviewArgs('code') },
  { name: 'codex_second_opinion', description: 'The same fresh, read-only reader, on a plan before work starts: wrong assumptions, missing steps, risks, simpler ways. Waits for the answer.', inputSchema: reviewArgs('plan') },
  { name: 'codex_run', description: 'Gives Codex a piece of work in one folder and waits for its final message: a long analysis, a fact check, or, with sandbox workspace-write, a change to files there. It knows nothing of this chat, so put the whole task in the prompt.',
    inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', description: 'The whole task.' },
      sandbox: { type: 'string', enum: SANDBOXES, description: 'read-only (default): it changes nothing. workspace-write: it may change files in cwd. There is no way to run without a sandbox.' }, ...pick } } },
];
const CALLS = { codex_status: status, codex_review: (a) => review(a, 'code'), codex_second_opinion: (a) => review(a, 'plan'), codex_run: work };

// The chat is gone when stdin ends. Leaving stops every Codex still running, with all it started (server/isolated-runner.ts).
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(130));
process.stdin.on('end', () => process.exit(0));
serve({ name: 'codex', tools: TOOLS, redact, call: (name, a) => { learnTokens(LIVE); return CALLS[name](a); } });
