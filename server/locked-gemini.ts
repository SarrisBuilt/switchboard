// Gemini on the locked phone: what a chat Google's tool (agy) runs may reach while the phone is locked. Only the MCP
// servers in config.lockedMcp, held in three places that do not lean on each other: agy's own settings (LOCKED_SETTINGS),
// a hook that agy runs before every tool (locked-gate.mjs, written here) and the runner's answer to each permission
// request (provider.ts geminiAsk). agy ignores a hook that crashes or times out, so the hook is never the only one.
// Anything missing or unreadable means fewer tools or no start, never more.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expandVars } from './env.ts';
import { atomicJson } from './provider-state.ts';

/** No underscore: agy names a tool mcp_<server>_<tool>, so without one in the server name the split is never in doubt. */
export const LOCKED_SERVER_NAME = /^[a-zA-Z0-9-]+$/;

/** What the phone's tool server needs to ask for the unlock (engine.ts buildClaudeLaunch). Handed over by name: agy need not pass its own environment on. */
const UNLOCK_ENV = ['SB_LOCKED_URL', 'SB_LOCKED_SID', 'SB_LOCKED_TOKEN'];

/** The locked servers in the form agy takes with a session (ACP mcpServers); none when the file is missing or broken. */
export function lockedAcpServers(file: string, env: Record<string, string>): { servers: any[]; allowedNames: string[] } {
  let entries: [string, any][] = [];
  try { entries = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers ?? {}); } catch { /* none */ }
  const pairs = (o: unknown) => Object.entries(o ?? {}).map(([name, v]) => ({ name, value: expandVars(String(v), env) }));
  const servers: any[] = [];
  for (const [name, s] of entries) {
    if (!LOCKED_SERVER_NAME.test(name) || !s || s.disabled) continue;
    if (typeof s.command === 'string' && s.command) servers.push({ name, command: expandVars(s.command, env), args: (Array.isArray(s.args) ? s.args : []).map((x: unknown) => expandVars(String(x), env)),
      env: [...pairs(s.env), ...(name === 'phone' ? UNLOCK_ENV.filter((k) => env[k]).map((k) => ({ name: k, value: env[k] })) : [])] });
    else if (s.type === 'http' && typeof s.url === 'string' && s.url) servers.push({ type: 'http', name, url: expandVars(s.url, env), headers: pairs(s.headers) });
  }
  return { servers, allowedNames: servers.map((s) => s.name) };
}

/**
 * May the locked phone run this tool call? agy calls an MCP tool either through call_mcp_tool, naming the server in its
 * arguments, or by its own name, mcp_<server>_<tool>. Anything else is a built-in: no.
 * The gate script runs this function's own source (gateSource), so it uses nothing from outside itself.
 */
export function isAllowedLockedTool(toolCall: any, allowedServers: ReadonlySet<string>): boolean {
  if (allowedServers.size === 0) return false;
  const name = typeof toolCall?.name === 'string' ? toolCall.name : '';
  const args = toolCall?.rawInput ?? toolCall?.args ?? {};
  if (name === 'call_mcp_tool' || name === 'list_resources' || name === 'read_resource') return typeof args.ServerName === 'string' && allowedServers.has(args.ServerName);
  const m = /^mcp_([a-zA-Z0-9-]+)_(.+)$/.exec(name);
  return !!m && allowedServers.has(m[1]);
}

/** mcp_hue_set_light as the chat screen names tools, mcp__hue__set_light; null when it is not a locked server's tool. */
export function lockedEagerDisplayName(name: string, allowedServers: ReadonlySet<string>): string | null {
  const m = /^mcp_([a-zA-Z0-9-]+)_(.+)$/.exec(name);
  return m && allowedServers.has(m[1]) ? `mcp__${m[1]}__${m[2]}` : null;
}

/** agy's settings for locked chats, in an app folder of their own: every built-in kind of access denied, MCP asked for each time. */
export const LOCKED_SETTINGS = {
  permissions: {
    v2Migrated: true,
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'],
    ask: ['mcp(*)'],
  },
};

const DENIED = { decision: 'deny', reason: 'Phone is locked: only home controls and phone routines are allowed.' };
const gateSource = (allowedNames: string[]) => `#!/usr/bin/env node
// Written by server/locked-gemini.ts at every start of a locked Gemini chat. Edits here are lost.
const servers = new Set(${JSON.stringify(allowedNames)});
${isAllowedLockedTool}
let answer = ${JSON.stringify(DENIED)};
try {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  if (isAllowedLockedTool(JSON.parse(raw).toolCall, servers)) answer = { decision: 'ask' };
} catch { /* not readable: denied */ }
process.stdout.write(JSON.stringify(answer));
`;
const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The gate, run as agy will run it, must refuse built-ins and unknown servers and let a locked server through. */
function checkGate(nodeBin: string, gateScript: string, allowedNames: string[]) {
  const cases: [string, object, string][] = [['run_command', { CommandLine: 'id' }, 'deny'], ['invoke_subagent', {}, 'deny'], ['mcp_evil_x', {}, 'deny'],
    ...(allowedNames.length ? [[`mcp_${allowedNames[0]}_test`, {}, 'ask'] as [string, object, string]] : [])];
  for (const [name, args, want] of cases) {
    let got: unknown;
    try { got = JSON.parse(execFileSync(nodeBin, [gateScript], { input: JSON.stringify({ toolCall: { name, args } }), encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] })).decision; }
    catch (e: any) { throw new Error(`The locked phone's tool gate did not run, so this chat was not started (${e.message})`); }
    if (got !== want) throw new Error(`The locked phone's tool gate answered ${String(got)} for ${name} instead of ${want}, so this chat was not started`);
  }
}

