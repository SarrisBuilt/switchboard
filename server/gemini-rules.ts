// The rule sheet a Gemini-boss chat is given (config.geminiRules). Google's tool does not read ~/.claude/CLAUDE.md, so
// this is that file and what it imports, word for word, under a short head that says who the boss is while the switch is
// on Gemini (gemini/boss.md) and how the tools they name map to Gemini's (gemini/tools.md). The hub
// watches it for age and rewrites it from the System health panel; scripts/gemini-rules.mjs does both by hand. Nothing
// here loads the database or the server, so that script stays free of them.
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

export const defaultRulesSources = () => ({ here: path.resolve(import.meta.dirname, '..', 'gemini'), claudeMd: path.join(os.homedir(), '.claude/CLAUDE.md') });

const why = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

/** The sheet as its sources stand now. Throws, naming the file, when any of them cannot be read: a sheet with a hole in it never passes for the rules. Only a CLAUDE.md that does not exist is no fault. */
export function renderGeminiRules(opts: RulesSources = {}): { sum: string; text: string; bytes: number; sources: string[] } {
  const { here, claudeMd } = { ...defaultRulesSources(), ...opts };
  const sources: string[] = [];
  const read = (file: string, from = '', absent?: string) => {
    sources.push(file);
    try { return fs.readFileSync(file, 'utf8'); } catch (e) {
      if (absent !== undefined && (e as NodeJS.ErrnoException).code === 'ENOENT') { sources.pop(); return absent; }
      throw new Error(`Gemini rules source ${file}${from} could not be read (${why(e)}).`);
    }
  };
  const head = read(path.join(here, 'boss.md')).trim();
  const tools = read(path.join(here, 'tools.md')).trim();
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
export function checkGeminiRules(outPath: string, opts?: RulesSources): RulesCheck {
  let want: ReturnType<typeof renderGeminiRules>, current: string;
  try { want = renderGeminiRules(opts); } catch (e) { return { status: 'unreadable', detail: (e as Error).message }; }
  try { current = fs.readFileSync(outPath, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', want: want.sum, detail: 'Gemini rules file is missing. Refresh to generate it for new Gemini chats.' };
    return { status: 'unreadable', detail: `Gemini rules file ${outPath} could not be read (${why(e)}).` };
  }
  if (current === want.text) return { status: 'current', sum: want.sum, bytes: want.bytes, detail: 'Current' };
  const have = current.match(/^<!-- sources ([0-9a-f]{16}) -->/)?.[1] ?? null;
  return { status: 'stale', have, want: want.sum, detail: have === want.sum
    ? 'Gemini rules file body differs from current sources. Refresh to rebuild it.'
    : 'Gemini rules are older than CLAUDE.md or gemini/*.md. Refresh to update new Gemini chats.' };
}

/** Both texts and how they stand, to be looked at. Never throws: `detail` names what could not be read. */
export function previewGeminiRules(outPath: string, opts?: RulesSources): RulesPreview {
  const { status, detail } = checkGeminiRules(outPath, opts);
  let liveText: string | null = null, assembledText: string | null = null, sources: string[] = [];
  try { liveText = fs.readFileSync(outPath, 'utf8'); } catch { /* status and detail say so */ }
  try { ({ text: assembledText, sources } = renderGeminiRules(opts)); } catch { /* the same */ }
  return { status, detail, path: outPath, liveText, assembledText, chars: assembledText?.length ?? 0, sources };
}

/** Writes the sheet whole or not at all: a source that cannot be read, or a write that fails, leaves the old one as it was. */
export function writeGeminiRules(outPath: string, opts?: RulesSources): { sum: string; bytes: number; outPath: string } {
  const { sum, text, bytes } = renderGeminiRules(opts);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, outPath);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return { sum, bytes, outPath };
}

/** What the health board says of a check. No usable sheet is an error only while new chats are Gemini's. */
export function rulesHealthItem(check: RulesCheck, isGeminiBoss: boolean, at = Date.now()): HealthItem {
  if (check.status === 'current') return { state: 'ready', detail: 'Current', at };
  return { state: check.status !== 'stale' && isGeminiBoss ? 'error' : 'warn', detail: check.detail, at };
}

/** The sheet's line on the health board. `syncRules` reads it again and never throws; `refreshRules` rewrites it, and the line is read again either way. `previewRules` only looks. */
export function rulesMonitor(entry: HealthEntry, outPath: string, isGeminiBoss: () => boolean, opts?: RulesSources) {
  const syncRules = () => {
    try { entry.set(rulesHealthItem(checkGeminiRules(outPath, opts), isGeminiBoss())); }
    catch (e) { entry.set({ state: 'warn', detail: `Gemini rules could not be checked (${(e as Error).message}).`, at: Date.now() }); }
  };
  const refreshRules = () => {
    try { const { bytes, sum } = writeGeminiRules(outPath, opts); return { bytes, sum }; } finally { syncRules(); }
  };
  return { syncRules, refreshRules, previewRules: () => previewGeminiRules(outPath, opts) };
}
