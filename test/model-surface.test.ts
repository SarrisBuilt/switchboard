// What the models are told, held against what the hub does: the boss and council tools against their handlers and against
// the sheet that describes them, who does what, no long dashes, a size limit on every owned text, and the rule sheet of a
// Gemini chat (server/gemini-rules.ts) from a stale reading to the panel's Refresh.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import type { HealthSnapshot } from '../server/health.ts';
import { subsystemName } from '../web/src/health-view.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-surface-'));
const PUB = 'chat.example.com';
// Set before the server modules load: they read the environment once. The rules path is a decoy, so nothing here can reach the real sheet.
Object.assign(process.env, {
  SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude-home'), SB_CWD: dir,
  SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_GEMINI_RULES: path.join(dir, 'decoy-rules.md'), SB_GEMINI_BIN: path.join(dir, 'no-agy'), SB_POLICY_RESOLVER: path.join(dir, 'no-resolver.mjs'),
});
const { meta, prefs, authDb } = await import('../server/db.ts');
const { startServer, LOCKED_NOTE } = await import('../server/http.ts');
const { lockedGeminiPrompt, CODEX_FALLBACK_PROMPT } = await import('../server/provider.ts');
const { handoffIncomingNote, atomicJson, statePath } = await import('../server/provider-state.ts');
const { ORIGIN_KINDS } = await import('../server/transcript.ts');
const { branchNote } = await import('../server/engine.ts');
const { fileNote } = await import('../server/files.ts');
const { WORKER_TOOLS } = await import('../server/worker-policy.ts');
const { HealthBoard, subsystemLabel } = await import('../server/health.ts');
const { Effects } = await import('../server/effects.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { config } = await import('../server/config.ts');
const { renderGeminiRules, checkGeminiRules, writeGeminiRules, rulesHealthItem, rulesMonitor, defaultRulesSources, renderCodexRules } = await import('../server/gemini-rules.ts');
const auth = await import('../server/auth.ts');
const crew = await import('../server/crew.ts');

const alive = setInterval(() => {}, 1000); // no timer under test holds a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });

const root = path.resolve(import.meta.dirname, '..');
const text = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
type Tool = { name: string; description: string; inputSchema: { properties: Record<string, any>; required?: string[] } };

/** What an MCP script answers to tools/list, asked over its own stdio as a model's client does. */
async function toolsOf(script: string): Promise<Tool[]> {
  const child = spawn(process.execPath, [path.join(root, 'scripts', script)], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: dir, COUNCIL_DIR: path.join(dir, 'council') } });
  const gone = once(child, 'exit');
  const lines = readline.createInterface({ input: child.stdout });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Tool[]>((done, fail) => {
      timer = setTimeout(() => fail(new Error(`${script} did not list its tools in time`)), 10_000);
      child.once('error', fail);
      child.once('exit', (code) => fail(new Error(`${script} ended early (${code})`)));
      lines.on('line', (l) => { const m = JSON.parse(l); if (m.id === 2) done(m.result.tools); });
      for (const m of [{ id: 1, method: 'initialize', params: {} }, { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' }]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    });
  } finally {
    clearTimeout(timer); lines.close(); child.kill('SIGKILL');
    await gone;
  }
}
const [bossTools, councilTools] = await Promise.all([toolsOf('boss-mcp.mjs'), toolsOf('council-mcp.mjs')]);
const names = (tools: Tool[]) => tools.map((t) => t.name).sort();
const boss = (name: string) => bossTools.find((t) => t.name === name)!;
const ALL_TOOLS = [...names(bossTools), ...names(councilTools)];
const bossMd = text('gemini/boss.md'), toolsMd = text('gemini/tools.md');
const codexBossMd = text('codex/boss.md'), codexToolsMd = text('codex/tools.md');
/** One `## ` section of a sheet, from its heading to the next one. */
const section = (md: string, heading: string) => { const s = md.split(/^(?=## )/m).find((x) => x.startsWith(heading)); assert.ok(s, `${heading} is there`); return s; };
/** Every name a text gives a tool: what stands in backticks, and any bare word_with_underscores. */
const namesIn = (md: string) => [...new Set([...[...md.matchAll(/`([a-z][a-z_]*)`/g)].map((m) => m[1]), ...(md.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])])].sort();
const namesNoTool = (what: string, s: string) => { for (const t of ALL_TOOLS) assert.doesNotMatch(s, new RegExp(`\\b${t}\\b`), `${what} names ${t}`); };

// Read from the source: loading the script would start the server.
const seatNote = text('scripts/council-mcp.mjs').match(/const SEAT_NOTE = `([^`]+)`/)?.[1];
assert.ok(seatNote, 'the council\'s seat note is where it was');

// Every text Switchboard writes for a model, made from fixtures, with the most characters it may take. A text that has to
// grow past its limit gets a new one on purpose: each of these is paid for in every chat that carries it.
const beat = { every: 30, prompt: '', until: Date.UTC(2026, 11, 22, 23, 59), next: 0 };
const SURFACES: Record<string, [text: string, max: number]> = {
  // Raised on purpose on the day a boss could work with no other provider installed: each sheet now says how.
  'gemini/boss.md': [bossMd, 3900],
  'gemini/tools.md': [toolsMd, 7300],
  'codex/boss.md': [codexBossMd, 3000],
  'codex/tools.md': [codexToolsMd, 4800],
  'boss tools': [JSON.stringify(bossTools), 3300],
  'council tools': [JSON.stringify(councilTools), 1850],
  SEAT_NOTE: [seatNote, 750],
  'progress rubric': [text('server/progress-rubric.txt'), 3000],
  'filing rubric': [text('server/filing-rubric.txt'), 2450],
  'route rubric': [text('server/route-rubric.txt'), 2900],
  LOCKED_NOTE: [LOCKED_NOTE, 580],
  'locked Gemini prompt': [lockedGeminiPrompt('A'.repeat(24)), 260],
  CODEX_FALLBACK_PROMPT: [CODEX_FALLBACK_PROMPT, 690],
  'branch note, forking': [branchNote('id', true), 880],
  'branch note, resumed': [branchNote('id', false), 800],
  workerBrief: [crew.workerBrief(''), 375],
  workerFollowUp: [crew.workerFollowUp(''), 360],
  workerRetryNote: [crew.workerRetryNote('503 Service Unavailable', 1, 3), 680],
  'finish note, no text': [crew.finishNote('w', 'id', { text: '' }), 155],
  'finish note, a report': [crew.finishNote('w', 'id', { text: 'Done' }), 155],
  'finish note, an error': [crew.finishNote('w', 'id', { error: true }), 155],
  'finish note, stopped': [crew.finishNote('w', 'id', { stopped: true }), 155],
  'finish note, cut': [crew.finishNote('w', 'id', { text: 'x'.repeat(20_000), transcriptPath: '/t.jsonl' }), crew.FINISH_TEXT_MAX + 135],
  'finish note, past the deadline': [crew.finishNote('w', 'id', { text: 'Done', incomplete: true, bgTimedOut: { requested: ['build'], failed: ['watch'] } }), 290],
  attentionNote: [crew.attentionNote('w', 'id', [{ requestId: 'q', tool: 'ExitPlanMode' }]), 220],
  beatNote: [crew.beatNote(beat), 190],
  setupNote: [crew.setupNote(''), 155],
  fileNote: [fileNote([{ id: 'a', name: 'a.pdf', size: 1, path: '/a.pdf' }, { id: 'b', name: 'b.pdf', size: 1, path: '/b.pdf' }]), 140],
  ...Object.fromEntries([undefined, ...ORIGIN_KINDS].map((kind) => [`handoff note, ${kind ?? 'unknown'}`, [handoffIncomingNote(kind && { kind }, false, true), 185]])),
};

// ---------- the boss tools and their handlers ----------
test('every boss tool has a handler in the hub, and every handler a tool', () => {
  const body = text('server/http.ts').match(/async function crewCall\([\s\S]*?default: throw new UserError\('No such tool\.'\)/)?.[0];
  assert.ok(body, 'crewCall is where it was');
  assert.deepEqual([...body.matchAll(/^ +case '([^']+)':/gm)].map((m) => m[1]).sort(), names(bossTools));
});

test('the limits a boss tool states are the ones the hub holds', () => {
  assert.equal(Number(boss('start_worker').description.match(/At most (\d+) workers per chat/)?.[1]), crew.MAX_WORKERS);
  const { every_minutes: every, hours, prompt } = boss('set_heartbeat').inputSchema.properties;
  assert.deepEqual([every.minimum, every.maximum, hours.exclusiveMinimum, hours.maximum], [5, 720, 0, 12]);
  const ok = { every_minutes: every.minimum, hours: hours.maximum, prompt: 'x' }, sid = randomUUID();
  const set = (o: object) => crew.heartbeats.set(sid, { ...ok, ...o });
  try {
    for (const o of [{}, { every_minutes: every.maximum }, { hours: 0.01 }]) assert.doesNotThrow(() => set(o), JSON.stringify(o));
    for (const o of [{ every_minutes: every.minimum - 1 }, { every_minutes: every.maximum + 1 }]) assert.throws(() => set(o), /between 5 and 720/);
    for (const o of [{ hours: hours.exclusiveMinimum }, { hours: hours.maximum + 0.01 }]) assert.throws(() => set(o), /at most 12/);
    assert.equal(set({ prompt: 'x'.repeat(prompt.maxLength + 1) }).prompt.length, prompt.maxLength);
  } finally { crew.heartbeats.clear(sid); }
});

// ---------- the sheet and the tools ----------
test('the sheet names every crew and council tool, and none that does not exist', () => {
  // The other names these two sections may use: the servers themselves, and tools of the claude and codex servers, and what list_setups says of Claude.
  assert.deepEqual(namesIn(section(toolsMd, '## Your crew tools')).filter((n) => !['crew', 'claude_run', 'codex_review', 'claude_available'].includes(n)), names(bossTools));
  assert.deepEqual(names(councilTools), ['convene', 'council_result']);
  assert.deepEqual(namesIn(section(toolsMd, '## The council')).filter((n) => n !== 'council'), names(councilTools));
});

// ---------- who does what ----------
test('a worker is told of no boss or council tool, and of no MCP or Codex', () => {
  for (const [what, s] of [['the brief', crew.workerBrief('Fix bug')], ['a follow-up', crew.workerFollowUp('Add test')], ['a retry', crew.workerRetryNote('503 Service Unavailable', 1, 3)]]) {
    namesNoTool(what, s);
    assert.match(s, /^BRIDGE CALL from Gemini/);
    assert.match(s, /no MCP tools\)/);
    assert.match(s, /You write code and nothing else\./);
    assert.doesNotMatch(s.replace('no MCP tools', ''), /MCP|codex|astra/i, what);
  }
});

test('every text a worker is given lets it do a read-only review its task explicitly asks for', () => {
  const task = 'This is a read-only review of the parser.';
  for (const [what, s] of [['the brief', crew.workerBrief(task)], ['a follow-up', crew.workerFollowUp(task)], ['a retry', crew.workerRetryNote('503', 1, 3)]]) {
    const code = s.indexOf('You write code and nothing else.'), review = s.indexOf('The one exception: when the task explicitly asks for a read-only review, edit nothing and end with your findings only.');
    assert.ok(code >= 0 && review > code, `${what}: code is the rule, a review the exception`);
    assert.ok(review > s.indexOf('End with what you changed'), `${what}: it also stands over the report of changes`);
  }
  assert.match(text('server/http.ts'), /does: 'Writes code and nothing else, unless its task explicitly asks for a read-only review\./);
  assert.match(boss('start_worker').description, /unless the task explicitly asks for a read-only review/);
});

test('a locked chat is told of no boss or council tool, and that commands, files and search are out', () => {
  namesNoTool('the locked note', LOCKED_NOTE); namesNoTool('the locked Gemini prompt', lockedGeminiPrompt());
  assert.match(lockedGeminiPrompt(), /^You are Gemini on the owner's locked phone\./);
  assert.match(lockedGeminiPrompt('Max'), /^You are Max \(Gemini\) on the owner's locked phone\./);
  assert.match(LOCKED_NOTE, /You cannot run commands, read files, search /);
  assert.match(lockedGeminiPrompt(), /never try to run commands, read or write files, search the web, or start subagents\./);
  assert.match(LOCKED_NOTE, /request_unlock/);
});

test('the sheet keeps the split: Gemini is the boss, Claude writes code only, Astra reviews and fact-checks', () => {
  for (const say of [/you are Gemini, and you are the boss of this chat/, /The owner may have given each boss a name of its own\./, /- Gemini is the boss\. It orchestrates, verifies, .*has the final say\./,
    /- Claude writes code and nothing else\./, /Claude never orchestrates, verifies, writes text for other people, makes changes or decides what ships\./,
    /- OpenAI Codex \(Astra\) reviews the code Claude writes before it is used/, /It never orchestrates, writes text for other people, makes changes or decides what ships\./, /- Anything that goes out to other people is fact-checked by Astra/]) assert.match(bossMd, say);
  for (const say of [/`codex_review` on every piece of code Claude returns, before it is used\./, /for the fact check of anything that goes out/, /Never ask it to decide, verify, or write for a person\./,
    /A worker is Claude, so it writes code and nothing else\./, /have Astra review the code with `codex_review` before it is used/]) assert.match(toolsMd, say);
});

test('without Codex, the sheet a Gemini chat gets sends reviews to a fresh, read-only Claude Opus pass', () => {
  const { text: whole } = renderGeminiRules({ claudeMd: path.join(dir, 'no-CLAUDE.md') });
  for (const say of [/The sole exception, besides its council seat, is the fresh Claude Opus review pass/, /When Codex is not installed or unavailable, code reviews, plan checks and fresh fact checks go to a separate, fresh Claude Opus pass/,
    /Never reuse the coder's session\./, /Gemini still makes the final call\./, /`claude_run` with `allowed_tools` `\["Read","Grep","Glob"\]`, no `resume_session_id`/, /the `verifier` stage where the owner's rules name a model policy and that stage is Claude Opus, else `model: "opus"`/,
    /look at `list_setups` first: only when it shows the worker's model is Opus, start a new worker/, /never review on another model instead: tell the owner in one line that the Opus review fallback is unavailable/,
    /Apart from the Codex-unavailable Opus review fallback above, it is the one place Claude gives analysis here\./,
    /Never use the coder's session or worker chat for a review\./, /\(or a fresh, read-only Claude Opus review pass when Codex is not installed or unavailable\)/]) assert.match(whole, say);
});

test('without Claude, and with neither, the Gemini sheet says who writes the code and who checks it', () => {
  const { text: whole } = renderGeminiRules({ claudeMd: path.join(dir, 'no-CLAUDE.md') });
  for (const say of [/When Claude is not installed or unavailable but Codex is there, Gemini writes the code itself or with its own subagents\. Astra still checks plans/,
    /When neither Claude nor Codex is there, Gemini does not stop for want of a Claude worker/, /orchestrator, strategist, specialists, triage, verifier, reporter/, /It never grades its own work in the chat that wrote it/,
    /separate, fresh, read-only Gemini pass \(Neon at its highest thinking level, `xhigh`\) that shares no history with this chat, changes nothing and returns findings only/]) assert.match(whole, say);
  assert.ok(whole.includes(`node ${root}/scripts/fresh-review.mjs --provider gemini --kind <plan|code|fact> --cwd <folder>`), 'the command can be run as it stands');
  assert.doesNotMatch(whole, /<switchboard>/);
});

test('the Codex sheet is the Claude one with the two trading places, and holds with Codex alone', () => {
  for (const say of [/you are Codex, and you are the boss of this chat/, /Claude and Codex trade places/, /- Codex is the boss\. It orchestrates, .*has the final say\./, /- Claude is counsel and hands\./,
    /It never orchestrates, writes the final text a person reads, makes live changes or decides what ships\./, /it gets one rebuttal\. Then Codex rules on the evidence and says in one line what it set aside/,
    /When Claude is not installed or cannot be reached, Codex runs the whole hierarchy on its own subagents: orchestrator, strategist, specialists, triage, verifier, reporter/,
    /never skips an independent review and never grades its own work in the chat that wrote it/, /fresh, read-only Codex pass \(Astra at its highest effort\)/, /three seats, Claude Fable, OpenAI Astra and Gemini Neon/]) assert.match(codexBossMd, say);
  for (const say of [/`claude_second_opinion` for a plan check/, /`claude_run` \(with `claude_result` for a long job\) for the thinking stages/, /`claude_review` on every piece of code/, /`~\/\.claude\/skills\/`/, /`~\/\.claude\/projects\/<folder>\/memory\/`/, /the `google` and `asana` tool servers/]) assert.match(codexToolsMd, say);
  assert.deepEqual(namesIn(section(codexToolsMd, '## The council')).filter((n) => n !== 'council'), names(councilTools));
  for (const t of names(bossTools)) assert.doesNotMatch(codexBossMd + codexToolsMd, new RegExp(`\\b${t}\\b`), `a Codex chat has no ${t}`);
  const { text: whole } = renderCodexRules({ claudeMd: path.join(dir, 'no-CLAUDE.md') });
  assert.ok(whole.includes(`node ${root}/scripts/fresh-review.mjs --provider codex --kind <plan|code|fact> --cwd <folder>`));
  assert.doesNotMatch(whole, /<switchboard>/);
});

test('start_worker says what a worker really has', () => {
  const d = boss('start_worker').description;
  assert.match(d, /writes code and nothing else/);
  assert.match(d, /It has no MCP servers at all \(/);
  const [, has, not] = d.match(/only coding tools: ([^;]+); no ([^.]+)\./)!;
  const real: readonly string[] = WORKER_TOOLS;
  const MEANS: Record<string, string[]> = { files: ['Read', 'Edit', 'Write'], search: ['Glob', 'Grep'], web: ['WebSearch', 'WebFetch'], subagents: ['Agent', 'Task'], 'plan mode': ['EnterPlanMode', 'ExitPlanMode'], 'Bash for building and testing': ['Bash'] };
  assert.deepEqual(has.split(/, (?:and )?/), Object.keys(MEANS), 'each thing it is said to have is checked here');
  for (const [what, tools] of Object.entries(MEANS)) for (const t of tools) assert.ok(real.includes(t), `${what}: ${t}`);
  const denied = not.split(/, | or /);
  assert.deepEqual(denied, ['Artifact', 'PushNotification', 'Cron', 'Workflow', 'Skill']);
  for (const t of denied) { assert.ok(!real.some((r) => r.startsWith(t)), `${t} is not a worker's`); assert.ok(!has.includes(t)); }
  assert.ok(!real.some((r) => r.startsWith('mcp__')));
});

// ---------- how it is written ----------
const DASH = /[\u2013\u2014]/;
test('no long dash in anything Switchboard tells a model', () => {
  for (const [what, [s]] of Object.entries(SURFACES)) {
    assert.doesNotMatch(s, DASH, `${what}: ${s.slice(Math.max(0, s.search(DASH) - 40), s.search(DASH) + 40)}`);
  }
});

test('no text for a model outgrows its limit unnoticed', () => {
  for (const [what, [s, max]] of Object.entries(SURFACES)) assert.ok(s.length > 0 && s.length <= max, `${what} is ${s.length} characters, at most ${max}. Trim it, or raise its limit here on purpose.`);
});

// ---------- the rule sheet ----------
/** Sources and a sheet of their own, never the real ones. */
function sheet() {
  const at = fs.mkdtempSync(path.join(dir, 'rules-'));
  const here = path.join(at, 'gemini'), claudeMd = path.join(at, 'CLAUDE.md'), imported = path.join(at, 'constitution.md'), out = path.join(at, 'out', 'gemini-rules.md');
  fs.mkdirSync(here);
  fs.writeFileSync(path.join(here, 'boss.md'), '# Boss\n\n'); fs.writeFileSync(path.join(here, 'tools.md'), '\n## Tools\n');
  fs.writeFileSync(imported, 'Rule é\n@/not/followed.md\n');
  fs.writeFileSync(claudeMd, `# Mine\n@${imported}\nsee @${imported}\nend\n`);
  return { at, here, claudeMd, imported, out, opts: { here, claudeMd }, left: () => fs.readdirSync(path.dirname(out)) };
}

test('the sheet is its sources word for word, with imports one level deep, under a mark of what it was made from', () => {
  const s = sheet(), r = renderGeminiRules(s.opts);
  const rules = `# Mine\n<!-- from ${s.imported} -->\nRule é\n@/not/followed.md\n\nsee @${s.imported}\nend\n`;
  assert.equal(r.sum, createHash('sha256').update('# Boss').update('## Tools').update(rules).digest('hex').slice(0, 16));
  assert.equal(r.text, `<!-- sources ${r.sum} -->\n# Boss\n\n## Tools\n\n# The owner's standing rules (their own file, word for word)\n\n${rules}\n`);
  assert.equal(r.bytes, Buffer.byteLength(r.text)); assert.ok(r.bytes > r.text.length);
  assert.deepEqual(r.sources, [path.join(s.here, 'boss.md'), path.join(s.here, 'tools.md'), s.claudeMd, s.imported]);
  assert.deepEqual(defaultRulesSources(), { here: path.join(root, 'gemini'), claudeMd: path.join(os.homedir(), '.claude/CLAUDE.md') });
});

test('a check tells current, stale, edited and missing apart', () => {
  const s = sheet(), check = () => checkGeminiRules(s.out, s.opts);
  const { sum, bytes, text: whole } = renderGeminiRules(s.opts);
  assert.deepEqual(check(), { status: 'missing', want: sum, detail: 'Gemini rules file is missing. Refresh to generate it for new Gemini chats.' });
  assert.deepEqual(writeGeminiRules(s.out, s.opts), { sum, bytes, outPath: s.out });
  assert.deepEqual(check(), { status: 'current', sum, bytes, detail: 'Current' });
  assert.equal(fs.statSync(s.out).mode & 0o777, 0o600);
  assert.deepEqual(s.left(), ['gemini-rules.md'], 'no temp file left');

  const differs = { status: 'stale', have: sum, want: sum, detail: 'Gemini rules file body differs from current sources. Refresh to rebuild it.' };
  fs.writeFileSync(s.out, whole.replace('Rule', 'Role')); assert.deepEqual(check(), differs, 'edited under the same mark');
  fs.writeFileSync(s.out, whole.slice(0, -20)); assert.deepEqual(check(), differs, 'cut short under the same mark');
  fs.writeFileSync(s.out, 'no mark'); assert.equal((check() as any).have, null);

  writeGeminiRules(s.out, s.opts);
  fs.appendFileSync(s.imported, 'One more rule\n');
  assert.deepEqual(check(), { status: 'stale', have: sum, want: renderGeminiRules(s.opts).sum, detail: 'Gemini rules are older than CLAUDE.md or gemini/*.md. Refresh to update new Gemini chats.' });
  writeGeminiRules(s.out, s.opts);
  assert.equal(check().status, 'current');
});

test('a source that cannot be read is named, never papered over, and the old sheet stays as it was', () => {
  for (const which of ['boss.md', 'tools.md', 'CLAUDE.md', 'constitution.md']) for (const how of ['gone', 'a folder']) {
    if (which === 'CLAUDE.md' && how === 'gone') continue; // allowed: see the next test
    const s = sheet(); writeGeminiRules(s.out, s.opts);
    const before = fs.readFileSync(s.out), file = path.join(which === 'boss.md' || which === 'tools.md' ? s.here : s.at, which);
    fs.rmSync(file); if (how === 'a folder') fs.mkdirSync(file);
    const named = (e: Error) => e.message.includes(file) && /could not be read \((ENOENT|EISDIR)\)/.test(e.message);
    assert.throws(() => renderGeminiRules(s.opts), named, `${which} ${how}`);
    const r = checkGeminiRules(s.out, s.opts);
    assert.equal(r.status, 'unreadable'); assert.ok(r.detail.includes(file));
    assert.throws(() => writeGeminiRules(s.out, s.opts), named);
    assert.deepEqual(fs.readFileSync(s.out), before); assert.deepEqual(s.left(), ['gemini-rules.md']);
  }
  const s = sheet(); fs.mkdirSync(s.out, { recursive: true });
  const r = checkGeminiRules(s.out, s.opts);
  assert.equal(r.status, 'unreadable'); assert.ok(r.detail.includes(s.out), 'the sheet itself');
});

test('no CLAUDE.md at all: the sheet is written and says so, and is stale once there is one', () => {
  const s = sheet(); fs.rmSync(s.claudeMd);
  const r = renderGeminiRules(s.opts);
  assert.ok(r.text.endsWith('word for word)\n\n(none written yet)\n'), r.text);
  assert.deepEqual(r.sources, [path.join(s.here, 'boss.md'), path.join(s.here, 'tools.md')]);
  writeGeminiRules(s.out, s.opts);
  assert.equal(checkGeminiRules(s.out, s.opts).status, 'current');
  fs.writeFileSync(s.claudeMd, 'Be brief.\n');
  assert.equal(checkGeminiRules(s.out, s.opts).status, 'stale');
});

test('a CLAUDE.md with Windows line endings has its imports read too, and one that is missing stops the sheet', () => {
  const s = sheet();
  fs.writeFileSync(s.claudeMd, `# Mine\r\n@${s.imported}\r\nend\r\n`);
  const r = renderGeminiRules(s.opts);
  assert.ok(r.text.endsWith(`\n\n# Mine\r\n<!-- from ${s.imported} -->\nRule é\n@/not/followed.md\n\nend\r\n\n`), r.text);
  assert.ok(r.sources.includes(s.imported));
  writeGeminiRules(s.out, s.opts);
  assert.equal(checkGeminiRules(s.out, s.opts).status, 'current');

  const before = fs.readFileSync(s.out);
  fs.rmSync(s.imported);
  const named = (e: Error) => e.message.includes(`${s.imported}, imported by ${s.claudeMd}, could not be read (ENOENT)`);
  assert.throws(() => renderGeminiRules(s.opts), named);
  const c = checkGeminiRules(s.out, s.opts);
  assert.equal(c.status, 'unreadable'); assert.ok(c.detail.includes(s.imported));
  assert.throws(() => writeGeminiRules(s.out, s.opts), named, 'no refresh');
  assert.deepEqual(fs.readFileSync(s.out), before); assert.deepEqual(s.left(), ['gemini-rules.md']);
});

test('a write that fails halfway, or at the rename, keeps the old sheet and leaves nothing behind', (t) => {
  const s = sheet(); writeGeminiRules(s.out, s.opts);
  const before = fs.readFileSync(s.out), realWrite = fs.writeFileSync;
  fs.appendFileSync(s.claudeMd, 'new\n');
  const kept = () => { assert.deepEqual(fs.readFileSync(s.out), before); assert.deepEqual(s.left(), ['gemini-rules.md']); };
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('no rename'); });
  assert.throws(() => writeGeminiRules(s.out, s.opts), /no rename/); kept();
  rename.mock.restore();
  const write = t.mock.method(fs, 'writeFileSync', (f: string, _: string, o: any) => {
    assert.deepEqual([path.dirname(f), o], [path.dirname(s.out), { flag: 'wx', mode: 0o600 }]);
    realWrite(f, 'half', o); throw new Error('disk full');
  });
  assert.throws(() => writeGeminiRules(s.out, s.opts), /disk full/);
  write.mock.restore(); kept();
});

