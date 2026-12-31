// Runtime configuration. Everything is overridable by env so a test instance can run
// beside the real one (own port, data dir, run dir, cwd and model).
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { bossName, bossSetting, voiceList } from './names.ts';
import { loadDotenv } from './dotenv.ts';
import { defaultRunDir, defaultTerminal } from './platform.ts';

loadDotenv(); // before anything below, or any module after this one, reads a setting

const env = process.env;
const home = os.homedir();
const uid = process.getuid?.() ?? 1000;

const list = (v: string | undefined) => (v || '').split(/\s+/).filter(Boolean);

// Public hostname behind the Cloudflare tunnel (e.g. https://chat.example.com). Passkey
// sign-in is required there and the passkeys' RP ID is its hostname. Empty = no public access.
const publicOrigin = (env.SB_PUBLIC_ORIGIN || '').replace(/\/$/, '');
const pub = publicOrigin ? new URL(publicOrigin) : null;

// What each boss is called on screen, by voice and in the chatting groups. The badges show their initials.
const claudeName = bossName(env.SB_CLAUDE_NAME, 'Claude'), geminiName = bossName(env.SB_GEMINI_NAME, 'Gemini'), codexName = bossName(env.SB_CODEX_NAME, 'Codex');
if (new Set([claudeName, geminiName, codexName].map((n) => n.toLowerCase())).size < 3) throw new Error('SB_CLAUDE_NAME, SB_GEMINI_NAME and SB_CODEX_NAME must differ');

