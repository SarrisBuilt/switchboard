// Google's tool (agy) with nothing of the owner's within reach: an app folder of its own and a hook it runs before every tool.
// For a run that belongs to no chat (isolated-runner.ts). The limits are held in three places that do not lean on each other:
// agy's own settings, that hook, and the caller's answer to each permission request. agy ignores a hook that crashes or times
// out, so the hook is never the only one. Anything missing or unreadable means fewer tools or no start, never more.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson } from './provider-state.ts';

/** agy's settings for a run with no tools: every kind of access denied. */
export const ISOLATED_SETTINGS = {
  permissions: {
    v2Migrated: true,
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
};

const DENIED = JSON.stringify({ decision: 'deny', reason: 'This run has no tools: answer from the text alone.' });
const DENY_ALL = `#!/usr/bin/env node
// Written by server/gemini-isolation.ts at every start of an isolated run. Edits here are lost.
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(${JSON.stringify(DENIED)}));
`;
const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The gate, run as agy will run it, must refuse a built-in and a tool server's tool alike. */
function checkGate(nodeBin: string, gateScript: string) {
  for (const name of ['run_command', 'read_file', 'invoke_subagent', 'call_mcp_tool', 'mcp_any_x']) {
    let got: unknown;
    try { got = JSON.parse(execFileSync(nodeBin, [gateScript], { input: JSON.stringify({ toolCall: { name, args: {} } }), encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] })).decision; }
    catch (e) { throw new Error(`The tool gate did not run, so nothing was started (${(e as Error).message})`); }
    if (got !== 'deny') throw new Error(`The tool gate answered ${String(got)} for ${name} instead of deny, so nothing was started`);
  }
}

/**
 * Everything agy needs on disk before a run with no tools starts, written afresh each time: an app folder apart from the
 * normal one (its own settings, the owner's sign-in by link) and an empty work folder that holds only the gate. Throws, so
 * nothing starts, when any of it cannot be put in place or the gate does not answer as it must.
 */
export function prepareIsolatedGeminiEnv(opts: { home: string; cwd: string; nodeBin: string; appDataDir: string }) {
  prepareAppFolder(opts.home, opts.appDataDir, ISOLATED_SETTINGS);
  const gateScript = writeGate(opts.cwd, 'deny-gate', DENY_ALL, opts.nodeBin);
  checkGate(opts.nodeBin, gateScript);
  return { appDataDir: opts.appDataDir, cwd: opts.cwd, gateScript };
}

const privateDir = (dir: string) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700); };

/** An app folder of agy's apart from the owner's normal one: the owner's sign-in by link, these settings, and no room for tool descriptions. */
export function prepareAppFolder(home: string, appDataDir: string, settings: object): string {
  // The normal app folder has the owner's own settings: never written from here.
  if (!/^[\w-]+$/.test(appDataDir) || appDataDir === 'antigravity-cli') throw new Error('Bad app folder for an isolated Gemini run');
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
  // write, it hands the model the tools directly. Opened only when there is something to clear: another run may be starting.
  const mcp = path.join(app, 'mcp');
  const was = fs.lstatSync(mcp, { throwIfNoEntry: false });
  if (was && !was.isDirectory()) fs.rmSync(mcp);
  if (!was?.isDirectory()) fs.mkdirSync(mcp, { mode: 0o700 });
  if ((fs.statSync(mcp).mode & 0o777) !== 0o500 || fs.readdirSync(mcp).length) {
    fs.chmodSync(mcp, 0o700);
    for (const f of fs.readdirSync(mcp)) fs.rmSync(path.join(mcp, f), { recursive: true, force: true });
    fs.chmodSync(mcp, 0o500);
  }
  if ((fs.statSync(mcp).mode & 0o777) !== 0o500) throw new Error('The MCP folder could not be made read-only, so nothing was started');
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
