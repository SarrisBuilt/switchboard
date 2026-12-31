// What differs between Linux, macOS and WSL2 (server/platform.ts, dotenv.ts, env.ts, the council's box), and a real
// session under the detached launcher: started, outliving the daemon that started it, picked up again, still isolated.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claude } from './provider-fixtures.ts';
import { loadDotenv, mergeDotenv, parseDotenv, writeDotenv } from '../server/dotenv.ts';
import { UserError } from '../server/errors.ts';
import {
  SOCKET_PATH_MAX, assertSocketPathFits, defaultBin, defaultRunDir, defaultTerminal, ensureSafeRunDir, findOnPath, isAlive, isClaudeLine, isOurClaude, macScript,
  parsePsStart, parsePsUidCommand, procStart, resolveLauncher, sameStart, terminalArgs,
} from '../server/platform.ts';
// @ts-ignore: a plain .mjs script
import { box, buildSeatbeltProfile, sbpl } from '../scripts/lib/council-box.mjs';

// /tmp, not os.tmpdir(): macOS's own is too long for a socket.
const dir = fs.mkdtempSync('/tmp/sb-plat-');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const uid = process.getuid!();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn: () => any, what: string, ms = 10_000) => {
  for (const until = Date.now() + ms; ;) { const r = fn(); if (r) return r; if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await sleep(20); }
};

// ---------- the run dir ----------
test('the run dir is made private, and one that is not ours alone is refused', () => {
  const good = path.join(dir, 'a', 'run');
  ensureSafeRunDir(good, uid);
  assert.equal(fs.statSync(good).mode & 0o777, 0o700);
  ensureSafeRunDir(good, uid); // again: nothing to do
  const link = path.join(dir, 'link');
  fs.symlinkSync(good, link);
  assert.throws(() => ensureSafeRunDir(link, uid), (e: any) => e instanceof UserError && /symbolic link/.test(e.message));
  fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'));
  assert.throws(() => ensureSafeRunDir(path.join(dir, 'dangling'), uid), UserError);
  for (const mode of [0o777, 0o770, 0o755, 0o701]) {
    const open = path.join(dir, `open-${mode}`);
    fs.mkdirSync(open); fs.chmodSync(open, mode);
    assert.throws(() => ensureSafeRunDir(open, uid), /other users can get in .*chmod 700/, mode.toString(8));
    assert.equal(fs.statSync(open).mode & 0o777, mode, 'and is left as it was');
  }
  fs.writeFileSync(path.join(dir, 'file'), '');
  assert.throws(() => ensureSafeRunDir(path.join(dir, 'file'), uid), /not a folder/);
  assert.throws(() => ensureSafeRunDir(good, uid + 1), /belongs to another user/);
});

test('the folders above the run dir count too: none where another user could swap it for theirs', () => {
  const real = fs.realpathSync(dir);
  for (const mode of [0o777, 0o775, 0o757]) {
    const open = path.join(dir, `above-${mode}`), below = path.join(open, 'private');
    fs.mkdirSync(below, { recursive: true, mode: 0o700 }); fs.chmodSync(open, mode);
    assert.throws(() => ensureSafeRunDir(path.join(open, 'run'), uid), /other users can write to .*above it/, mode.toString(8));
    assert.throws(() => ensureSafeRunDir(path.join(below, 'deep', 'run'), uid), /other users can write to/, 'however far above');
    assert.deepEqual([fs.readdirSync(open), fs.readdirSync(below)], [['private'], []], 'and nothing is made there');
    fs.symlinkSync(below, path.join(dir, `via-${mode}`));
    assert.throws(() => ensureSafeRunDir(path.join(dir, `via-${mode}`, 'run'), uid), /other users can write to/, 'nor reached through a link');
  }
  const shared = path.join(dir, 'sticky'); fs.mkdirSync(shared); fs.chmodSync(shared, 0o1777);
  assert.equal(ensureSafeRunDir(path.join(shared, 'run'), uid), path.join(real, 'sticky', 'run'), 'sticky, as /tmp is');
  const own = fs.mkdtempSync('/tmp/sb-plat-'); // straight in the system's own
  try { assert.equal(ensureSafeRunDir(path.join(own, 'a', 'run'), uid), path.join(fs.realpathSync(own), 'a', 'run')); } finally { fs.rmSync(own, { recursive: true }); }
  // A link above it (macOS: /tmp) is followed, and the real path is the one to use.
  fs.symlinkSync(shared, path.join(dir, 'to-sticky'));
  assert.equal(ensureSafeRunDir(path.join(dir, 'to-sticky', 'run'), uid), path.join(real, 'sticky', 'run'));
  assert.throws(() => ensureSafeRunDir('/', uid), /root folder/);
});

