// scripts/setup.mjs: its two read-only modes look and tell, and change nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const REPO = path.resolve(import.meta.dirname, '..');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-setup-')));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
// A copy of the parts setup uses, so this checkout's own .env and build neither show nor matter.
const root = path.join(dir, 'switchboard'), home = path.join(dir, 'home'), bin = path.join(dir, 'bin');
for (const d of ['scripts', 'server', 'gemini', 'codex', 'brain']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
fs.copyFileSync(path.join(REPO, 'package.json'), path.join(root, 'package.json'));
fs.mkdirSync(home); fs.mkdirSync(bin);
// Every program setup could start leaves a trace here instead of doing anything.
const ran = path.join(dir, 'ran');
for (const f of ['claude', 'npm', 'npx', 'curl', 'bash', 'git']) fs.writeFileSync(path.join(bin, f), `#!/bin/sh\necho ${f} "$@" >> '${ran}'\n`, { mode: 0o755 });
const setup = (...args: string[]) => spawnSync(process.execPath, [path.join(root, 'scripts', 'setup.mjs'), ...args], { encoding: 'utf8', input: '', env: { HOME: home, PATH: bin, SB_LAUNCHER: 'detached' } });
/** Every file under the copy and the home, with what is in it. */
const disk = () => [root, home].flatMap((d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).map((e) => { const f = path.join(e.parentPath, e.name); return [f, e.isFile() ? `${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, 'base64').length}` : 'dir']; }));

test('--check and --dry-run end well and change nothing on disk', () => {
  const before = disk();
  const check = setup('--check');
  assert.equal(check.status, 0, check.stderr);
  for (const re of [/Node +\d+\./, /Sessions run as +detached/, new RegExp(`claude +${bin}/claude`), /agy +(not installed|\/)/, new RegExp(`Starter brain +bundled: ${root}/brain$`, 'm'), /Model policy +not linked/, /Standing rules +not installed/, /\.env +none/, /Web page +not built/]) assert.match(check.stdout, re);
  const dry = setup('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Nothing was changed/);
  assert.doesNotMatch(check.stdout + dry.stdout, /Where your files and knowledge live/, 'that is for the end of a real run');
  assert.match(dry.stdout, /Claude Code: already installed/);
  assert.ok(dry.stdout.includes(`Model policy: offer to link ${root}/brain/fleet/lib/resolve-policy.mjs`));
  assert.match(dry.stdout, /Standing rules: offer to run: node brain\/install\.mjs/);
  assert.match(dry.stdout, /\.env: add SB_CLAUDE_BIN(, SB_\w+)*, SB_POLICY_RESOLVER\./);
  assert.match(dry.stdout, /npm run build/);
  assert.deepEqual(disk(), before);
  assert.equal(fs.existsSync(ran), false, 'no program was started');
});

test('what is there is found, a secret in .env is not shown, and settings already made are kept', () => {
  const env = path.join(root, '.env'), rules = path.join(home, '.claude'), policy = `${root}/brain/fleet/lib/resolve-policy.mjs`;
  fs.writeFileSync(env, 'SB_CLAUDE_BIN=/mine\nSB_SECRET=hush-hush\n');
  fs.mkdirSync(rules); fs.writeFileSync(path.join(rules, 'CLAUDE.switchboard-brain.md'), 'new');
  const before = disk();
  const check = setup('--check'), dry = setup('--dry-run');
  assert.match(check.stdout, /Standing rules +written, not in use yet: .*CLAUDE\.switchboard-brain\.md/);
  assert.match(check.stdout, /SB_CLAUDE_BIN, SB_SECRET/);
  assert.ok(!(check.stdout + dry.stdout).includes('hush-hush'));
  assert.match(dry.stdout, /\.env: add (SB_GEMINI_BIN, |SB_CODEX_BIN, )*SB_POLICY_RESOLVER\./);
  assert.deepEqual(disk(), before);
  // Linked, and the constitution imported by the owner's own rules: both are kept.
  fs.appendFileSync(env, `SB_POLICY_RESOLVER=${policy}\n`); fs.writeFileSync(path.join(rules, 'CLAUDE.md'), `Mine.\n@${root}/brain/fleet/constitution.md\n`);
  const linked = setup('--check').stdout, kept = setup('--dry-run').stdout;
  assert.ok(linked.includes(`linked: ${policy}\n`) && linked.includes(`in use: ${rules}/CLAUDE.md`));
  assert.match(kept, /Model policy: already linked .*, kept\./); assert.match(kept, /Standing rules: already in use, kept\./);
  assert.doesNotMatch(kept, /\.env: add .*SB_POLICY_RESOLVER/);
  assert.equal(fs.existsSync(ran), false);
});

test('the bundled brain is what is used: at a path with a space it is refused, as its installer does, and without it setup goes on', () => {
  for (const [name, brain, says] of [['with space', true, /not usable: move Switchboard to a path with no spaces first: .*with space/], ['no-brain', false, /not found at .*no-brain\/brain/]] as const) {
    const copy = path.join(dir, name);
    for (const d of ['scripts', 'server', ...(brain ? ['brain'] : [])]) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
    for (const mode of ['--check', '--dry-run']) {
      const r = spawnSync(process.execPath, [path.join(copy, 'scripts', 'setup.mjs'), mode], { encoding: 'utf8', input: '', env: { HOME: home, PATH: bin, SB_LAUNCHER: 'detached' } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, says, `${name} ${mode}`);
      assert.doesNotMatch(r.stdout, /SB_POLICY_RESOLVER\.|offer to (link|run)/);
    }
  }
  assert.equal(fs.existsSync(ran), false);
});

test('a name is only ever a name: --undo as the answer writes the rules and takes nothing away', async () => {
  const copy = path.join(dir, 'asked'), own = path.join(dir, 'asked-home'), claude = path.join(own, '.claude');
  for (const d of ['scripts', 'server', 'brain']) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
  fs.mkdirSync(path.join(copy, 'web', 'dist'), { recursive: true }); fs.writeFileSync(path.join(copy, 'web', 'dist', 'index.html'), ''); // built already
  fs.mkdirSync(own);
  const env = { HOME: own, PATH: bin, SB_LAUNCHER: 'detached' };
  assert.equal(spawnSync(process.execPath, [path.join(copy, 'brain', 'install.mjs'), 'Ada'], { env }).status, 0);
  const kept = () => ['switchboard-brain.added', 'rules/lean-code.md', 'rules/db-tables.md', 'rules/concurrency-locks.md', 'rules/ai-providers.md'].map((f) => fs.readFileSync(path.join(claude, f), 'utf8'));
  const before = kept();
  // The real wizard, told that its pipes are a terminal, and answered as it asks.
  const tty = 'data:text/javascript,process.stdin.isTTY=process.stdout.isTTY=true';
  const child = spawn(process.execPath, ['--import', tty, path.join(copy, 'scripts', 'setup.mjs')], { env, timeout: 30_000 });
  let out = '', seen = 0;
  child.stdout.setEncoding('utf8').on('data', (s) => {
    out += s;
    const q = out.slice(seen).match(/\[(?:Y\/n|y\/N)\] |\(Enter for "the operator"\) /);
    if (!q) return;
    const asked = out.slice(seen); seen = out.length;
    child.stdin.write(q[0].startsWith('(Enter') ? '--undo\n' : /Write them again/.test(asked) ? 'y\n' : 'n\n');
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, out);
  assert.match(out, /Wrote .*CLAUDE\.switchboard-brain\.md/); assert.doesNotMatch(out, /Removed|not installed: /);
  assert.ok(fs.readFileSync(path.join(claude, 'CLAUDE.switchboard-brain.md'), 'utf8').includes('The operator is --undo.'));
  assert.deepEqual(kept(), before);
  // It ends with where everything is, before how to keep it running.
  const sheet = out.slice(out.indexOf('Where your files and knowledge live'), out.search(/There is no systemd user session|To keep it running/));
  assert.ok(out.indexOf('\nDone\n') < out.indexOf(sheet) && sheet.startsWith('Where your files'), out);
  for (const [label, says] of [['Standing rules', `${claude}/CLAUDE.md (written, not active)`], ['', `Written to ${claude}/CLAUDE.switchboard-brain.md`],
    ['Gemini rule sheet', `${own}/.config/switchboard/gemini-rules.md (`], ['', 'After changing your rules: node scripts/gemini-rules.mjs'],
    ['Codex rule sheet', `${own}/.config/switchboard/codex-rules.md (`], ['', 'After changing your rules: node scripts/codex-rules.mjs'],
    ['Knowledge triggers', `${copy}/brain/fleet/constitution.md (bundled, not imported by your CLAUDE.md yet)`], ['Model policy', `${copy}/brain/fleet/model-policy.json (bundled, not linked)`], ['', 'Workers run on opus (high)'],
    ['Switchboard data', `${own}/.local/share/switchboard`], ['Full guide', `${copy}/docs/getting-started.md`]]) assert.ok(sheet.includes(`  ${label.padEnd(20)}${says}`), `${label}: ${says}\n${sheet}`);
  assert.match(sheet, /outside this clone, .*absolute path in Section 8/);
});

test('without Codex, both say who reviews instead; with it, neither does', () => {
  const says = /^Without Codex, code reviews and fact checks fall back to a fresh, read-only Claude Opus pass\.$/m;
  const at = path.join(dir, 'codex-or-not'), copy = path.join(at, 'switchboard'), script = path.join(copy, 'scripts', 'setup.mjs');
  for (const d of ['scripts', 'server']) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
  // Setup also looks in two system folders, whatever PATH says. Not in this copy, so a Codex of this computer's own is never seen.
  const source = fs.readFileSync(script, 'utf8'), system = ", '/opt/homebrew/bin', '/usr/local/bin']";
  assert.equal(source.split(system).length, 2, 'the system folders are where they were');
  fs.writeFileSync(script, source.replace(system, ']'));
  const run = (name: string, mode: string) => {
    const r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', input: '', env: { HOME: path.join(at, name, 'home'), PATH: path.join(at, name, 'bin'), SB_LAUNCHER: 'detached' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  for (const name of ['without', 'with']) for (const d of ['home', 'bin']) fs.mkdirSync(path.join(at, name, d), { recursive: true });
  const codex = path.join(at, 'with', 'bin', 'codex');
  for (const name of ['without', 'with']) fs.writeFileSync(path.join(at, name, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 }); // Claude is there both times
  fs.writeFileSync(codex, `#!/bin/sh\necho codex "$@" >> '${ran}'\n`, { mode: 0o755 });
  assert.match(run('without', '--check'), /^ +codex +not installed/m);
  assert.ok(run('with', '--check').includes(codex));
  for (const mode of ['--check', '--dry-run']) {
    assert.match(run('without', mode), says, mode);
    assert.doesNotMatch(run('with', mode), says, mode);
  }
  assert.equal(fs.existsSync(ran), false, 'no program was started');
});

test('with one provider only, setup says how that one works alone and points new chats at it', () => {
  const at = path.join(dir, 'one-provider'), copy = path.join(at, 'switchboard'), script = path.join(copy, 'scripts', 'setup.mjs');
  for (const d of ['scripts', 'server']) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace(", '/opt/homebrew/bin', '/usr/local/bin']", ']')); // as above: only what this test puts there
  const run = (tools: string[], mode: string, env: Record<string, string> = {}) => {
    const name = tools.join('-') || 'none', home = path.join(at, name, 'home'), bin = path.join(at, name, 'bin');
    for (const d of [home, bin]) fs.mkdirSync(d, { recursive: true });
    for (const t of tools) fs.writeFileSync(path.join(bin, t), `#!/bin/sh\necho ${t} "$@" >> '${ran}'\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', input: '', env: { HOME: home, PATH: bin, SB_LAUNCHER: 'detached', ...env } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  for (const [tools, boss, note] of [
    [['claude'], null, /^Without Codex, code reviews and fact checks fall back to a fresh, read-only Claude Opus pass\.$/m],
    [['agy'], 'gemini', /^Only Gemini is here: .*fresh, isolated, read-only Gemini Neon pass \(node scripts\/fresh-review\.mjs --provider gemini\)\.$/m],
    [['codex'], 'codex', /^Only Codex is here: .*fresh, isolated, read-only Codex Astra pass \(node scripts\/fresh-review\.mjs --provider codex\)\.$/m],
    [['claude', 'agy'], null, /^Without Codex, .*Claude Opus pass/m],
    [['claude', 'codex'], null, null], [['claude', 'agy', 'codex'], null, null],
    [[], null, /^No AI tool is installed yet\. Any one of the three is enough to run Switchboard standalone/m],
  ] as [string[], string | null, RegExp | null][]) {
    const what = tools.join('+') || 'none', check = run(tools, '--check'), dry = run(tools, '--dry-run');
    for (const out of [check, dry]) { if (note) assert.match(out, note, what); else assert.doesNotMatch(out, /^(Only|Without|No AI)/m, what); }
    assert.equal(/\.env: add .*SB_DEFAULT_BOSS/.test(dry), !!boss, `${what}: the switch is set only where there is one boss and it is not Claude`);
    assert.match(check, boss ? new RegExp(`New chats go to +claude, .*\\(setup would set SB_DEFAULT_BOSS=${boss}\\)`) : /New chats go to +claude, until the switch on the page is used$/m, what);
    assert.match(check, /Codex rules +not written yet/); assert.match(dry, /Codex rules \(when Codex is on\): run: node scripts\/codex-rules\.mjs/);
  }
  // One already chosen is kept, from the environment or from .env.
  for (const set of ['claude', '']) assert.doesNotMatch(run(['codex'], '--dry-run', { SB_DEFAULT_BOSS: set }), /add .*SB_DEFAULT_BOSS/); // an empty one counts: the server keeps it too
  assert.match(run(['codex'], '--check', { SB_DEFAULT_BOSS: '' }), /New chats go to +claude, until the switch on the page is used$/m);
  fs.writeFileSync(path.join(copy, '.env'), 'SB_DEFAULT_BOSS=gemini\n');
  assert.doesNotMatch(run(['codex'], '--dry-run'), /add .*SB_DEFAULT_BOSS/);
  assert.match(run(['codex'], '--check'), /New chats go to +gemini, until/);
  fs.writeFileSync(path.join(copy, '.env'), 'SB_DEFAULT_BOSS=codex\n'); // an empty one in the environment wins over the file, as in the server
  assert.match(run(['codex'], '--check', { SB_DEFAULT_BOSS: '' }), /New chats go to   claude, until the switch on the page is used$/m);
  assert.equal(fs.existsSync(ran), false, 'no program was started');
});

test('with Gemini and Codex but no Claude, setup asks who gets new chats, and keeps a choice already made', async () => {
  const at = path.join(dir, 'two-bosses'), copy = path.join(at, 'switchboard'), script = path.join(copy, 'scripts', 'setup.mjs'), dotenv = path.join(copy, '.env');
  for (const d of ['scripts', 'server', 'gemini', 'codex', 'brain']) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace(", '/opt/homebrew/bin', '/usr/local/bin']", ']')); // as above: only what this test puts there
  fs.mkdirSync(path.join(copy, 'web', 'dist'), { recursive: true }); fs.writeFileSync(path.join(copy, 'web', 'dist', 'index.html'), ''); // built already
  const own = path.join(at, 'home'), two = path.join(at, 'two'), three = path.join(at, 'three');
  for (const d of [own, two, three]) fs.mkdirSync(d);
  for (const [d, tools] of [[two, ['agy', 'codex']], [three, ['claude', 'agy', 'codex']]] as const) for (const t of tools) fs.writeFileSync(path.join(d, t), `#!/bin/sh\necho ${t} "$@" >> '${ran}'\n`, { mode: 0o755 });
  const env = { HOME: own, PATH: two, SB_LAUNCHER: 'detached' };
  const files = () => [copy, own].flatMap((d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).map((e) => { const f = path.join(e.parentPath, e.name); return [f, e.isFile() ? `${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, 'base64')}` : 'dir']; }));
  /** A read-only mode, which must leave every file as it was. */
  const look = (mode: string, more: Record<string, string> = {}) => {
    const before = files(), r = spawnSync(process.execPath, [script, mode], { encoding: 'utf8', input: '', env: { ...env, ...more } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(files(), before, `${mode} changed nothing`);
    return r.stdout;
  };
  /** The real wizard, as above: no to every offer, and `answers` in turn to the question about the boss. */
  const wizard = async (answers: string[], more: Record<string, string> = {}) => {
    const tty = 'data:text/javascript,process.stdin.isTTY=process.stdout.isTTY=true';
    const child = spawn(process.execPath, ['--import', tty, script], { env: { ...env, ...more }, timeout: 30_000 });
    let out = '', seen = 0, asked = 0;
    child.stdout.setEncoding('utf8').on('data', (s) => {
      out += s;
      const q = out.slice(seen).match(/\[(?:Y\/n|y\/N|gemini)\] /);
      if (!q) return;
      seen = out.length;
      child.stdin.write(q[0] === '[gemini] ' ? `${answers[asked++] ?? ''}\n` : 'n\n');
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, out);
    return { out, asked };
  };
  const boss = () => fs.readFileSync(dotenv, 'utf8').match(/^SB_DEFAULT_BOSS=.*$/gm);

  const check = look('--check'), dry = look('--dry-run');
  for (const out of [check, dry]) assert.match(out, /^Without Claude Code, no Claude chat or worker can run\. Gemini and Codex write code themselves/m);
  assert.match(check, /New chats go to +not chosen yet: Claude is not installed, so setup will ask Gemini or Codex \(default gemini\) and set SB_DEFAULT_BOSS$/m);
  assert.match(dry, /ask which boss they start with, Gemini or Codex \(default gemini\)/);
  assert.match(dry, /\.env: add .*SB_DEFAULT_BOSS\./);

  for (const [answers, want] of [[[''], 'gemini'], [['codex'], 'codex'], [['G'], 'gemini'], [['claude', 'c'], 'codex']] as const) { // anything else is asked again
    fs.rmSync(dotenv, { force: true });
    const { out, asked } = await wizard([...answers]);
    assert.equal(asked, answers.length, out);
    assert.deepEqual(boss(), [`SB_DEFAULT_BOSS=${want}`], out);
  }

  // A choice already made, in .env (even an empty line) or in the environment, is neither asked about nor changed.
  for (const line of ['SB_DEFAULT_BOSS=codex', 'SB_DEFAULT_BOSS=']) {
    fs.writeFileSync(dotenv, `${line}\n`);
    assert.doesNotMatch(look('--dry-run'), /ask which boss|add .*SB_DEFAULT_BOSS/);
    assert.doesNotMatch(look('--check'), /will ask Gemini or Codex/);
    assert.equal((await wizard([])).asked, 0);
    assert.deepEqual(boss(), [line]);
  }
  fs.rmSync(dotenv);
  for (const set of ['codex', '']) { // an empty one in the environment counts too
    assert.doesNotMatch(look('--dry-run', { SB_DEFAULT_BOSS: set }), /ask which boss|add .*SB_DEFAULT_BOSS/);
    assert.doesNotMatch(look('--check', { SB_DEFAULT_BOSS: set }), /will ask Gemini or Codex|would set SB_DEFAULT_BOSS/);
  }
  for (const more of [{ SB_DEFAULT_BOSS: 'codex' }, { SB_DEFAULT_BOSS: '' }, { PATH: three }] as Record<string, string>[]) { // with Claude here too, it stays the default
    fs.rmSync(dotenv, { force: true });
    assert.equal((await wizard([], more)).asked, 0);
    assert.equal(boss(), null);
  }
  assert.equal(fs.existsSync(ran), false, 'no program was started');
});

test('a flag it does not know, or no terminal to ask in, stops it before anything', () => {
  const before = disk();
  assert.equal(setup('--chek').status, 2);
  assert.equal(setup('--check', '--dry-run').status, 2);
  const blind = setup();
  assert.equal(blind.status, 1);
  assert.match(blind.stderr, /needs a terminal/);
  assert.deepEqual(disk(), before);
  assert.equal(fs.existsSync(ran), false);
});
