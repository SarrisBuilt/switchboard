// Where the owner's rules, knowledge and data live on this computer, for the Guide (web/src/Guide.tsx) and the end of
// setup (scripts/setup.mjs). Looks only. No import of config.ts or db.ts: setup uses this before either may load.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** As sent to the page (web/src/guide.ts has the same type). */
export type GuidePaths = {
  claudeMd: { path: string; status: 'active' | 'staged' | 'missing'; stagedPath?: string }; // staged: written by brain/install.mjs, not in use yet
  geminiRules: { path: string; status: 'active' | 'missing' };
  codexRules?: { path: string; status: 'active' | 'missing' }; // absent when the caller did not say where it is
  constitution: { path: string; status: 'active' | 'bundled' | 'missing' }; // active: imported by CLAUDE.md
  modelPolicy: { path: string | null; status: 'active' | 'custom_resolver' | 'bundled' | 'missing'; resolver?: string; fallback?: string }; // fallback: what workers run on without a resolver
  dataDir: { path: string };
  docsPath: { path: string; exists: boolean };
};

/** The constitution CLAUDE.md imports, by the import lines gemini-rules.ts follows; null when there is none. */
function importedConstitution(claudeMd: string): string | null {
  let text: string;
  try { text = fs.readFileSync(claudeMd, 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    const file = line.replace(/\r$/, '').match(/^@(\/\S+)$/)?.[1];
    if (file && /\/constitution\.md$/i.test(file)) return file;
  }
  return null;
}

/** Is this file the bundled resolver, or a copy of it word for word? One that cannot be read is not known to be. */
function isBundledResolver(real: string, bundled: string): boolean {
  const sum = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  try { return real === fs.realpathSync(bundled) || sum(real) === sum(bundled); } catch { return false; }
}

function modelPolicy(resolver: string, bundledResolver: string, bundledPolicy: string, fallback: string): GuidePaths['modelPolicy'] {
  if (!resolver) return fs.existsSync(bundledPolicy) ? { path: bundledPolicy, status: 'bundled', fallback } : { path: null, status: 'missing', fallback };
  let real: string;
  try { real = fs.realpathSync(resolver); } catch { return { path: null, status: 'missing', resolver }; }
  // The bundled resolver reads the policy one folder above its own, links followed. Where any other looks is never guessed, whatever its name.
  const lib = path.dirname(real), policy = path.join(path.dirname(lib), 'model-policy.json');
  if (path.basename(lib) === 'lib' && fs.existsSync(policy) && isBundledResolver(real, bundledResolver)) return { path: policy, status: 'active', resolver };
  return { path: null, status: 'custom_resolver', resolver };
}

/** Never throws: what is not there, or cannot be read, says so in its status. `claudeMd`: the standing rules the Gemini and Codex sheets are made from (gemini-rules.ts defaultRulesSources), not SB_CLAUDE_DIR's. */
export function resolveGuidePaths(opts: { repoRoot: string; claudeMd: string; geminiRules: string; codexRules?: string; policyResolver: string; dataDir: string; workerModel: string; workerEffort: string }): GuidePaths {
  const own = opts.claudeMd, staged = path.join(path.dirname(own), 'CLAUDE.switchboard-brain.md');
  const fleet = path.join(opts.repoRoot, 'brain', 'fleet'), docs = path.join(opts.repoRoot, 'docs', 'getting-started.md');
  const imported = importedConstitution(own), constitution = imported ?? path.join(fleet, 'constitution.md');
  return {
    claudeMd: fs.existsSync(own) ? { path: own, status: 'active' } : fs.existsSync(staged) ? { path: own, status: 'staged', stagedPath: staged } : { path: own, status: 'missing' },
    geminiRules: { path: opts.geminiRules, status: fs.existsSync(opts.geminiRules) ? 'active' : 'missing' },
    ...(opts.codexRules ? { codexRules: { path: opts.codexRules, status: fs.existsSync(opts.codexRules) ? 'active' as const : 'missing' as const } } : {}),
    constitution: { path: constitution, status: !fs.existsSync(constitution) ? 'missing' : imported ? 'active' : 'bundled' },
    modelPolicy: modelPolicy(opts.policyResolver, path.join(fleet, 'lib', 'resolve-policy.mjs'), path.join(fleet, 'model-policy.json'), `${opts.workerModel} (${opts.workerEffort})`),
    dataDir: { path: opts.dataDir },
    docsPath: { path: docs, exists: fs.existsSync(docs) },
  };
}
