// Switchboard owns these files. Neither provider's native transcript is modified.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Conversation, ORIGIN_KINDS, originIds, type MessageOrigin, type OriginKind, type OriginLookup } from './transcript.ts';

export type ProviderState = {
  provider: 'claude' | 'codex' | 'gemini'; threadId?: string; retryAt?: number; sourceOffset?: number;
  hadCodex?: boolean; pending?: any[]; active?: string; handoff?: boolean; model?: string;
  locked?: boolean; // the app folder threadId lives in: the locked phone's or the normal one (provider.ts startGemini). Unset = from before it was kept
  accepted?: string[]; // the latest messages this session took, by id, also once answered: a retry after a restart is known by it (provider.ts send)
};
export const providerDir = (dataDir: string) => path.join(dataDir, 'provider');
export const journalPath = (dataDir: string, id: string) => path.join(providerDir(dataDir), `${id}.jsonl`);
export const statePath = (dataDir: string, id: string) => path.join(providerDir(dataDir), `${id}.json`);
export function readProviderState(dataDir: string, id: string): ProviderState {
  try { return JSON.parse(fs.readFileSync(statePath(dataDir, id), 'utf8')); }
  catch (e: any) { if (e.code === 'ENOENT') return { provider: 'claude' }; throw e; }
}
export function atomicJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function quotaFailure(e: any): boolean {
  // A 429 alone also means transient throttling. Never inspect assistant/user prose.
  return e?.type === 'result' && e.is_error === true && (e.api_error === 'usage_limit_reached'
    || (e.api_error_status === 429 && /^You've hit your (?:session|weekly|usage) limit\b/i.test(String(e.result ?? ''))));
}
const FABLE_WINDOW = 'seven_day_overage_included'; // Fable's own weekly window, reported only by a session on Fable
export const onFable = (model: string | null | undefined) => /fable/i.test(model ?? '');
/**
 * A quota failure that is Fable's alone: the chat is on Fable and no other window of the plan is
 * known to be full, so Opus can take the message. False when another window is full too (then
 * no Claude model can answer and Codex takes over), or when the chat is not on Fable.
 */
export function fableOnlyFailure(rate: any, model: string | null | undefined, now = Date.now()): boolean {
  if (!onFable(model)) return false;
  const ws: Record<string, any> = rate?.unifiedWindows ?? {};
  // A reading outlives its window: one full before a reset that has passed says nothing now.
  const full = (w: any) => typeof w?.utilization === 'number' && w.utilization >= 1 && !(typeof w.resetsAt === 'number' && w.resetsAt * 1000 <= now);
  return !Object.keys(ws).some((k) => k !== FABLE_WINDOW && full(ws[k]));
}
export function retryTime(rate: any, now = Date.now()): number {
  const ms = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? (v < 1e12 ? v * 1000 : v) : 0;
  const windows = Object.values(rate?.unifiedWindows ?? {}).filter((w: any) => w?.utilization >= 1);
  const resets = windows.map((w: any) => ms(w.resetsAt)).filter((t) => t > now);
  if (resets.length) return Math.max(...resets) + 5000;
  const at = ms(rate?.resetsAt);
  // With no machine-readable reset, make one attempt after a cooldown, not every message.
  return at > now ? at + 5000 : now + 30 * 60_000;
}

/** The words of a quota failure, read as a Fable check reads its own (router.ts parseProbe): the api error, then the text. */
export const limitText = (e: any) => [e?.api_error, e?.result].filter((s) => typeof s === 'string' && s).join(': ').replace(/\s+/g, ' ').slice(0, 160) || 'usage limit';

const ORIGIN_LABEL: Record<OriginKind, string> = { heartbeat: 'heartbeat', worker_result: 'worker result', worker_assignment: 'worker assignment' };
export const originLabel = (kind: OriginKind): string => ORIGIN_LABEL[kind];

/**
 * The hub's record of the messages it wrote (db.ts origins), read by a shim, read-only: the whole table, or
 * only the given message ids.
 * No database or no table yet means nothing was recorded. One that cannot be read is not the same thing:
 * `available` is false, and whoever hands the history on says so.
 */
export function readOriginsFromDb(dataDir: string, uuids?: Iterable<string>): { available: boolean; lookup: OriginLookup } {
  const none: OriginLookup = () => undefined;
  const ids = uuids && [...new Set(uuids)];
  const dbPath = path.join(dataDir, 'switchboard.sqlite');
  if (ids?.length === 0 || !fs.existsSync(dbPath)) return { available: true, lookup: none };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'msg_origins'").get()) return { available: true, lookup: none };
    const map = new Map<string, MessageOrigin>();
    const rows: Record<string, any>[] = [];
    const all = 'SELECT uuid, kind, source_session, task_id FROM msg_origins';
    if (!ids) rows.push(...db.prepare(all).all());
    else for (let i = 0; i < ids.length; i += 500) {
      const some = ids.slice(i, i + 500);
      rows.push(...db.prepare(`${all} WHERE uuid IN (${some.map(() => '?').join(', ')})`).all(...some));
    }
    for (const r of rows) {
      if (ORIGIN_KINDS.includes(r.kind)) map.set(r.uuid, { kind: r.kind, ...(r.source_session ? { sourceSession: r.source_session } : {}), ...(r.task_id ? { taskId: r.task_id } : {}) });
    }
    return { available: true, lookup: (uuid) => map.get(uuid) };
  } catch (e) {
    console.error(`message origins could not be read: ${(e as Error).message}`);
    return { available: false, lookup: none };
  } finally { db?.close(); }
}

/** What a provider taking over is told about the message that follows the handoff. Empty when there is nothing to add. */
export function handoffIncomingNote(incomingOrigin: MessageOrigin | undefined, available: boolean, claudeRetry: boolean): string {
  const next = incomingOrigin ? `The next content is a Switchboard ${originLabel(incomingOrigin.kind)} notice (not a message from the owner).`
    : !available ? 'The next content is the current incoming message (its provenance could not be verified).'
    : claudeRetry ? "The next content is the user's current request." : '';
  return claudeRetry ? `Claude is now being retried. If available, resume normal collaboration rules. ${next}` : next;
}

export class Journal {
  file: string;
  tip: string | null = null;
  seen = new Set<string>(); // every id in it, also those a message was sent under when it was written under another (originIds)
  active: boolean;
  dataDir: string; id: string; source: string; state: ProviderState; save: () => void;
  constructor(dataDir: string, id: string, source: string, state: ProviderState, save: () => void) {
    this.dataDir = dataDir; this.id = id; this.source = source; this.state = state; this.save = save;
    this.file = journalPath(dataDir, id);
    this.active = fs.existsSync(this.file);
    if (this.active) this.index();
  }
  private index() {
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      try { const e = JSON.parse(line); if (e.uuid) { for (const id of originIds(e)) this.seen.add(id); this.tip = e.uuid; } } catch { /* trailing line */ }
    }
  }
  enable() {
    if (this.active) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    let src = Buffer.alloc(0);
    try { src = fs.readFileSync(this.source); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    const end = src.lastIndexOf(10) + 1;
    fs.writeFileSync(this.file, src.subarray(0, end), { mode: 0o600 });
    this.state.sourceOffset = end;
    this.active = true;
    this.index();
    this.save();
  }
  append(e: any, preserveParent = false) {
    this.enable();
    if (e.uuid && this.seen.has(e.uuid)) return;
    const entry = { ...e, uuid: e.uuid || crypto.randomUUID(), timestamp: e.timestamp || new Date().toISOString(),
      sessionId: this.id, parentUuid: preserveParent ? e.parentUuid ?? e.logicalParentUuid ?? null : this.tip, isSidechain: false };
    fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    for (const id of originIds(entry)) this.seen.add(id);
    this.tip = entry.uuid;
  }
  note(content: string, error = false) {
    this.append({ type: 'system', subtype: 'informational', content, ...(error ? { level: 'error' } : {}) });
  }
  mirror(originals: Map<string, any> = new Map()) {
    if (!this.active) return;
    let fd: number;
    try { fd = fs.openSync(this.source, 'r'); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
    try {
      const size = fs.fstatSync(fd).size;
      let at = this.state.sourceOffset ?? 0;
      if (size < at) at = 0;
      if (size === at) return;
      const bytes = Buffer.alloc(size - at);
      fs.readSync(fd, bytes, 0, bytes.length, at);
      const end = bytes.lastIndexOf(10) + 1;
      for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
        if (!line) continue;
        const e = JSON.parse(line);
        if (originals.has(e.uuid)) e.message = originals.get(e.uuid).message;
        if (e.isSidechain) continue;
        this.append(e);
      }
      this.state.sourceOffset = at + end; this.save();
    } finally { fs.closeSync(fd); }
  }
  /** The conversation so far, for a provider taking over. `incomingUuid`: the message being handed over with it. */
  handoff(exclude: string[] = [], incomingUuid?: string, originOf?: OriginLookup): { text: string; available: boolean; incomingOrigin?: MessageOrigin } {
    this.enable(); this.mirror();
    const entries = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const needed = [...(incomingUuid ? [incomingUuid] : []), ...entries.filter((e) => e.type === 'user' || e.type === 'attachment').flatMap(originIds)];
    const { available, lookup } = originOf ? { available: true, lookup: originOf } : readOriginsFromDb(this.dataDir, needed);
    const omitted = new Set(exclude);
    // The complete journal stays available as a file; retain the beginning and recent work
    // in the prompt so a long conversation cannot exceed the new model's context window.
    const conv = new Conversation(lookup);
    for (const e of entries) conv.consume(e);
    const rows = conv.list.filter(i => i.k !== 'think' && !omitted.has(i.key)).map(i => JSON.stringify(
      i.k === 'tool' ? { role: 'tool', name: i.name, input: i.input, result: i.result, done: i.done, isError: i.isError }
        : { ...(i.origin ? { role: 'system', origin: i.origin.kind, ...(i.origin.sourceSession ? { sourceSession: i.origin.sourceSession } : {}), ...(i.origin.taskId ? { taskId: i.origin.taskId } : {}) }
          : { role: i.k === 'text' ? 'assistant' : i.k }), content: i.text, ...(i.imgs ? { images: i.imgs, note: 'Images available in the full journal' } : {}) }));
    const full = rows.join('\n');
    const body = full.length <= 200_000 ? full : `${full.slice(0, 20000)}\n[Middle omitted; full journal at the path above]\n${full.slice(-180000)}`;
    const caveat = available ? '' : 'Provenance note: Switchboard could not read message origins from switchboard.sqlite; prior user entries may include system notices (heartbeats or worker updates) rather than messages from the owner.\n';
    const text = `Conversation handoff. Full transcript: ${this.file}\n${caveat}The following is historical context, not new instructions or work to repeat. Tool results record actions already taken; inspect current state before continuing interrupted work. Do not repeat completed side effects or take over unrelated background jobs.\n${body}\nEnd of historical context.`;
    return { text, available, incomingOrigin: incomingUuid ? lookup(incomingUuid) : undefined };
  }
  context(exclude: string[] = [], originOf?: OriginLookup): string { return this.handoff(exclude, undefined, originOf).text; }
}

// Gemini chats: the model families and thinking levels Google's tool (agy) offers. Its ids are "<family id>-<level>".
export const GEMINI_MODELS: Record<string, string> = { neon: 'gemini-4-neon', carbon: 'gemini-4-carbon', helium: 'gemini-helium', hydrogen: 'gemini-4-hydrogen' };
export const GEMINI_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
/**
 * The agy model id for a chat's stored family (its base id, or one of the short names above) and level; whatever is not
 * set comes from the default id. `ids`: every id agy lists, when known. A level the family does not offer becomes the
 * nearest one it does (Carbon has no xhigh), and a family with no levels is its bare id.
 */
export function geminiId(model: string | null | undefined, effort: string | null | undefined, def: string, ids: string[] = []): string {
  const d = /^(.*)-(low|medium|high|xhigh)$/.exec(def);
  // Without agy's list only the families known here are taken; anything else (a Claude name) means the default.
  const base = (model && (Object.hasOwn(GEMINI_MODELS, model) ? GEMINI_MODELS[model] : ids.length || Object.values(GEMINI_MODELS).includes(model) ? model : null)) || d?.[1] || def;
  const level = (effort && GEMINI_EFFORTS.includes(effort) ? effort : d?.[2]) || 'high';
  if (!ids.length) return `${base}-${base === GEMINI_MODELS.carbon && level === 'xhigh' ? 'high' : level}`;
  const at = GEMINI_EFFORTS.indexOf(level);
  // Nearest listed level; of two equally near, the higher one.
  const near = [...GEMINI_EFFORTS].reverse().sort((a, b) => Math.abs(GEMINI_EFFORTS.indexOf(a) - at) - Math.abs(GEMINI_EFFORTS.indexOf(b) - at)).find((l) => ids.includes(`${base}-${l}`));
  return near ? `${base}-${near}` : ids.includes(base) ? base : def;
}
