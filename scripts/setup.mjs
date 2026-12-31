#!/usr/bin/env node
// Setup, one question at a time: finds the AI command line tools (and installs the ones you say yes to), puts the bundled
// brain (brain/) to use, writes .env and builds the page. Safe to run again: what is there is kept.
//   node scripts/setup.mjs             asks before every install, sign-in and build
//   node scripts/setup.mjs --check     reports what is here; changes nothing
//   node scripts/setup.mjs --dry-run   shows what a run would do; changes nothing
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOME = os.homedir();
const NODE_MIN = 24;
const TOOLS = [
  { bin: 'claude', name: 'Claude Code', env: 'SB_CLAUDE_BIN', install: 'curl -fsSL https://claude.ai/install.sh | bash', also: 'npm install -g @anthropic-ai/claude-code',
    use: 'runs Claude chats and every coding worker', signIn: ['auth', 'login'] },
  { bin: 'agy', name: 'Google Antigravity (Gemini)', env: 'SB_GEMINI_BIN', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    use: 'runs Gemini chats', signIn: [], note: 'It opens and asks you to sign in. Leave it with /exit to come back here.' },
  { bin: 'codex', name: 'OpenAI Codex', env: 'SB_CODEX_BIN', install: 'npm install -g @openai/codex',
    use: 'runs Codex chats, reviews code and checks facts, takes over when a Claude limit is used up, and sits on the council', signIn: ['login'] },
];
const ANY_ONE = 'Any one of the three is enough to run Switchboard standalone; add more for cross-provider routing, workers, fallback and the council.';

const args = process.argv.slice(2);
const check = args.includes('--check'), dry = args.includes('--dry-run');
if (args.some((a) => a !== '--check' && a !== '--dry-run') || args.length > 1) {
  console.error('usage: node scripts/setup.mjs [--check | --dry-run]');
  process.exit(2);
}

// ---- What is here (reads only) ----

const wsl = process.platform === 'linux' && /microsoft/i.test(os.release());
const osName = process.platform === 'darwin' ? 'macOS' : process.platform !== 'linux' ? process.platform : !wsl ? 'Linux' : /WSL2/i.test(os.release()) ? 'WSL2' : 'WSL';
const nodeOk = Number(process.versions.node.split('.')[0]) >= NODE_MIN;
const built = () => fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'));
const packages = () => fs.existsSync(path.join(ROOT, 'node_modules', 'vite'));

if (process.platform === 'win32') {
  console.log(`Switchboard runs on macOS, Linux and WSL2, not on Windows itself. In an administrator PowerShell:

    wsl --install

Restart, open Ubuntu from the Start menu, install Node ${NODE_MIN} there, clone Switchboard inside the Linux home folder
(not under /mnt/c), and run this again in that window.`);
  process.exit(1); // so "npm run setup && npm start" stops here
}
if (!nodeOk) {
  // Said before anything of the server is loaded: an older Node cannot read its .ts files.
  console.log(`Node ${process.versions.node} is too old: Switchboard needs ${NODE_MIN} or later. Get it from https://nodejs.org or your version manager, then run this again.`);
  process.exit(1);
}
const { findOnPath, resolveLauncher } = await import('../server/platform.ts');
const { DOTENV_FILE, mergeDotenv, parseDotenv, writeDotenv } = await import('../server/dotenv.ts');
const { resolveGuidePaths } = await import('../server/guide.ts');