test('the default run dir: as ever on Linux, private and short enough everywhere else', () => {
  const xdg = path.join(dir, 'xdg'); fs.mkdirSync(xdg);
  assert.equal(defaultRunDir(uid, { platform: 'linux', env: { XDG_RUNTIME_DIR: xdg } }), path.join(xdg, 'switchboard'));
  assert.equal(defaultRunDir(uid, { platform: 'linux', env: { XDG_RUNTIME_DIR: path.join(dir, 'gone') }, tmp: '/tmp' }), `/tmp/sb-${uid}`);
  assert.equal(defaultRunDir(501, { platform: 'darwin', env: { XDG_RUNTIME_DIR: xdg }, tmp: '/private/tmp' }), '/private/tmp/sb-501');
  const mac = defaultRunDir(501, { platform: 'darwin', env: {}, tmp: '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T' });
  assert.equal(mac, '/tmp/sb-501', "a socket would not fit under macOS's own temporary folder");
  assertSocketPathFits(path.join(mac, `${randomUUID()}.${Date.now().toString(36)}abcd.sock`));
});

test('a socket path is measured in bytes, and 100 is the most', () => {
  assertSocketPathFits('/'.padEnd(SOCKET_PATH_MAX, 'x'));
  assert.throws(() => assertSocketPathFits('/'.padEnd(SOCKET_PATH_MAX + 1, 'x')), (e: any) => e instanceof UserError && /SB_RUN/.test(e.message));
  assert.throws(() => assertSocketPathFits('/'.padEnd(60, 'é')), /119 bytes/);
});

// ---------- the AI tools ----------
test('a tool is found on the PATH, then where the installers put things; a setting wins over all of it', () => {
  const at = path.join(dir, 'bins'), home = path.join(at, 'home'), on = path.join(at, 'path');
  const put = (d: string, name: string, mode = 0o755) => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name), '#!/bin/sh\n', { mode }); return path.join(d, name); };
  const tool = 'sb-test-tool', own = path.join(home, '.local/bin', tool); // a name no computer has
  assert.equal(defaultBin(tool, home, [on]), own, 'nowhere: the usual place, so a message can name it');
  const npm = put(path.join(home, '.npm-global/bin'), tool);
  assert.equal(defaultBin(tool, home, [on]), npm);
  put(path.dirname(own), tool, 0o644);
  assert.equal(defaultBin(tool, home, [on]), npm, 'a file that cannot be run is not it');
  fs.chmodSync(own, 0o755);
  assert.equal(defaultBin(tool, home, [on]), own);
  const first = put(on, tool);
  assert.equal(defaultBin(tool, home, ['', 'relative', on]), first);
  // Homebrew's folder and the system's come last. Looked for, not made: whether this computer has them is its own affair.
  const looked: string[] = [], was = fs.accessSync;
  try { fs.accessSync = ((f: string) => { looked.push(f); if (f !== '/opt/homebrew/bin/claude') throw new Error('not here'); }) as typeof fs.accessSync; defaultBin('claude', home, [on]); } finally { fs.accessSync = was; }
  assert.deepEqual(looked.map((f) => path.dirname(f)).slice(0, 4), [on, path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'), '/opt/homebrew/bin']);

  // As the server reads it: each tool where it is, by the names Google's tool and the others go by, unless a setting names one.
  for (const t of ['claude', 'agy']) put(on, t);
  const codex = put(path.join(home, '.npm-global/bin'), 'codex');
  const read = (more: Record<string, string>) => JSON.parse(spawnSync(process.execPath, ['-e', `import(${JSON.stringify(path.resolve(import.meta.dirname, '..', 'server', 'config.ts'))}).then(({ config: c }) => console.log(JSON.stringify([c.claudeBin, c.geminiBin, c.codexBin])))`],
    { encoding: 'utf8', env: { HOME: home, PATH: on, SB_NO_DOTENV: '1', ...more } }).stdout);
  assert.deepEqual(read({}), [path.join(on, 'claude'), path.join(on, 'agy'), codex]);
  assert.deepEqual(read({ SB_CLAUDE_BIN: '/mine/claude', SB_GEMINI_BIN: 'agy-beta', SB_CODEX_BIN: '/not/there' }), ['/mine/claude', 'agy-beta', '/not/there'], 'taken as it is, there or not');
});