/**
 * Everything agy needs on disk before a locked chat starts, written afresh each time: an app folder apart from the
 * normal one (its own settings, the owner's sign-in by link) and an empty work folder that holds only the gate. Throws, so
 * the chat does not start, when any of it cannot be put in place or the gate does not answer as it must.
 */
export function prepareLockedGeminiEnv(opts: { home: string; dataDir: string; nodeBin: string; allowedNames: string[]; appDataDir?: string }) {
  const appDataDir = opts.appDataDir ?? 'antigravity-cli-locked';
  // The normal app folder has the owner's own settings: never written from here.
  if (!/^[\w-]+$/.test(appDataDir) || appDataDir === 'antigravity-cli') throw new Error('Bad app folder for a locked Gemini chat');
  if (!opts.allowedNames.every((n) => LOCKED_SERVER_NAME.test(n))) throw new Error('Bad tool server name for a locked Gemini chat');
  prepareAppFolder(opts.home, appDataDir, LOCKED_SETTINGS);

  const cwd = path.join(opts.dataDir, 'locked-work');
  const gateScript = writeGate(cwd, 'locked-gate', gateSource(opts.allowedNames), opts.nodeBin);
  checkGate(opts.nodeBin, gateScript, opts.allowedNames);
  return { appDataDir, cwd, gateScript };
}

const privateDir = (dir: string) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700); };

/** An app folder of agy's apart from the owner's normal one: the owner's sign-in by link, these settings, and no room for tool descriptions. */
export function prepareAppFolder(home: string, appDataDir: string, settings: object): string {
  const main = path.join(home, '.gemini', 'antigravity-cli'), app = path.join(home, '.gemini', appDataDir);
  privateDir(app);
  for (const name of ['antigravity-oauth-token-unified', 'installation_id', 'jetski_state.pbtxt', 'telemetry_force_disabled']) {
    const from = path.join(main, name), to = path.join(app, name), tmp = `${to}.${process.pid}.tmp`;
    if (!fs.existsSync(from)) continue;
    let now: string | null = null;
    try { now = fs.readlinkSync(to); } catch { /* absent, or a file agy put in the link's place */ }
    if (now === from) continue;
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(from, tmp);
    fs.renameSync(tmp, to);
  }
  atomicJson(path.join(app, 'settings.json'), settings);

  // agy writes each MCP tool's description here for the model to read with read_file, which is denied. With nowhere to
  // write, it hands the model the tools directly. Opened only when there is something to clear: another locked chat may be starting.
  const mcp = path.join(app, 'mcp');
  const was = fs.lstatSync(mcp, { throwIfNoEntry: false });
  if (was && !was.isDirectory()) fs.rmSync(mcp);
  if (!was?.isDirectory()) fs.mkdirSync(mcp, { mode: 0o700 });
  if ((fs.statSync(mcp).mode & 0o777) !== 0o500 || fs.readdirSync(mcp).length) {
    fs.chmodSync(mcp, 0o700);
    for (const f of fs.readdirSync(mcp)) fs.rmSync(path.join(mcp, f), { recursive: true, force: true });
    fs.chmodSync(mcp, 0o500);
  }
  if ((fs.statSync(mcp).mode & 0o777) !== 0o500) throw new Error('The locked phone\'s MCP folder could not be made read-only, so this chat was not started');
  return app;
}

/** A work folder that holds only the script agy runs before every tool, and the hook that names it. */
export function writeGate(cwd: string, name: string, source: string, nodeBin: string): string {
  const agents = path.join(cwd, '.agents');
  privateDir(cwd); privateDir(agents);
  const gateScript = path.join(agents, `${name}.mjs`), tmp = `${gateScript}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, source, { mode: 0o700 });
  fs.renameSync(tmp, gateScript);
  atomicJson(path.join(agents, 'hooks.json'), { [name]: { PreToolUse: [{ matcher: '.*',
    hooks: [{ type: 'command', command: `${shellQuote(nodeBin)} ${shellQuote(gateScript)}`, timeout: 5 }] }] } });
  return gateScript;
}