export const config = {
  claudeName,
  geminiName,
  codexName,
  // Who runs new chats until the switch on the page is first used: claude, gemini or codex.
  defaultBoss: bossSetting('SB_DEFAULT_BOSS', env.SB_DEFAULT_BOSS, 'claude' as const),
  // Which tool runs the small judges (router.ts, progress.ts, filing.ts). Empty = the one their model belongs to, or whichever is installed.
  judgeProvider: bossSetting('SB_JUDGE_PROVIDER', env.SB_JUDGE_PROVIDER, '' as const),
  // Other spellings speech to text gives those names, separated by commas or spaces ("clod cloud*"). One ending in *
  // is an ordinary word too, so it counts only with a pause after it. Empty = a short built-in list for the default names.
  claudeHeard: env.SB_CLAUDE_HEARD || '',
  geminiHeard: env.SB_GEMINI_HEARD || '',
  codexHeard: env.SB_CODEX_HEARD || '',
  port: Number(env.SB_PORT || 3040),
  bind: '127.0.0.1',
  home,
  uid,
  claudeDir: env.SB_CLAUDE_DIR || path.join(home, '.claude'),
  claudeBin: env.SB_CLAUDE_BIN || path.join(home, '.local/bin/claude'),
  codexBin: env.SB_CODEX_BIN || path.join(home, '.local/bin/codex'),
  codexModel: env.SB_CODEX_MODEL || '',
  // The rule sheet a chat Codex runs is given (gemini-rules.ts writes it, from codex/ and ~/.claude/CLAUDE.md).
  codexRules: env.SB_CODEX_RULES || path.join(home, '.config/switchboard/codex-rules.md'),
  // Gemini as boss (the master switch, http.ts 'boss'): Google's own tool, the model that drives a chat, the rule
  // sheet it is given in place of ~/.claude/CLAUDE.md (gemini-rules.ts writes it), and the bridge it reaches Claude through.
  geminiBin: env.SB_GEMINI_BIN || path.join(home, '.local/bin/agy'),
  geminiModel: env.SB_GEMINI_MODEL || 'gemini-4-neon-high', // Carbon reads better but takes 20 to 45 s to start a reply (measured 2026-12-21); Neon takes about 8
  geminiRules: env.SB_GEMINI_RULES || path.join(home, '.config/switchboard/gemini-rules.md'),
  claudeBridge: env.SB_CLAUDE_BRIDGE || '', // an MCP server script that runs Claude for a short piece of code (claude_run). Empty = the boss uses start_worker only
  quotaFallback: env.SB_QUOTA_FALLBACK !== '0',
  // Sessions started here launch from this folder. Claude keys memory by launch folder,
  // so the default must match the terminal sessions (all started in ~).
  defaultCwd: env.SB_CWD || home,
  // Extra launch flags for every session (the test instance passes a cheap model).
  claudeArgs: list(env.SB_CLAUDE_ARGS),
  // The only tools a chat has while it answers the locked phone (launch.ts LOCKED): a Claude --mcp-config file.
  lockedMcp: env.SB_LOCKED_MCP || path.join(home, '.config/switchboard/locked-mcp.json'),
  // A text file of routines a locked chat may run with those tools; given to it as text. Empty = none.
  lockedRoutines: env.SB_LOCKED_ROUTINES || '',
  // Background a new session can start with (see context.ts): `<cmd> list` prints what can be
  // picked, `<cmd> get <id>` prints one pick's text. Run without a shell. Empty = no picker.
  contextCmd: list(env.SB_CONTEXT_CMD),
  // What the owner's other tools have used (see usage.ts): the command prints
  // {"items":[{"name","note","used","limit","unit","resets"}]}. Run without a shell. Empty = Claude only.
  usageCmd: list(env.SB_USAGE_CMD),
  // What the owner's other systems and timed jobs did (see fleet.ts): the command prints the
  // lanes of the Fleet screen as one JSON document. Run without a shell. Empty = no Fleet screen.
  fleetCmd: list(env.SB_FLEET_CMD),
  // Auto-pick (see router.ts): the command prints the judge's {model, effort} as JSON, the
  // model policy's chat_router job through its resolver. Run without a shell. Empty = off.
  routerCmd: list(env.SB_ROUTER_CMD),
  // Left unfinished (see progress.ts): the command prints the {model, effort} that reads how a quiet
  // chat ended, the model policy's chat_progress job through its resolver. Run without a shell. Empty = off.
  progressCmd: list(env.SB_PROGRESS_CMD),
  // SB_PROGRESS_SWEEP=0: nothing is judged on its own (a test instance judges by hand).
  // SB_PROGRESS_ONLY: session ids, space-separated; when set, only these are ever judged.
  progressSweep: env.SB_PROGRESS_SWEEP !== '0',
  progressOnly: list(env.SB_PROGRESS_ONLY),
  // Filed by topic (see filing.ts): the command prints the {model, effort} that files a new chat,
  // the model policy's chat_filer job through its resolver. Run without a shell. Empty = off.
  filingCmd: list(env.SB_FILING_CMD),
  // SB_FILING_SWEEP=0: nothing is filed on its own (a test instance files by hand).
  filingSweep: env.SB_FILING_SWEEP !== '0',
  // Groups the robots fill: never offered to the filer. Names separated by '|'.
  filingSkipGroups: (env.SB_FILING_SKIP ?? '').split('|').map((s) => s.trim()).filter(Boolean),
  // Voice (see voice.ts): a file holding ELEVENLABS_API_KEY=... Set it empty to turn voice off.
  // Voice also needs a voice to read with: SB_CLAUDE_VOICE_ID, SB_GEMINI_VOICE_ID, SB_CODEX_VOICE_ID (each boss's own; any stands in
  // for the others), or SB_VOICES, a JSON list [{id, name, note, model, tag, settings}] of voices to offer. No id is built in.
  voiceKeyFile: env.SB_VOICE_KEY_FILE ?? path.join(home, '.config/switchboard/elevenlabs.env'),
  claudeVoice: (env.SB_CLAUDE_VOICE_ID || '').trim(),
  geminiVoice: (env.SB_GEMINI_VOICE_ID || '').trim(),
  codexVoice: (env.SB_CODEX_VOICE_ID || '').trim(),
  voices: voiceList(env.SB_VOICES),
  dataDir: env.SB_DATA || path.join(home, '.local/share/switchboard'),
  runDir: env.SB_RUN || defaultRunDir(uid),
  unitPrefix: env.SB_UNIT_PREFIX || 'switchboard-s',
  idleReapMs: Number(env.SB_IDLE_MIN || 30) * 60_000,
  // How often idle stop and auto-compact are checked (a test instance shortens it).
  tickMs: Number(env.SB_TICK_SEC || 60) * 1000,
  // Auto-compact: a session running here whose context is at least this full (percent), or
  // holds at least this many tokens, is compacted once it has been quiet for the given
  // minutes. The token cap is what catches sessions on a 1M window. 0 turns a limit off.
  compactTokens: env.SB_COMPACT_TOKENS !== undefined && env.SB_COMPACT_TOKENS !== '' ? Number(env.SB_COMPACT_TOKENS) : 150_000,
  compactPct: env.SB_COMPACT_PCT !== undefined && env.SB_COMPACT_PCT !== '' ? Number(env.SB_COMPACT_PCT) : 60,
  compactQuietMs: (env.SB_COMPACT_QUIET_MIN !== undefined && env.SB_COMPACT_QUIET_MIN !== '' ? Number(env.SB_COMPACT_QUIET_MIN) : 10) * 60_000,
  // "Open in terminal" runs `claude --resume <id> ...` in this one (platform.ts launchTerminal has each one's flags).
  terminal: env.SB_TERMINAL || defaultTerminal(),
  // Take over only sessions whose folder starts with this (a test instance sets it to its
  // scratch folder so it can never close the owner's real terminal sessions). Empty = any.
  takeoverScope: env.SB_TAKEOVER_SCOPE || '',
  publicOrigin,
  /** Host header the public hostname arrives with (port only when non-default). */
  publicHost: pub ? pub.host.toLowerCase() : '',
  rpID: pub ? pub.hostname : '',
  // The Android app (WebView of this site) signs in with the same passkeys: its package and its
  // signing key's SHA-256 (keytool's colon form). Empty = no app, no asset links, no extra origin.
  androidPackage: env.SB_ANDROID_PACKAGE || '',
  androidCertSha256: (env.SB_ANDROID_CERT_SHA256 || '').trim().toUpperCase(),
  cookieName: pub?.protocol === 'https:' ? '__Host-sb' : 'sb',
  // The account label a passkey manager shows next to this site.
  accountName: env.SB_ACCOUNT_NAME || os.userInfo().username,
  // Tailnet access. Requests that arrive through `tailscale serve` must carry this owner's
  // Tailscale login; with no owner set, tailnet requests are refused.
  tailnetHost: env.SB_TAILNET_HOST || '',
  tailnetPort: Number(env.SB_TAILNET_PORT || 443),
  owner: env.SB_OWNER || '',
  // The tool server a Gemini-run chat's boss tools come from (crew.ts).
  bossMcp: path.resolve(import.meta.dirname, '..', 'scripts', 'boss-mcp.mjs'),
  // The council (scripts/council-mcp.mjs): three seats answer one brief, whoever the boss is.
  councilMcp: path.resolve(import.meta.dirname, '..', 'scripts', 'council-mcp.mjs'),
  // Google Workspace and Asana for a chat Gemini or Codex runs (crew.ts workspaceServers): each script signs in from its own files
  // on disk. An empty string turns one off.
  googleMcp: env.SB_GOOGLE_MCP ?? path.resolve(import.meta.dirname, '..', 'scripts', 'google-mcp.mjs'),
  asanaMcp: env.SB_ASANA_MCP ?? path.resolve(import.meta.dirname, '..', 'scripts', 'asana-mcp.mjs'),
  // Handed to the Google tool as is, since no address lives in its code: the owner's own calendar address (the only
  // calendar it writes) and the calendar list it shows (JSON [{id, summary, accessRole, busyOnly}]). Empty = primary only.
  gcalOwner: env.SB_GCAL_OWNER || '',
  gcalCalendars: env.SB_GCAL_CALENDARS || '',
  // Calendars and guests that are never written to and only ever read as busy blocks: words found in their address ("employer.example").
  gcalProtected: env.SB_GCAL_PROTECTED || '',
  timezone: env.SB_TZ || '',
  // Where the two tools' sign-in files are, handed on as paths (the files are read by the tools alone). Unset = each tool's own default.
  googleFiles: { SB_GOOGLE_CLIENT_SECRET: env.SB_GOOGLE_CLIENT_SECRET || '', SB_GOOGLE_TOKEN: env.SB_GOOGLE_TOKEN || '' },
  asanaFiles: { SB_ASANA_PAT_FILE: env.SB_ASANA_PAT_FILE || '', SB_ASANA_ENV: env.SB_ASANA_ENV || '' },
  // The model sheet: a script asked `node <script> stage executor`, printing {"main":{"provider":"claude","alias","effort"}}.
  // Empty = workers run on SB_WORKER_MODEL and SB_WORKER_EFFORT.
  policyResolver: env.SB_POLICY_RESOLVER || '',
  workerModel: env.SB_WORKER_MODEL || 'opus',
  workerEffort: env.SB_WORKER_EFFORT || 'high',
  webDist: path.resolve(import.meta.dirname, '..', 'web', 'dist'),
  shimPath: path.resolve(import.meta.dirname, '..', 'shim', 'shim.mjs'),
  nodeBin: fs.realpathSync(process.execPath),
};

// Claude stores transcripts per launch folder: every non-alphanumeric character becomes '-'.
export const projectDirFor = (cwd: string) => path.join(config.claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