// ---------- the launcher ----------
test('the launcher: a setting decides, else systemd only where its user manager answers', () => {
  const at = (platform: NodeJS.Platform, probe: boolean, SB_LAUNCHER?: string) => resolveLauncher({ platform, probe: () => probe, env: { SB_LAUNCHER } });
  assert.deepEqual([at('linux', true), at('linux', false), at('darwin', true), at('freebsd', true)], ['systemd', 'detached', 'detached', 'detached']);
  assert.deepEqual([at('linux', true, 'detached'), at('linux', false, 'systemd'), at('linux', false, '')], ['detached', 'systemd', 'detached']);
  assert.throws(() => at('linux', true, 'docker'), UserError);
});

// ---------- processes ----------
test('ps output is read strictly', () => {
  assert.equal(parsePsStart('Mon Dec  7 09:05:01 2026    \n'), 'Mon Dec 7 09:05:01 2026');
  for (const bad of ['', '\n', 'STARTED\n', 'ps: illegal option -- o', 'Mon Dec 7 2026']) assert.equal(parsePsStart(bad), null, bad);
  assert.deepEqual(parsePsUidCommand('  501 /Users/a/.local/bin/claude --resume x \n'), { uid: 501, command: '/Users/a/.local/bin/claude --resume x' });
  for (const bad of ['', '\n', ',command=\n  501\n', 'claude 501']) assert.equal(parsePsUidCommand(bad), null, bad);
  for (const [line, ours] of [
    ['501 claude', true], ['501 /Users/a/.local/bin/claude --resume x', true], ['  501 /Users/a/.local/share/claude/versions/2.1.330 -p', true],
    ['502 claude', false], ['0 /usr/local/bin/claude', false], ['501 vim claude.md', false], ['501 /bin/zsh', false], ['5011 claude', false], ['', false],
  ] as const) assert.equal(isClaudeLine(line, 501), ours, line);
});

test('the start time from ps, as Claude writes it on macOS, is told from another; ticks and a date are no proof either way', () => {
  assert.equal(sameStart('Mon Dec  7 09:05:01 2026', 'Mon Dec 7 09:05:01 2026'), true);
  assert.equal(sameStart('Mon Dec  7 09:05:01 2026', 'Mon Dec 7 09:05:02 2026'), false);
  assert.deepEqual([sameStart('123', '123'), sameStart('123', '124'), sameStart('123', 'Mon Dec 7 09:05:01 2026')], [true, false, true]);
});

test('a live process, a finished one and a pid that is another\'s now', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const start = procStart(child.pid!);
  assert.ok(start);
  assert.deepEqual([isAlive(child.pid!), isAlive(child.pid!, start), isAlive(child.pid!, process.platform === 'linux' ? '1' : 'Mon Dec 7 09:05:01 2020')], [true, true, false]);
  assert.equal(isOurClaude(child.pid!, uid), false);
  const real = execFileSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  assert.ok(parsePsStart(real), "this computer's own ps is understood");
  assert.equal(parsePsUidCommand(execFileSync('ps', ['-ww', '-o', 'uid=', '-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' }))?.uid, uid);
  const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGKILL'); await gone;
  assert.deepEqual([isAlive(child.pid!), isAlive(child.pid!, start)], [false, false]);
});

