#!/usr/bin/env node
// Writes the rule sheet a Gemini-boss chat is given, by hand (server/gemini-rules.ts says what is in it; the System
// health panel has the same check and a Refresh button). `--check` only says whether the written sheet still matches its
// sources (exit 1 when it does not).
//   node scripts/gemini-rules.mjs [--check] [--out <file> | --out=<file>]
import os from 'node:os';
import path from 'node:path';
import { checkGeminiRules, writeGeminiRules } from '../server/gemini-rules.ts';
import { loadDotenv } from '../server/dotenv.ts';

const fail = (why) => { console.error(why); process.exit(1); };
// Every argument is understood before the default is chosen, so a mistyped one never writes the real sheet by accident.
const args = process.argv.slice(2);
let check = false, given;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--check') {
    if (check) fail('--check is given twice');
    check = true;
  } else if (arg === '--out' || arg.startsWith('--out=')) {
    if (given !== undefined) fail('--out is given twice');
    given = arg === '--out' ? args[++i] : arg.slice('--out='.length);
    if (!given || given.startsWith('--')) fail('--out needs a file');
  } else fail(`${arg.startsWith('-') ? 'unknown option' : 'unexpected argument'}: ${arg}`);
}
loadDotenv(); // the same .env the server reads, so both mean the same sheet
const out = given || process.env.SB_GEMINI_RULES || path.join(os.homedir(), '.config/switchboard/gemini-rules.md');

if (check) {
  const r = checkGeminiRules(out);
  if (r.status !== 'current') fail(`${r.status}: ${out}: ${r.detail}`);
  console.log(`current: ${out}`);
} else {
  try { console.log(`wrote ${out} (${writeGeminiRules(out).bytes} bytes)`); } catch (e) { fail(`not written: ${out}: ${e.message}`); }
}