const pathDirs = (process.env.PATH ?? '').split(path.delimiter);
const placed = [path.join(HOME, '.local/bin'), path.join(HOME, '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin']; // where the installers put things, on PATH or not
const extra = []; // npm's own global folder, once something was installed with it
const find = (bin) => findOnPath(bin, [...pathDirs, ...placed, ...extra]);
/** Who checks the work, by which tools are here (`has`: which commands count as installed). Null when nothing falls back: Codex and Claude are both there. */
function reviewNote(has = (bin) => !!find(bin)) {
  const claude = has('claude'), gemini = has('agy'), codex = has('codex');
  if (!claude && !gemini && !codex) return `No AI tool is installed yet. ${ANY_ONE}`;
  if (claude && codex) return null;
  if (claude) return 'Without Codex, code reviews and fact checks fall back to a fresh, read-only Claude Opus pass.';
  if (gemini && codex) return 'Without Claude Code, no Claude chat or worker can run. Gemini and Codex write code themselves, and Codex (Astra) reviews it.';
  const [who, model, provider] = gemini ? ['Gemini', 'Gemini Neon', 'gemini'] : ['Codex', 'Codex Astra', 'codex'];
  return `Only ${who} is here: it runs every chat and writes the code itself. Plan checks, code reviews and fact checks go to a fresh, isolated, read-only ${model} pass (node scripts/fresh-review.mjs --provider ${provider}).`;
}
/** The one boss there is when Claude is not installed and only one other is: where new chats should go from the first one on. */
function onlyBoss(has = (bin) => !!find(bin)) {
  return has('claude') || has('agy') === has('codex') ? null : has('agy') ? 'gemini' : 'codex';
}
const readEnvFile = () => { try { return fs.readFileSync(DOTENV_FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const setting = (k) => process.env[k] ?? parseDotenv(readEnvFile())[k] ?? ''; // as loadDotenv: what the environment has wins, also when empty
/** Has nobody said anything about it yet? A value already in the environment or a line in .env, even an empty one, is never asked over. */
const unset = (k) => process.env[k] === undefined && !Object.hasOwn(parseDotenv(readEnvFile()), k);
/** Gemini and Codex are both here, Claude is not, and nobody has said yet who gets new chats: then setup asks. */
const asksBoss = () => !find('claude') && !!find('agy') && !!find('codex') && unset('SB_DEFAULT_BOSS');
const BRAIN = path.join(ROOT, 'brain'), RESOLVER = path.join(BRAIN, 'fleet', 'lib', 'resolve-policy.mjs'), INSTALLER = path.join(BRAIN, 'install.mjs');
/** Why the bundled brain cannot be used where it is; null when it can. */
const noBrain = () => (![RESOLVER, INSTALLER].every((f) => fs.existsSync(f)) ? `not found at ${BRAIN}`
  : /\s/.test(BRAIN) ? `not usable: move Switchboard to a path with no spaces first: ${ROOT}` : null); // as brain/install.mjs says it
/** The automatic features not set yet that the bundled policy can answer for, as .env lines. None when another policy is linked, or a path in them has a space: the server splits these commands at spaces. */
function autoFeatures(resolver) {
  const node = fs.realpathSync(process.execPath);
  if (resolver !== RESOLVER || /\s/.test(node + RESOLVER)) return {};
  return Object.fromEntries([['SB_ROUTER_CMD', 'chat_router'], ['SB_PROGRESS_CMD', 'chat_progress'], ['SB_FILING_CMD', 'chat_filer']].filter(([k]) => unset(k)).map(([k, job]) => [k, `${node} ${RESOLVER} mechanical ${job}`]));
}
/** Codex is here for another boss to call, and nobody has said yet whether it may. */
const asksCodexMcp = (has = (bin) => !!find(bin)) => has('codex') && (has('claude') || has('agy')) && unset('SB_CODEX_MCP');
const OWN_RULES = path.join(HOME, '.claude', 'CLAUDE.md'), NEW_RULES = path.join(HOME, '.claude', 'CLAUDE.switchboard-brain.md');
/** Is the bundled constitution's import in the owner's own CLAUDE.md? Then its rules are in use. */
const rulesInUse = () => { try { return fs.readFileSync(OWN_RULES, 'utf8').split(/\r?\n/).includes(`@${path.join(BRAIN, 'fleet', 'constitution.md')}`); } catch { return false; } };
const rulesFile = () => setting('SB_GEMINI_RULES') || path.join(HOME, '.config/switchboard/gemini-rules.md');
const codexRulesFile = () => setting('SB_CODEX_RULES') || path.join(HOME, '.config/switchboard/codex-rules.md');
/** Is anything at this path, a link that leads nowhere included? */
const taken = (f) => !!fs.lstatSync(f, { throwIfNoEntry: false });
const launcher = () => { try { return resolveLauncher({ env: { SB_LAUNCHER: setting('SB_LAUNCHER') } }); } catch (e) { return e.message; } };
const launcherText = (l) => (l === 'systemd' ? 'systemd (one user unit per session)' : l === 'detached' ? 'detached (one background process per session, no systemd needed)' : l);

/** The settings this computer needs, given what is installed. `boss`: where new chats go. Only ever added to .env, never changed there. */
function settings(tools, resolver, boss = onlyBoss()) {
  const out = {};
  for (const t of tools) {
    const at = find(t.bin);
    // The server finds the usual places by itself (platform.ts defaultBin). Anywhere but ~/.local/bin is written down all the same: a service starts with a PATH of its own, where another copy may come first.
    if (at && (t.bin === 'agy' || at !== path.join(HOME, '.local/bin', t.bin))) out[t.env] = at;
  }
  if (resolver) out.SB_POLICY_RESOLVER = resolver;
  if (boss && process.env.SB_DEFAULT_BOSS === undefined && !setting('SB_DEFAULT_BOSS')) out.SB_DEFAULT_BOSS = boss; // the switch on the page starts there
  return out;
}

const row = (label, text) => console.log(`  ${label.padEnd(18)}${text}`);

function report() {
  const linked = setting('SB_POLICY_RESOLVER');
  console.log('Switchboard: what is on this computer\n');
  row('System', `${osName} (${os.release()}, ${process.arch})`);
  row('Node', process.versions.node);
  row('Sessions run as', launcherText(launcher()));
  for (const t of TOOLS) row(t.bin, find(t.bin) ?? `not installed (${t.use})`);
  row('git', find('git') ?? 'not installed');
  if (process.platform === 'linux') row('bwrap', find('bwrap') ?? 'not installed (the council needs it)');
  else row('sandbox-exec', fs.existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : 'missing (the council needs it)');
  row('Starter brain', noBrain() ?? `bundled: ${BRAIN}`);
  row('Model policy', linked ? `linked: ${linked}${fs.existsSync(linked) ? '' : ' (that file is missing, so no new worker can start)'}` : 'not linked (SB_POLICY_RESOLVER)');
  const autos = ['SB_ROUTER_CMD', 'SB_PROGRESS_CMD', 'SB_FILING_CMD'].filter((k) => setting(k));
  row('Automatic', autos.length ? `on: ${autos.join(', ')}` : 'off (SB_ROUTER_CMD, SB_PROGRESS_CMD, SB_FILING_CMD)');
  row('Codex as a tool', /^(|0|false|no)$/i.test(setting('SB_CODEX_MCP').trim()) ? 'off (SB_CODEX_MCP)' : 'on, in chats Claude or Gemini runs');
  row('Standing rules', rulesInUse() ? `in use: ${OWN_RULES}` : fs.existsSync(NEW_RULES) ? `written, not in use yet: ${NEW_RULES}` : 'not installed (optional)');
  row('Gemini rules', fs.existsSync(rulesFile()) ? rulesFile() : 'not written yet');
  row('Codex rules', fs.existsSync(codexRulesFile()) ? codexRulesFile() : 'not written yet');
  row('New chats go to', asksBoss() ? 'not chosen yet: Claude is not installed, so setup will ask Gemini or Codex (default gemini) and set SB_DEFAULT_BOSS'
    : `${setting('SB_DEFAULT_BOSS') || 'claude'}, until the switch on the page is used${!setting('SB_DEFAULT_BOSS') && process.env.SB_DEFAULT_BOSS === undefined && onlyBoss() ? ` (setup would set SB_DEFAULT_BOSS=${onlyBoss()})` : ''}`);
  const keys = Object.keys(parseDotenv(readEnvFile()));
  row('.env', fs.existsSync(DOTENV_FILE) ? `${DOTENV_FILE} (${keys.length ? keys.join(', ') : 'empty'})` : 'none (optional)'); // names only: a value may be a secret
  row('Web page', built() ? 'built' : 'not built yet (npm run build)');
  const note = reviewNote();
  if (note) console.log(`\n${note}`);
}

function dryRun() {
  const steps = [], brain = noBrain(), linked = setting('SB_POLICY_RESOLVER');
  for (const t of TOOLS) steps.push(find(t.bin) ? `${t.name}: already installed at ${find(t.bin)}. Offer to sign in.` : `${t.name}: ask, then run: ${t.install}   Offer to sign in.`);
  steps.push(linked ? `Model policy: already linked (${linked}), kept.` : brain ? `Starter brain: ${brain}.` : `Model policy: offer to link ${RESOLVER}`);
  if (!brain) steps.push(rulesInUse() ? 'Standing rules: already in use, kept.' : `Standing rules: offer to run: node brain/install.mjs   It writes ${NEW_RULES}, and ${taken(OWN_RULES) ? 'leaves a CLAUDE.md of yours as it is' : `then offers to make that ${OWN_RULES}, as you have none`}.`);
  steps.push(`Gemini rules (when Gemini is on): run: node scripts/gemini-rules.mjs   It writes ${rulesFile()}`);
  steps.push(`Codex rules (when Codex is on): run: node scripts/codex-rules.mjs   It writes ${codexRulesFile()}`);
  const asks = asksBoss();
  if (asks) steps.push('New chats: ask which boss they start with, Gemini or Codex (default gemini), for SB_DEFAULT_BOSS.');
  const link = linked || brain ? null : RESOLVER, autos = autoFeatures(link ?? linked), codexMcp = asksCodexMcp();
  if (Object.keys(autos).length) steps.push(`Automatic routing, progress checks and filing: offer to add ${Object.keys(autos).join(', ')}, answered by the bundled model policy.`);
  if (codexMcp) steps.push('Codex as a tool in chats Claude or Gemini runs: offer to add SB_CODEX_MCP=1.');
  const { added } = mergeDotenv(readEnvFile(), { ...settings(TOOLS, link, asks ? 'gemini' : undefined), ...autos, ...(codexMcp ? { SB_CODEX_MCP: '1' } : {}) });
  steps.push(added.length ? `.env: add ${added.join(', ')}. Lines already there stay as they are.` : '.env: nothing to add.');
  if (!packages()) steps.push('Packages: run: npm ci');
  steps.push(built() ? 'Web page: already built.' : 'Web page: run: npm run build');
  console.log(`Setup would do this on ${osName}. Nothing was changed.\n`);
  steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
  const note = reviewNote();
  if (note) console.log(`\n${note}`);
}

if (check) { report(); process.exit(0); }
if (dry) { dryRun(); process.exit(0); }
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Setup asks questions, so it needs a terminal. Without one: --check says what is here, --dry-run what setup would do.');
  process.exit(1);
}

// ---- Asking and doing ----

/** One question. Its reader is closed again at once, so a tool run next has the keyboard to itself. */
async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answered = false;
  rl.once('close', () => { if (!answered) { console.log('\nStopped. Run npm run setup again to carry on.'); process.exit(130); } }); // Ctrl+C, Ctrl+D
  const a = await rl.question(question);
  answered = true;
  rl.close();
  return a.trim();
}
async function yes(question, byDefault = true) {
  for (;;) {
    const a = (await ask(`${question} [${byDefault ? 'Y/n' : 'y/N'}] `)).toLowerCase();
    if (!a) return byDefault;
    if (/^(y|yes)$/.test(a)) return true;
    if (/^(n|no)$/.test(a)) return false;
  }
}
async function whichBoss() {
  for (;;) {
    const a = (await ask('Claude is not installed. Which boss should new chats start with, Gemini or Codex? [gemini] ')).toLowerCase();
    if (!a || /^(g|gemini)$/.test(a)) return 'gemini';
    if (/^(c|codex)$/.test(a)) return 'codex';
  }
}
const runHere = (cmd, a) => spawnSync(cmd, a, { cwd: ROOT, stdio: 'inherit' }).status === 0;
const npm = (...a) => runHere('npm', a);
const heading = (t) => console.log(`\n${t}\n`);

async function install(t) {
  console.log(`\n${t.name} will be installed with its maker's own command:\n\n    ${t.install}\n${t.also ? `\n(or, by hand: ${t.also})\n` : ''}`);
  if (!(await yes('Run it now?'))) { console.log('Skipped. Run it yourself any time, then npm run setup again.'); return false; }
  // pipefail: a download that fails is a failed install, not an empty script that went well.
  const ok = runHere('bash', ['-c', `set -o pipefail; ${t.install}`]);
  if (t.install.startsWith('npm')) {
    const prefix = spawnSync('npm', ['prefix', '-g'], { encoding: 'utf8' }).stdout?.trim();
    if (prefix) extra.push(path.join(prefix, 'bin'));
  }
  if (ok && find(t.bin)) { console.log(`\n${t.name} is installed: ${find(t.bin)}`); return true; }
  console.log(`\n${t.name} was not installed${ok ? ': the installer ended well, but the command is not where it is looked for' : ''}. Setup goes on without it.`
    + (t.install.startsWith('npm') && !ok ? '\nIf it was refused for lack of permission: npm config set prefix ~/.npm-global, then run setup again.' : ''));
  return false;
}

/** Where the owner's files are now that setup is through. `activeResolver`: the one just linked, should .env not have it. */
function filesCheatSheet(activeResolver) {
  const g = resolveGuidePaths({
    repoRoot: ROOT, claudeMd: OWN_RULES, geminiRules: rulesFile(), codexRules: codexRulesFile(), policyResolver: setting('SB_POLICY_RESOLVER') || activeResolver || '',
    dataDir: setting('SB_DATA') || path.join(HOME, '.local/share/switchboard'), workerModel: setting('SB_WORKER_MODEL') || 'opus', workerEffort: setting('SB_WORKER_EFFORT') || 'high',
  });
  const { claudeMd, geminiRules, codexRules, constitution, modelPolicy } = g;
  const line = (label, text, ...notes) => [`  ${label.padEnd(20)}${text}`, ...notes.filter(Boolean).map((n) => `  ${''.padEnd(20)}${n}`)].join('\n');
  return ['Where your files and knowledge live\n',
    line('Standing rules', `${claudeMd.path} (${{ active: 'active', staged: 'written, not active', missing: 'not created yet' }[claudeMd.status]})`, claudeMd.stagedPath && `Written to ${claudeMd.stagedPath}`),
    line('Gemini rule sheet', `${geminiRules.path} (${geminiRules.status === 'active' ? 'active' : 'not created yet'})`, 'After changing your rules: node scripts/gemini-rules.mjs'),
    line('Codex rule sheet', `${codexRules.path} (${codexRules.status === 'active' ? 'active' : 'not created yet'})`, 'After changing your rules: node scripts/codex-rules.mjs'),
    line('Knowledge triggers', `${constitution.path} (${{ active: 'active', bundled: 'bundled, not imported by your CLAUDE.md yet', missing: 'not found' }[constitution.status]})`,
      'Keep private playbooks outside this clone, and give each one a row with its absolute path in Section 8.'),
    line('Model policy', modelPolicy.status === 'custom_resolver' ? `${modelPolicy.resolver} (custom resolver, which manages the policy file)`
      : modelPolicy.status === 'missing' ? (modelPolicy.resolver ? `${modelPolicy.resolver} (resolver not found, so no new worker can start)` : 'none')
        : `${modelPolicy.path} (${modelPolicy.status === 'active' ? 'active' : 'bundled, not linked'})`, modelPolicy.fallback && `Workers run on ${modelPolicy.fallback}`),
    line('Switchboard data', g.dataDir.path),
    line('Full guide', `${g.docsPath.path}${g.docsPath.exists ? '' : ' (not found)'}`)].join('\n');
}

function service() {
  const node = fs.realpathSync(process.execPath), main = path.join(ROOT, 'server', 'main.ts');
  if (process.platform === 'darwin') {
    const x = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    return `To keep it running in the background (optional), save this as ~/Library/LaunchAgents/switchboard.plist:

<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>switchboard</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(main)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>

then: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/switchboard.plist`;
  }
  if (launcher() !== 'systemd') return 'There is no systemd user session here, so nothing restarts it by itself: start it with npm start, for example inside tmux.';
  return `To keep it running in the background (optional), save this as ~/.config/systemd/user/switchboard.service:

[Unit]
Description=Switchboard
[Service]
ExecStart="${node}" "${main}"
Restart=always
[Install]
WantedBy=default.target

then: systemctl --user daemon-reload && systemctl --user enable --now switchboard`;
}

console.log(`Switchboard setup, on ${osName} with Node ${process.versions.node}. Sessions will run as: ${launcherText(launcher())}.`);
if (osName === 'WSL') console.log('This looks like WSL 1. Switchboard is meant for WSL 2: in PowerShell, wsl --set-version <distro> 2.');
if (!find('git')) console.log('git is not installed. Claude works better with it.');

heading('1. The AI tools');
console.log(`${ANY_ONE}\n`);
const on = [];
for (const t of TOOLS) {
  const at = find(t.bin);
  if (at) { console.log(`${t.name}: already installed (${at}).`); on.push({ ...t, fresh: false }); continue; }
  if (await yes(`${t.name} is not installed (${t.use}). Install it?`) && await install(t)) on.push({ ...t, fresh: true });
}
const has = (bin) => on.some((t) => t.bin === bin), note = reviewNote(has);
if (note) console.log(`\n${note}`);
if (process.platform === 'linux' && !find('bwrap') && (has('agy') || has('codex'))) console.log(`
Warning: bubblewrap (bwrap) is not installed. The 3-seat council needs it: without it the Codex and Gemini seats do not run. Everything else works. Install it yourself with one of:

    sudo apt install bubblewrap
    sudo dnf install bubblewrap`);

heading('2. Signing in');
for (const t of on) {
  if (!(await yes(`${t.name}: sign in now?${t.fresh ? '' : ' (No if you already are.)'}`, t.fresh))) continue;
  if (t.note) console.log(t.note);
  if (!runHere(find(t.bin), t.signIn)) console.log(`That did not finish. Sign in later with: ${[t.bin, ...t.signIn].join(' ')}`);
}

heading('3. The starter brain (brain/, optional)');
let resolver = null;
const brain = noBrain(), linked = setting('SB_POLICY_RESOLVER');
if (brain) console.log(`The bundled brain is ${brain}.`);
if (linked) console.log(`Model policy already linked: ${linked}`);
else if (!brain && await yes('Let its model policy (brain/fleet/model-policy.json) choose what new workers run on?')) {
  // Asked the way the server asks it. A link that does not answer would stop every new worker, so it is not written.
  const r = spawnSync(process.execPath, [RESOLVER, 'stage', 'executor'], { encoding: 'utf8', timeout: 15_000 });
  let main; try { main = JSON.parse(r.stdout).main; } catch { /* no answer */ }
  if (main?.provider === 'claude' && main.alias && main.effort) { resolver = RESOLVER; console.log(`Workers will run on ${main.alias} at ${main.effort}.`); }
  else console.log(`Not linked: ${RESOLVER} gave no usable answer. Workers use SB_WORKER_MODEL and SB_WORKER_EFFORT.`);
}
if (!brain && rulesInUse()) console.log(`Standing rules already in use: ${OWN_RULES}`);
else if (!brain) {
  const again = fs.existsSync(NEW_RULES);
  console.log(`\nStanding rules for every boss. They are written to ${NEW_RULES}; a CLAUDE.md of yours is backed up and left as it is.`);
  if (await yes(again ? 'They were written before. Write them again, over that file?' : 'Write them?', !again)) {
    const name = await ask('What should the agents call you? (Enter for "the operator") ');
    // Called, not run as a command: there a name such as --undo would be an order.
    try {
      const rules = await import('../brain/install.mjs');
      rules.install(HOME, name, (line) => console.log(`  ${line}`));
      const merge = `To use them, copy the sections you want into ${OWN_RULES}, with the last line as it is.`;
      if (taken(OWN_RULES)) console.log(`\n${merge}`);
      else if (!(await yes('\nNo ~/.claude/CLAUDE.md exists yet. Activate the starter standing rules now?'))) console.log(`\nTo use them:   mv -n ${NEW_RULES} ${OWN_RULES}`);
      else {
        // Before the sheets below are written, so they have these rules in them from the start.
        try { rules.activate(HOME); console.log(`Active: ${OWN_RULES}\nTo undo:   mv -n ${OWN_RULES} ${NEW_RULES}`); } catch (e) {
          console.log(e.code === 'EEXIST' ? `\nNot activated: something is at ${OWN_RULES} by now. It was left as it is, and the new rules are still in ${NEW_RULES}.\n${merge}`
            : `\nNot activated: ${e.message}\nTo use them:   mv -n ${NEW_RULES} ${OWN_RULES}`);
        }
      }
    } catch (e) { console.log(`The standing rules were not installed: ${e.message}\nSetup goes on without them.`); }
    console.log('After any change to your CLAUDE.md, write the Gemini and Codex sheets again:   node scripts/gemini-rules.mjs; node scripts/codex-rules.mjs');
  }
}
if (has('agy')) {
  console.log('\nThe rule sheet for Gemini chats, from gemini/ and your ~/.claude/CLAUDE.md:');
  runHere(process.execPath, ['scripts/gemini-rules.mjs']);
}
if (has('codex')) {
  console.log('\nThe rule sheet for Codex chats, from codex/ and your ~/.claude/CLAUDE.md:');
  runHere(process.execPath, ['scripts/codex-rules.mjs']);
}

heading('4. Settings (.env)');
const before = readEnvFile();
const wanted = settings(on, resolver, asksBoss() ? await whichBoss() : undefined), autos = autoFeatures(resolver ?? linked);
if (Object.keys(autos).length && await yes('Enable automatic chat routing, quiet-chat progress checks, and topic filing via the bundled model policy?')) Object.assign(wanted, autos);
if (asksCodexMcp(has) && await yes('Enable the bundled Codex MCP server so Claude and Gemini chats can call codex_review and codex_run?')) wanted.SB_CODEX_MCP = '1';
const { text, added } = mergeDotenv(before, wanted);
if (added.length) {
  try { writeDotenv(DOTENV_FILE, text); console.log(`Added to ${DOTENV_FILE}: ${added.join(', ')}.`); } catch (e) {
    console.log(`Not written: ${e.message}. Add these lines to it yourself:\n\n${mergeDotenv('', Object.fromEntries(added.map((k) => [k, wanted[k]]))).text}`);
  }
} else console.log('Nothing to add.');

heading('5. The web page');
let ready = true;
if (built()) console.log('Already built.');
else if (await yes('Build it now?')) ready = (packages() || npm('ci')) && npm('run', 'build') && built();
else ready = false;
if (!ready) { console.log('\nThe page is not built. When you are ready: npm ci && npm run build'); process.exit(1); }

const port = setting('SB_PORT') || '3040';
heading('Done');
console.log(`Start it:   npm start\nThen open:  http://localhost:${port}/\n\n${filesCheatSheet(resolver)}\n\n${service()}`);