test('where there is no /proc, ps is asked, and says the same', async () => {
  const claudeHere = path.join(dir, 'claude'); // a process whose arguments name claude, as ps and /proc both show it
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', claudeHere], { stdio: 'ignore' });
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `Object.defineProperty(process, 'platform', { value: 'darwin' });
      const p = await import(${JSON.stringify(path.resolve(import.meta.dirname, '../server/platform.ts'))}), pid = ${child.pid}, start = p.procStart(pid);
      console.log(JSON.stringify([!!p.parsePsStart(start ?? ''), p.isAlive(pid, start), p.isAlive(pid, 'Mon Dec 7 09:05:01 2020'), p.isOurClaude(pid, ${uid}), p.isOurClaude(pid, ${uid + 1}), p.isOurClaude(process.pid, ${uid}), p.resolveLauncher({ env: {} })]));`], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), [true, true, false, true, false, false, 'detached']);
    assert.equal(isOurClaude(child.pid!, uid), true);
  } finally { child.kill('SIGKILL'); }
});

// ---------- terminals ----------
test('each terminal gets its own flags, and the default is one that is installed', () => {
  const run = ['bash', '-ic', "echo 'hi'; exec bash"];
  assert.deepEqual(terminalArgs('konsole', '/w d', run[2]), ['--new-tab', '--workdir', '/w d', '-e', ...run]);
  assert.deepEqual(terminalArgs('/usr/bin/gnome-terminal', '/w d', run[2]), ['--tab', '--working-directory=/w d', '--', ...run]);
  assert.deepEqual(terminalArgs('kitty', '/w d', run[2]), ['--directory', '/w d', ...run]);
  assert.deepEqual(terminalArgs('alacritty', '/w d', run[2]), ['--working-directory', '/w d', '-e', ...run]);
  assert.deepEqual(terminalArgs('xterm', '/w d', run[2]), ['-e', ...run]);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  assert.deepEqual([defaultTerminal('darwin', [bin]), defaultTerminal('linux', [bin])], ['Terminal', 'konsole']);
  fs.writeFileSync(path.join(bin, 'xterm'), '', { mode: 0o755 }); fs.writeFileSync(path.join(bin, 'kitty'), '', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'konsole'), '', { mode: 0o644 }); // not executable
  assert.equal(defaultTerminal('linux', [bin]), 'kitty');
  assert.equal(findOnPath('kitty', ['', '.', bin]), path.join(bin, 'kitty'));
});

test('the macOS terminal script removes itself and runs the command as it was given', () => {
  const work = path.join(dir, `it's "a" $(folder)`); fs.mkdirSync(work);
  const file = path.join(dir, 'open.command');
  fs.writeFileSync(file, macScript(work, `printf '%s|%s' "$PWD" 'say "x" $HOME'; exit`, process.env.PATH), { mode: 0o700 });
  assert.equal(execFileSync(file, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), `${fs.realpathSync(work)}|say "x" $HOME`);
  assert.equal(fs.existsSync(file), false);
});

// ---------- the council's box ----------
test('the macOS box: nothing written outside the folders given, and no name can break out of the profile', () => {
  const p = buildSeatbeltProfile(['/private/tmp/council-1', '/Users/a/.codex']);
  assert.ok(p.startsWith('(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "/private/tmp/council-1") (subpath "/Users/a/.codex") (literal "/dev/null"))\n'));
  assert.equal(p.match(/allow file-write/g)!.length, 1);
  assert.equal(sbpl('/a/b"c\\d'), '"/a/b\\"c\\\\d"');
  const evil = buildSeatbeltProfile(['/x") (allow file-write* (subpath "/']);
  assert.ok(evil.includes('(subpath "/x\\") (allow file-write* (subpath \\"/")'), 'still one string');
  for (const bad of ['/a\nb', '/', '/a/..', 'relative', '']) assert.throws(() => buildSeatbeltProfile([bad]), /./, bad);
});

