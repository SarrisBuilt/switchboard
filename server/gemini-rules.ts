// The rule sheet a Gemini-boss chat is given (config.geminiRules). Google's tool does not read ~/.claude/CLAUDE.md, so
// this is that file and what it imports, word for word, under a short head that says who the boss is while the switch is
// on Gemini (gemini/boss.md) and how the tools they name map to Gemini's (gemini/tools.md). The hub
// watches it for age and rewrites it from the System health panel; scripts/gemini-rules.mjs does both by hand. A Codex-boss
// chat gets the same from codex/ (config.codexRules, scripts/codex-rules.mjs). Nothing here loads the database or the server,
// so those scripts stay free of them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HealthEntry, HealthItem } from './health.ts';

export type RulesSources = { here?: string; claudeMd?: string }; // here: the folder with boss.md and tools.md
export type RulesCheck =
  | { status: 'current'; sum: string; bytes: number; detail: string }
  | { status: 'stale'; have: string | null; want: string; detail: string }
  | { status: 'missing'; want: string; detail: string }
  | { status: 'unreadable'; detail: string };

/** The written sheet beside what its sources give now, for the rules inspector. A text that cannot be had is null. */
export type RulesPreview = { status: RulesCheck['status']; detail: string; path: string; liveText: string | null; assembledText: string | null; chars: number; sources: string[] };

/** One boss's sheet: what it is called, and the folder its head comes from. */
type Sheet = { name: 'Gemini' | 'Codex'; dir: 'gemini' | 'codex' };
const GEMINI: Sheet = { name: 'Gemini', dir: 'gemini' }, CODEX: Sheet = { name: 'Codex', dir: 'codex' };
const sourcesOf = (s: Sheet) => ({ here: path.resolve(import.meta.dirname, '..', s.dir), claudeMd: path.join(os.homedir(), '.claude/CLAUDE.md') });
export const defaultRulesSources = () => sourcesOf(GEMINI);
export const defaultCodexRulesSources = () => sourcesOf(CODEX);

const why = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

const REPO = path.resolve(import.meta.dirname, '..');
type Rendered = { sum: string; text: string; bytes: number; sources: string[] };
/** The sheet as its sources stand now. Throws, naming the file, when any of them cannot be read: a sheet with a hole in it never passes for the rules. Only a CLAUDE.md that does not exist is no fault. */
function render(sheet: Sheet, opts: RulesSources = {}): Rendered {
  const { here, claudeMd } = { ...sourcesOf(sheet), ...opts };
  const sources: string[] = [];
  const read = (file: string, from = '', absent?: string) => {
    sources.push(file);
    try { return fs.readFileSync(file, 'utf8'); } catch (e) {
      if (absent !== undefined && (e as NodeJS.ErrnoException).code === 'ENOENT') { sources.pop(); return absent; }
      throw new Error(`${sheet.name} rules source ${file}${from} could not be read (${why(e)}).`);
    }
  };
  // <switchboard> in them is this clone's own folder, so a command they name can be run as it stands.
  const own = (file: string) => read(path.join(here, file)).trim().replaceAll('<switchboard>', () => REPO);
  const head = own('boss.md'), tools = own('tools.md');
  // Its `@/path` import lines become the files they name: one level, as Claude Code reads them. A Windows line ending (\r\n) hides none of them.
  // Nobody has to have a CLAUDE.md: without one the sheet says so. One that is there and cannot be read still stops it.
  const rules = read(claudeMd, '', '(none written yet)').split('\n').map((line) => {
    const file = line.replace(/\r$/, '').match(/^@(\/\S+)$/)?.[1];
    return file ? `<!-- from ${file} -->\n${read(file, `, imported by ${claudeMd},`)}` : line;
  }).join('\n');
  const sum = crypto.createHash('sha256').update(head + tools + rules).digest('hex').slice(0, 16);
  const text = `<!-- sources ${sum} -->\n${head}\n\n${tools}\n\n# The owner's standing rules (their own file, word for word)\n\n${rules}\n`;
  return { sum, text, bytes: Buffer.byteLength(text, 'utf8'), sources };
}

