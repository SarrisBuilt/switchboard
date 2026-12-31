// Switchboard daemon: one front end for every Claude Code session on this box.
import { config } from './config.ts';
import { Registry } from './registry.ts';
import { Engine } from './engine.ts';
import { Catalog } from './catalog.ts';
import { Ownership } from './ownership.ts';
import { startServer } from './http.ts';
import { alertAll } from './push.ts';
import { sweep, SWEEP_MS } from './progress.ts';
import { start as startFiling } from './filing.ts';
import { meta, voiceGroup } from './db.ts';
import { backfillDueOrigins } from './crew.ts';
import { Effects } from './effects.ts';
import { HealthBoard, FailureCounter, type HealthEntry } from './health.ts';
import { attachHealth as attachSearchHealth } from './search.ts';
import { codexRulesMonitor, rulesMonitor } from './gemini-rules.ts';
import { isRunnable, resolveLauncher } from './platform.ts';

// The health board: each part below claims its own line on it and is the only one that writes there.
const health = new HealthBoard();
const healthEntries: HealthEntry[] = [];
const watched = (name: string, detail: string) => {
  const entry = health.claim(name, { state: 'ready', detail, at: Date.now() });
  healthEntries.push(entry);
  return new FailureCounter(entry);
};
attachSearchHealth(watched('search', 'Ready')); // before the catalog starts: it begins indexing right away

const registry = new Registry();
const engine = new Engine(registry);
const catalog = new Catalog(registry, engine);
const ownership = new Ownership(registry, engine);

registry.start();
await engine.recover();
await catalog.start();
await backfillDueOrigins(catalog);
voiceGroup('gemini'); // Gemini's chatting group sits beside Claude's from the start; made once, never twice
if (isRunnable(config.codexBin)) voiceGroup('codex'); // Codex's too where Codex is installed; elsewhere it is made with its first chat
const effects = new Effects(undefined, health);
// The rule sheet new Gemini chats start with: read again at every tick, and rewritten from the System health panel.
const rulesEntry = health.claim('rules');
healthEntries.push(rulesEntry);
const { syncRules, refreshRules, previewRules } = rulesMonitor(rulesEntry, config.geminiRules, () => (meta.get('boss') ?? config.defaultBoss) === 'gemini');
syncRules();
// The same for Codex's.
const codexRulesEntry = health.claim('codex_rules');
healthEntries.push(codexRulesEntry);
const codexRules = codexRulesMonitor(codexRulesEntry, config.codexRules, () => (meta.get('boss') ?? config.defaultBoss) === 'codex');
codexRules.syncRules();
const retryHealth = health.claim('worker_retries', { state: 'ready', detail: 'Idle', at: Date.now() });
healthEntries.push(retryHealth);
const server = startServer(catalog, engine, ownership, effects, health, { syncRules, refreshRules, previewRules, codexRules, retryHealth });
// Alerts for devices with the app closed: a session finished, or wants an answer.
engine.on('alert', (id: string, what: string) => {
  alertAll({ id, title: catalog.view(id)?.title ?? 'A session', body: what }).catch((e) => console.error(`push failed: ${e.message}`));
});
// A session nobody named gets its title from Claude once something has been said in it.
engine.on('said', async (id: string) => {
  await catalog.refresh(id).catch(() => {}); // the turn's lines may not have been read yet
  const about = catalog.untitled(id);
  if (about) void engine.title(id, about);
});
const timers = [setInterval(() => {
  // A worker from before workers were isolated, now that its turn is over. First of all: it gets no more turns.
  for (const id of engine.staleWorkers()) if (!ownership.busy(id)) ownership.exclusive(id, () => engine.stopIfStaleWorker(id)).catch(() => {});
  // Compaction before idle stop: a session that is both due and past the idle limit gets compacted, and
  // that activity keeps it running until the next check.
  for (const id of engine.compactDue()) if (!ownership.busy(id)) ownership.exclusive(id, () => engine.autoCompact(id)).catch(() => {});
  engine.refreshStale();
  for (const id of engine.idle()) if (!ownership.busy(id)) ownership.exclusive(id, () => engine.stopIfIdle(id)).catch(() => {});
  syncRules();
  codexRules.syncRules();
}, config.tickMs).unref()];

// Left unfinished: quiet chats are read a few at a time, so the list knows which work never finished.
if (config.progressCmd.length && config.progressSweep) {
  const counter = watched('progress', 'Idle');
  const go = () => void sweep(catalog, undefined, counter).catch((e) => console.error(`progress: ${e.message}`));
  timers.push(setTimeout(go, 60_000).unref(), setInterval(go, SWEEP_MS).unref());
}

// Filed by topic: each new chat goes into the group it belongs to once its first reply is in.
if (config.filingCmd.length && config.filingSweep) startFiling(catalog, watched('filing', 'Idle'));

console.log(`data ${config.dataDir} | runs ${config.runDir} (${resolveLauncher()}) | sessions launch in ${config.defaultCwd}${config.claudeArgs.length ? ` with ${config.claudeArgs.join(' ')}` : ''}`);

// Shims are units or processes of their own: stopping the daemon never stops a session. What is being delivered gets a moment to finish.
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  for (const t of timers) clearTimeout(t); // clears an interval too
  await server.shutdown(5000).catch((e) => console.error('shutdown', e));
  attachSearchHealth(null);
  for (const entry of healthEntries) entry.release();
  effects.dispose();
  process.exit(0);
};
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void stop());