test('a seat is boxed or does not run', () => {
  const seat = { own: '/home/a/.codex', bin: '/opt/codex', tmp: dir };
  const b = box({ ...seat, keepTmp: true }, 'linux', () => '/usr/bin/bwrap');
  assert.equal(b.cmd, 'bwrap');
  assert.deepEqual(b.args.slice(0, 3), ['--ro-bind', '/', '/']);
  assert.ok(b.args.includes('--unshare-pid') && b.args.at(-1) === seat.bin);
  assert.ok(!box(seat, 'linux', () => '/usr/bin/bwrap').args.includes(dir), 'its folder is shown only when asked');
  assert.throws(() => box(seat, 'linux', () => null), /bwrap is not installed/);
  assert.throws(() => box(seat, 'freebsd'), /does not run without one/);
  if (!fs.existsSync('/usr/bin/sandbox-exec')) assert.throws(() => box(seat, 'darwin'), /sandbox-exec is missing/);
});

// ---------- .env ----------
test('.env: comments, quotes, and lines that are nothing', () => {
  const bad: number[] = [];
  const text = ['# a comment', 'SB_PORT=3041', '', ' SB_A = spaced value  # why', "SB_B='it is # $HOME'", 'SB_C="two\\nlines \\"q\\" \\\\ # in"  # out',
    'SB_CMD=echo {"model":"sonnet","effort":"low"}', 'SB_HASH=a#b', 'SB_EMPTY=', 'SB_NONE= # nothing', 'export SB_X=1', 'no equals', 'SB_OPEN="never closed', '1BAD=x', '__proto__=p', 'SB_PORT=3042'].join('\r\n');
  const got = parseDotenv(text, (n) => bad.push(n));
  assert.deepEqual(Object.entries(got), Object.entries({ SB_PORT: '3042', SB_A: 'spaced value', SB_B: 'it is # $HOME', SB_C: 'two\nlines "q" \\ # in',
    SB_CMD: 'echo {"model":"sonnet","effort":"low"}', SB_HASH: 'a#b', SB_EMPTY: '', SB_NONE: '', ['__proto__']: 'p' }));
  assert.deepEqual(bad, [11, 12, 13, 14]);
});

test('.env never changes what the environment has, and can be turned off', () => {
  const file = path.join(dir, 'dotenv');
  fs.writeFileSync(file, 'SB_ONE=file\nSB_TWO=file\nSB_THREE=file\n');
  const env: NodeJS.ProcessEnv = { SB_ONE: 'mine', SB_TWO: '' };
  loadDotenv(file, env);
  assert.deepEqual(env, { SB_ONE: 'mine', SB_TWO: '', SB_THREE: 'file' });
  const off = { SB_NO_DOTENV: '1' }; loadDotenv(file, off); assert.deepEqual(off, { SB_NO_DOTENV: '1' });
  const none = {}; loadDotenv(path.join(dir, 'no-such-file'), none); assert.deepEqual(none, {});
});

test('.env is only ever added to, and what is written reads back the same', () => {
  const odd = { SB_P: '/plain/path', SB_Q: '/a b/"c"\\d # e', SB_R: "it's\n$x" };
  const { text, added } = mergeDotenv('# mine\nSB_P=old', { ...odd, SB_P: 'new' });
  assert.ok(text.startsWith('# mine\nSB_P=old\n'));
  assert.deepEqual(added, ['SB_Q', 'SB_R']);
  assert.deepEqual(parseDotenv(text), { ...odd, SB_P: 'old' });
  assert.deepEqual(mergeDotenv(text, odd), { text, added: [] });
});