/** Is the written sheet what its sources would give now? The whole text is compared, not only the mark at its top. Never throws. */
function check(sheet: Sheet, outPath: string, opts?: RulesSources): RulesCheck {
  const { name, dir } = sheet;
  let want: Rendered, current: string;
  try { want = render(sheet, opts); } catch (e) { return { status: 'unreadable', detail: (e as Error).message }; }
  try { current = fs.readFileSync(outPath, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', want: want.sum, detail: `${name} rules file is missing. Refresh to generate it for new ${name} chats.` };
    return { status: 'unreadable', detail: `${name} rules file ${outPath} could not be read (${why(e)}).` };
  }
  if (current === want.text) return { status: 'current', sum: want.sum, bytes: want.bytes, detail: 'Current' };
  const have = current.match(/^<!-- sources ([0-9a-f]{16}) -->/)?.[1] ?? null;
  return { status: 'stale', have, want: want.sum, detail: have === want.sum
    ? `${name} rules file body differs from current sources. Refresh to rebuild it.`
    : `${name} rules are older than CLAUDE.md or ${dir}/*.md. Refresh to update new ${name} chats.` };
}

/** Both texts and how they stand, to be looked at. Never throws: `detail` names what could not be read. */
function preview(sheet: Sheet, outPath: string, opts?: RulesSources): RulesPreview {
  const { status, detail } = check(sheet, outPath, opts);
  let liveText: string | null = null, assembledText: string | null = null, sources: string[] = [];
  try { liveText = fs.readFileSync(outPath, 'utf8'); } catch { /* status and detail say so */ }
  try { ({ text: assembledText, sources } = render(sheet, opts)); } catch { /* the same */ }
  return { status, detail, path: outPath, liveText, assembledText, chars: assembledText?.length ?? 0, sources };
}

/** Writes the sheet whole or not at all: a source that cannot be read, or a write that fails, leaves the old one as it was. */
function write(sheet: Sheet, outPath: string, opts?: RulesSources): { sum: string; bytes: number; outPath: string } {
  const { sum, text, bytes } = render(sheet, opts);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, outPath);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return { sum, bytes, outPath };
}

/** What the health board says of a check. No usable sheet is an error only while new chats go to the boss it is for. */
export function rulesHealthItem(check: RulesCheck, isBossNow: boolean, at = Date.now()): HealthItem {
  if (check.status === 'current') return { state: 'ready', detail: 'Current', at };
  return { state: check.status !== 'stale' && isBossNow ? 'error' : 'warn', detail: check.detail, at };
}

/** The sheet's line on the health board. `syncRules` reads it again and never throws; `refreshRules` rewrites it, and the line is read again either way. `previewRules` only looks. */
function monitor(sheet: Sheet, entry: HealthEntry, outPath: string, isBossNow: () => boolean, opts?: RulesSources) {
  const syncRules = () => {
    try {
      const c = check(sheet, outPath, opts), mine = isBossNow();
      // Codex may be here only to stand in for Claude: a sheet nobody has needed yet is no fault of the setup.
      if (sheet === CODEX && c.status === 'missing' && !mine) entry.set({ state: 'ready', detail: 'Not written yet. It is needed once Codex runs chats.', at: Date.now() });
      else entry.set(rulesHealthItem(c, mine));
    }
    catch (e) { entry.set({ state: 'warn', detail: `${sheet.name} rules could not be checked (${(e as Error).message}).`, at: Date.now() }); }
  };
  const refreshRules = () => {
    try { const { bytes, sum } = write(sheet, outPath, opts); return { bytes, sum }; } finally { syncRules(); }
  };
  return { syncRules, refreshRules, previewRules: () => preview(sheet, outPath, opts) };
}

export const renderGeminiRules = (opts?: RulesSources) => render(GEMINI, opts);
export const checkGeminiRules = (outPath: string, opts?: RulesSources) => check(GEMINI, outPath, opts);
export const previewGeminiRules = (outPath: string, opts?: RulesSources) => preview(GEMINI, outPath, opts);
export const writeGeminiRules = (outPath: string, opts?: RulesSources) => write(GEMINI, outPath, opts);
export const rulesMonitor = (entry: HealthEntry, outPath: string, isGeminiBoss: () => boolean, opts?: RulesSources) => monitor(GEMINI, entry, outPath, isGeminiBoss, opts);

export const renderCodexRules = (opts?: RulesSources) => render(CODEX, opts);
export const checkCodexRules = (outPath: string, opts?: RulesSources) => check(CODEX, outPath, opts);
export const previewCodexRules = (outPath: string, opts?: RulesSources) => preview(CODEX, outPath, opts);
export const writeCodexRules = (outPath: string, opts?: RulesSources) => write(CODEX, outPath, opts);
export const codexRulesMonitor = (entry: HealthEntry, outPath: string, isCodexBoss: () => boolean, opts?: RulesSources) => monitor(CODEX, entry, outPath, isCodexBoss, opts);