test('the script does the same by hand, and never takes a missing --out for the real sheet', () => {
  const s = sheet(), home = path.join(s.at, 'home'), script = path.join(root, 'scripts/gemini-rules.mjs');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.copyFileSync(s.claudeMd, path.join(home, '.claude/CLAUDE.md'));
  const env = { PATH: process.env.PATH, HOME: home };
  const run = (...args: string[]) => { const r = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' }); return [r.status, r.stdout.trim(), r.stderr.trim()]; };
  assert.deepEqual(run('--check', '--out', s.out), [1, '', `missing: ${s.out}: Gemini rules file is missing. Refresh to generate it for new Gemini chats.`]);
  const [code, said] = run('--out', s.out);
  assert.deepEqual([code, said], [0, `wrote ${s.out} (${fs.statSync(s.out).size} bytes)`]);
  assert.deepEqual(run('--check', '--out', s.out), [0, `current: ${s.out}`, '']);
  fs.appendFileSync(path.join(home, '.claude/CLAUDE.md'), 'new\n');
  assert.equal(run('--check', '--out', s.out)[0], 1);
  for (const args of [['--out'], ['--out', '--check']]) assert.deepEqual(run(...args), [1, '', '--out needs a file']);
  fs.rmSync(path.join(home, '.claude/CLAUDE.md')); fs.mkdirSync(path.join(home, '.claude/CLAUDE.md')); // there, and not to be read
  assert.equal(run('--out', s.out)[0], 1);
  assert.ok(!fs.existsSync(path.join(home, '.config')), 'nothing written anywhere else');
});

test('the script takes --out=<file>, and arguments it does not understand end it before any sheet is touched', () => {
  const s = sheet(), home = path.join(s.at, 'home'), script = path.join(root, 'scripts/gemini-rules.mjs');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.copyFileSync(s.claudeMd, path.join(home, '.claude/CLAUDE.md'));
  // Both places a run without --out would write to, each with a sheet that has to stay as it is.
  const byHome = path.join(home, '.config/switchboard/gemini-rules.md'), byEnv = path.join(s.at, 'env-rules.md');
  fs.mkdirSync(path.dirname(byHome), { recursive: true });
  for (const f of [byHome, byEnv]) fs.writeFileSync(f, 'as it was');
  const run = (env: object, ...args: string[]) => { const r = spawnSync(process.execPath, [script, ...args], { cwd: s.at, env: { PATH: process.env.PATH, HOME: home, ...env }, encoding: 'utf8' }); return [r.status, r.stdout.trim(), r.stderr.trim()]; };
  const untouched = (what: string) => { for (const f of [byHome, byEnv]) { assert.equal(fs.readFileSync(f, 'utf8'), 'as it was', what); assert.equal(fs.readdirSync(path.dirname(f)).filter((n) => n.endsWith('.tmp')).length, 0, what); } };

  assert.deepEqual(run({}, `--out=${s.out}`), [0, `wrote ${s.out} (${fs.statSync(s.out).size} bytes)`, '']);
  assert.deepEqual(run({}, `--out=${s.out}`, '--check'), [0, `current: ${s.out}`, '']);
  untouched('--out=<file>');
  fs.rmSync(s.out);

  const NEEDS = '--out needs a file', TWICE = '--out is given twice';
  for (const env of [{}, { SB_GEMINI_RULES: byEnv }]) for (const [args, says] of [
    [['--out'], NEEDS], [['--out', ''], NEEDS], [['--out='], NEEDS], [['--out', '--check'], NEEDS], [['--check', '--out'], NEEDS],
    [['--out', s.out, '--out', s.out], TWICE], [[`--out=${s.out}`, `--out=${s.out}`], TWICE], [['--out', s.out, `--out=${s.out}`], TWICE],
    [['--check', '--check'], '--check is given twice'], [['--force'], 'unknown option: --force'], [['-o', s.out], 'unknown option: -o'], [['--output', s.out], 'unknown option: --output'],
    [['--check=yes'], 'unknown option: --check=yes'], [['--out', s.out, '--chek'], 'unknown option: --chek'], [[s.out], `unexpected argument: ${s.out}`], [[''], 'unexpected argument:'],
  ] as [string[], string][]) {
    const what = JSON.stringify(args);
    assert.deepEqual(run(env, ...args), [1, '', says], what);
    untouched(what); assert.ok(!fs.existsSync(s.out), what);
  }
});

test('on the health board: old rules warn, and having none is an error only while Gemini is the boss', () => {
  const at = 7, item = (c: Parameters<typeof rulesHealthItem>[0], gemini: boolean) => rulesHealthItem(c, gemini, at);
  for (const gemini of [true, false]) {
    assert.deepEqual(item({ status: 'current', sum: 'a', bytes: 1, detail: 'Current' }, gemini), { state: 'ready', detail: 'Current', at });
    assert.deepEqual(item({ status: 'stale', have: 'a', want: 'b', detail: 'old' }, gemini), { state: 'warn', detail: 'old', at });
    assert.deepEqual(item({ status: 'missing', want: 'b', detail: 'none' }, gemini), { state: gemini ? 'error' : 'warn', detail: 'none', at });
    assert.deepEqual(item({ status: 'unreadable', detail: 'broken' }, gemini), { state: gemini ? 'error' : 'warn', detail: 'broken', at });
  }
  assert.deepEqual([subsystemLabel('rules'), subsystemName('rules')], ['Gemini rules', 'Gemini rules']);
  const entry = new HealthBoard().claim('rules'), s = sheet();
  rulesMonitor(entry, s.out, () => { throw new Error('no database'); }, s.opts).syncRules();
  assert.deepEqual([entry.get()!.state, entry.get()!.detail], ['warn', 'Gemini rules could not be checked (no database).'], 'a check that breaks is said, not thrown');
});

// ---------- over the real server ----------
async function hub(t: TestContext, configured = true) {
  const s = sheet();
  const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {} }) as any;
  const health = new HealthBoard(), effects = new Effects(undefined, health);
  const rules = rulesMonitor(health.claim('rules'), s.out, () => meta.get('boss') === 'gemini', s.opts); // as main.ts does
  rules.syncRules();
  let refreshed = 0;
  const server = startServer(new Catalog(registry, engine), engine, new Ownership(registry, engine), effects, health, configured ? { syncRules: rules.syncRules, refreshRules: () => { refreshed++; return rules.refreshRules(); } } : undefined);
  if (!server.listening) await once(server, 'listening');
  t.after(async () => { await server.shutdown(200); effects.dispose(); meta.set('boss', 'claude'); });
  return { ...s, health, rules, refreshed: () => refreshed };
}
const local = `http://127.0.0.1:${port}`;
/** A page's socket. `cookie`: a phone, signed in over the public hostname. */
async function page(query = '', cookie?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, cookie ? { origin: `https://${PUB}`, headers: { host: PUB, cookie } } : { origin: local });
  const heard: any[] = [], waits = new Map<number, (m: any) => void>(); let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); else heard.push(m); });
  await once(ws, 'open');
  const until = async <T>(fn: () => T | undefined, what: string): Promise<T> => {
    for (const end = Date.now() + 5000; ;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); }
  };
  const hello = await until(() => heard.find((m) => m.t === 'hello'), 'hello');
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  /** The first pushed reading in which the rules stand so. */
  const pushed = (state: string) => until(() => heard.filter((m) => m.t === 'health').map((m) => m.health as HealthSnapshot).find((h) => h?.entries.rules.state === state), `rules ${state}`);
  return { ws, hello, heard, ask, pushed };
}
const signIn = () => {
  const code = createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
  return `${config.cookieName}=${auth.storePairing(code, { id: randomUUID(), publicKey: new Uint8Array([1]), counter: 0 }, 'Phone', { ip: 't', ua: 't' })}`;
};
const post = async (route: string, body: object) => {
  const r = await fetch(`${local}/api/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: local }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const REFRESH = { t: 'healthRefreshRules' };

test('Refresh writes the sheet, with no chat named, and every page hears that it is current', async (t) => {
  const h = await hub(t), p = await page(), other = await page();
  assert.deepEqual(p.hello.health.problems.map((q: any) => [q.id, q.state, q.label]), [['subsystem:rules', 'warn', 'Gemini rules']]);
  const { sum, bytes, text: whole } = renderGeminiRules(h.opts), r = await p.ask(REFRESH);
  assert.deepEqual([r.ok, r.sum, r.bytes], [true, sum, bytes]);
  assert.equal(fs.readFileSync(h.out, 'utf8'), whole);
  for (const x of [p, other]) assert.deepEqual((await x.pushed('ready')).problems, []);
  assert.ok(!fs.existsSync(config.geminiRules), 'only the sheet it was given');
});

test('turning the master switch to Gemini makes a missing sheet an error at once, and back again a warning', async (t) => {
  await hub(t); const p = await page();
  assert.equal((await post('boss', { boss: 'gemini' })).status, 200);
  assert.equal((await p.pushed('error')).state, 'error');
  p.heard.length = 0;
  assert.equal((await post('boss', { boss: 'claude' })).status, 200);
  await p.pushed('warn');
});

test('a refresh that fails says why, keeps the old sheet, and shows on the board', async (t) => {
  const h = await hub(t), p = await page();
  assert.equal((await p.ask(REFRESH)).ok, true); await p.pushed('ready');
  const before = fs.readFileSync(h.out);
  fs.rmSync(h.imported);
  const r = await p.ask(REFRESH);
  assert.equal(r.ok, false);
  assert.match(r.error, /^Gemini rules were not refreshed: Gemini rules source .*constitution\.md, imported by .* could not be read \(ENOENT\)\.$/);
  assert.match((await p.pushed('warn')).entries.rules.detail, /constitution\.md/);
  assert.deepEqual(fs.readFileSync(h.out), before);
});

test('a hub given no way to refresh says so', async (t) => {
  await hub(t, false); const p = await page();
  const r = await p.ask(REFRESH);
  assert.deepEqual([r.ok, r.error], [false, 'Gemini rules refresh is not configured on this server.']);
  assert.equal((await post('boss', { boss: 'claude' })).status, 200, 'and the master switch still works');
});

test('a locked phone cannot refresh until it is unlocked', async (t) => {
  const h = await hub(t), p = await page('?locked=1', signIn());
  const r = await p.ask(REFRESH);
  assert.deepEqual([r.ok, r.error, h.refreshed(), fs.existsSync(h.out)], [false, 'Unlock your phone to manage system health.', 0, false]);
  await p.ask({ t: 'lock', on: false });
  assert.deepEqual([(await p.ask(REFRESH)).ok, h.refreshed()], [true, 1]);
});

test('a phone whose sign-in has ended is cut off, and refreshes nothing', async (t) => {
  const h = await hub(t);
  for (const how of ['expired', 'signed out'] as const) {
    const cookie = signIn(), p = await page('', cookie), closed = once(p.ws, 'close');
    const real = authDb.sessionById;
    if (how === 'expired') t.mock.method(authDb, 'sessionById', (id: string) => { const row = real.call(authDb, id) as any; return row && { ...row, expires_at: Date.now() - 1 }; });
    else auth.signOut(cookie);
    void p.ask(REFRESH);
    assert.equal((await closed)[0], 4401, how);
    t.mock.restoreAll();
    assert.deepEqual([h.refreshed(), fs.existsSync(h.out)], [0, false], how);
  }
});

test('what list_setups answers the boss has no long dash either', async (t) => {
  await hub(t);
  const sid = randomUUID(); prefs.set(sid, { created_by: 'ui', cwd: dir }); atomicJson(statePath(dir, sid), { provider: 'gemini' });
  const r = await post('crew', { sid, token: crew.crewToken(sid), tool: 'list_setups', args: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.doesNotMatch(JSON.stringify(r.body), DASH);
});