test('.env is written private and whole, and a link in its place is left alone', (t) => {
  const d = path.join(dir, 'write'), file = path.join(d, '.env'), elsewhere = path.join(d, 'elsewhere'); fs.mkdirSync(d);
  fs.symlinkSync(elsewhere, `${file}.tmp`); // a guessed name, waiting: never followed
  writeDotenv(file, 'A=1\n'); fs.chmodSync(file, 0o644); writeDotenv(file, 'A=2\n');
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).mode & 0o777, fs.existsSync(elsewhere)], ['A=2\n', 0o600, false]);
  const before = fs.readdirSync(d).sort();
  const m = t.mock.method(fs, 'renameSync', () => { throw new Error('disk trouble'); });
  assert.throws(() => writeDotenv(file, 'A=3\n'), /disk trouble/); m.mock.restore();
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(d).sort()], ['A=2\n', before], 'a failure leaves the old one and nothing else');
  fs.writeFileSync(elsewhere, 'A=mine\n'); fs.rmSync(file); fs.symlinkSync(elsewhere, file);
  assert.throws(() => writeDotenv(file, 'A=4\n'), /symbolic link/);
  assert.deepEqual([fs.readFileSync(elsewhere, 'utf8'), fs.lstatSync(file).isSymbolicLink()], ['A=mine\n', true]);
});

// ---------- the login environment ----------
test('the login environment is read between its marks, whatever the login files print', async () => {
  const { parseMarkedEnv, loginShell } = await import('../server/env.ts');
  const m = '\u0000__SWITCHBOARD_ENV__\u0000';
  assert.deepEqual(parseMarkedEnv(`welcome!\n${m}{"A":"1\\n2"}${m}bye`), { A: '1\n2' });
  for (const bad of ['', 'welcome!', `${m}{"A":"1"}`, `${m}{"A":${m}`]) assert.equal(parseMarkedEnv(bad), null);
  assert.equal(loginShell('/bin/sh'), '/bin/sh');
  assert.match(loginShell('/usr/bin/fish'), /(^|\/)(bash|sh)$/);
  // For real, with a login file that prints, asks, and sets something.
  const home = path.join(dir, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.bash_profile'), 'echo hello; read -r answer; export FROM_LOGIN="a b"; export CLAUDE_X=1\n');
  const out = execFileSync(process.execPath, ['-e', `import(${JSON.stringify(path.resolve(import.meta.dirname, '../server/env.ts'))}).then(async (m) => console.log(JSON.stringify(await m.loginEnv())))`],
    { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, SHELL: findOnPath('bash')!, TERM: 'xterm-256color' } });
  const env = JSON.parse(out);
  assert.deepEqual([env.FROM_LOGIN, env.CLAUDE_X, env.TERM], ['a b', undefined, 'xterm-256color']);
});

// ---------- a session under the detached launcher ----------
test('detached: a worker starts isolated, outlives a killed daemon, and is picked up again', async (t: TestContext) => {
  const at = (f: string) => path.join(dir, f);
  fs.writeFileSync(at('fixture.mjs'), claude.replace(/^#!.*\n/, ''));
  fs.writeFileSync(at('claude.mjs'), `#!${process.execPath}\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(at('seen.json'))}, JSON.stringify({ args: process.argv.slice(2), env: process.env, shim: process.ppid }));\nawait import('./fixture.mjs');\n`, { mode: 0o755 });
  fs.writeFileSync(at('available'), 'yes');
  const id = randomUUID();
  Object.assign(process.env, { SB_NO_DOTENV: '1', SB_LAUNCHER: 'detached', SB_DATA: at('data'), SB_RUN: at('run'), SB_CWD: dir, SB_CLAUDE_DIR: at('claude-home'), SB_CLAUDE_BIN: at('claude.mjs'),
    SB_CLAUDE_ARGS: '--mcp-config /nope.json', SB_POLICY_RESOLVER: '', SOURCE: at('journal.jsonl'), AVAILABLE: at('available'), CLAUDE_CODE_ARTIFACT: '1' });
  // The daemon that starts it: a process of its own, in its own group, killed outright as soon as the worker runs.
  const url = (f: string) => JSON.stringify(path.resolve(import.meta.dirname, '..', 'server', f));
  const daemon = spawn(process.execPath, ['--input-type=module', '-e', `
    const { Engine } = await import(${url('engine.ts')}); const { Registry } = await import(${url('registry.ts')}); const { prefs } = await import(${url('db.ts')});
    prefs.set(${JSON.stringify(id)}, { created_by: 'ui', cwd: ${JSON.stringify(dir)}, worker_of: ${JSON.stringify(randomUUID())} });
    const rt = await new Engine(new Registry()).start(${JSON.stringify(id)}, { resume: false, cwd: ${JSON.stringify(dir)}, launch: { model: null, effort: null, mode: null } });
    console.log('up ' + rt.pid); setInterval(() => {}, 1000);`], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; daemon.stdout.on('data', (d) => { out += d; });
  const ended = new Promise((r) => daemon.once('exit', r));
  let shim = 0;
  t.after(() => { for (const p of [-daemon.pid!, shim]) if (p) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } });
  const pid = Number((await waitFor(() => out.match(/up (\d+)/), 'the worker', 20_000))[1]);
  const seen = JSON.parse(await waitFor(() => fs.existsSync(at('seen.json')) && fs.readFileSync(at('seen.json'), 'utf8'), 'its arguments'));
  shim = seen.shim;

  const { assertWorkerLaunch } = await import('../server/launch.ts');
  assertWorkerLaunch(seen.args, seen.env); // one fixed tool list, strict, no tool servers, no page tool
  assert.ok(!seen.args.includes('--mcp-config') && seen.args.includes('--strict-mcp-config'));
  assert.equal(seen.env.CLAUDE_CODE_ARTIFACT, undefined);
  const files = fs.readdirSync(at('run'));
  assert.ok(files.some((f) => f.endsWith('.sock')) && !files.some((f) => f.endsWith('.cfg.json')), 'the launch file is gone once read');
  assert.equal(Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(shim)], { encoding: 'utf8' })), shim, 'the shim leads a group of its own');

  process.kill(-daemon.pid!, 'SIGKILL'); await ended;
  await sleep(200);
  assert.deepEqual([isAlive(shim), isAlive(pid)], [true, true], 'the session outlives it');

  const { Engine } = await import('../server/engine.ts');
  const { Registry } = await import('../server/registry.ts');
  const engine = new Engine(new Registry());
  await engine.recover();
  assert.equal(engine.runtimes.get(id)?.pid, pid, 'the next daemon finds the same process');
  const turn = new Promise<any>((r) => engine.on('turn', (_id: string, e: any) => r(e)));
  await engine.send(id, { uuid: randomUUID(), text: 'Hello', images: [] }, { resume: true, cwd: dir });
  assert.equal((await turn).error, false, 'and talks to it');
  await engine.stop(id);
  await waitFor(() => !isAlive(shim) && !isAlive(pid), 'both to end');
});

test('detached: a session that cannot start says so without naming systemd, and leaves no launch file', async () => {
  const { Engine } = await import('../server/engine.ts');
  const { Registry } = await import('../server/registry.ts');
  const { config } = await import('../server/config.ts');
  const engine = new Engine(new Registry()), id = randomUUID();
  await assert.rejects(engine.start(id, { resume: false, cwd: path.join(dir, 'no-such-folder') }), /ENOENT/);
  assert.deepEqual([engine.runtimes.has(id), fs.readdirSync(config.runDir).filter((f) => f.startsWith(id))], [false, []]);
  const run = config.runDir;
  try {
    config.runDir = path.join(dir, 'x'.repeat(60));
    await assert.rejects(engine.start(id, { resume: false, cwd: dir }), /too long/);
    config.runDir = path.join(dir, `open-${0o777}`);
    await assert.rejects(engine.start(id, { resume: false, cwd: dir }), /not safe to use/);
    await assert.rejects(engine.recover(), /not safe to use/, 'nor are sockets in it believed');
  } finally { config.runDir = run; }
});
