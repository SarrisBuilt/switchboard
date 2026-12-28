// Format adapter for Claude Code transcripts (~/.claude/projects/<dir>/<session>.jsonl).
// Everything that knows Claude's on-disk entry shapes lives in this file; test/ pins it
// with fixtures so a Claude upgrade that changes the format fails loudly here.
import os from 'node:os';
import { splitFiles, type Shown } from './files.ts';

export type NoteKind = 'compact' | 'recap' | 'task' | 'interrupt' | 'command' | 'output' | 'peer' | 'info' | 'error' | 'summary';
// Who wrote a user-role message when it was not the owner: Switchboard itself. Recorded by message id before
// the message is sent (db.ts origins), never read out of its words.
export const ORIGIN_KINDS = ['heartbeat', 'worker_result', 'worker_assignment'] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];
export type MessageOrigin = { kind: OriginKind; sourceSession?: string; taskId?: string };
export type OriginLookup = (uuid: string) => MessageOrigin | undefined;
export type Item = {
  key: string;
  k: 'user' | 'text' | 'think' | 'tool' | 'note';
  at: number;
  text?: string;
  imgs?: string[];       // pictures to show, each "<entry id>/<n>" (see pictureIn)
  files?: Shown[];       // user: files attached to the message (files.ts)
  src?: string;          // user: typed | queued | sdk | suggestion
  origin?: MessageOrigin; // user: set when Switchboard wrote it, absent for a message of the owner's
  note?: NoteKind;
  name?: string;         // tool
  summary?: string;      // tool one-liner
  input?: string;        // tool input, display form
  result?: string;
  isError?: boolean;
  done?: boolean;
  toolId?: string;
  mid?: string;          // assistant message id + block index: matches the live stream overlay
  bi?: number;
};
/** A message the owner sent themselves, not one Switchboard put in the chat. */
export const isHumanUser = (it: Pick<Item, 'k' | 'origin'>): boolean => it.k === 'user' && !it.origin;
export type Change = { append?: Item[]; upsert?: Item[]; reset?: boolean };

export type SessionMeta = {
  sessionId: string; cwd: string; entrypoint: string; version: string;
  firstAt: number; lastAt: number; lastUserAt: number; lastAsstAt: number;
  nPrompts: number; firstPrompt: string; lastPrompt: string;
  aiTitle: string; customTitle: string; agentName: string;
  // Background tasks (shell or async agent) started and not yet reported finished: id -> start ms.
  bg?: Record<string, number>;
  bgLaunch?: Record<string, string>; // tool_use id -> 'start' | 'stop:<task id>' until its result arrives
  pastCut?: 1; // a branch: its own entries have begun (the copies it inherited are behind)
  inherited?: string[]; // a branch: the titles copied in with the parent's entries, not this session's
};

const HOME = os.homedir();
const MAX_TEXT = 60_000;
const MAX_RESULT = 6_000;
const MAX_INPUT = 4_000;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CHAIN = new Set(['user', 'assistant', 'system', 'attachment']);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);
const ts = (e: any) => Date.parse(e?.timestamp ?? '') || 0;
const tag = (s: string, name: string) => s.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim() ?? '';
export const stripReminders = (s: string) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
const shortPath = (p: unknown) => (typeof p === 'string' ? p.replace(HOME, '~') : '');
/** A file as "name · folder": a narrow screen cuts the folder, never the name. */
const fileFirst = (p: unknown) => {
  const s = shortPath(p);
  const i = s.lastIndexOf('/');
  return i > 0 ? `${s.slice(i + 1)} · ${s.slice(0, i)}` : s;
};
const firstLine = (s: unknown) => String(s ?? '').split('\n')[0];
const compact = (v: unknown, n = 160) => {
  const s = JSON.stringify(v ?? {});
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
// The input fields that say what a call is about, most telling first.
const TELLING = ['description', 'title', 'goal', 'query', 'q', 'prompt', 'question', 'name', 'url', 'path', 'id'];
/** A call with no one-liner of its own: its telling field, else its first plain fields, else the JSON. */
function plainInput(i: Record<string, unknown>): string {
  const clipped = (s: string) => (s.length > 160 ? `${s.slice(0, 160)}…` : s);
  const k = TELLING.find((x) => typeof i[x] === 'string' && (i[x] as string).trim());
  if (k) return clipped(firstLine((i[k] as string).trim()));
  const plain = Object.entries(i).filter(([, v]) => (typeof v === 'string' && v.trim()) || typeof v === 'number' || typeof v === 'boolean').slice(0, 3);
  if (plain.length) return clipped(plain.map(([key, v]) => `${key} ${firstLine(String(v).trim())}`).join(' · '));
  return Object.keys(i).length ? compact(i) : '';
}

function textOf(content: unknown): { text: string; images: number } {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  let text = '';
  let images = 0;
  for (const b of content) {
    if (b?.type === 'text' && typeof b.text === 'string') text += (text ? '\n' : '') + b.text;
    else if (b?.type === 'image') images++;
  }
  return { text, images };
}

// The picture types this app takes from a browser and hands to one (never SVG: it can carry script).
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

type Pic = { n: number; tool: string | null; src: any };
const NO_PICS: Pic[] = [];
/**
 * Every picture in an entry, numbered as it sits there: one the owner attached (tool: null),
 * or one a call handed back (tool: that call's id). The number is the picture's name from
 * then on ("<entry id>/<n>"), so it counts them all, also one that cannot be shown.
 */
function pictures(e: any): Pic[] {
  const content = e?.message?.content;
  if (!Array.isArray(content)) return NO_PICS;
  const out: Pic[] = [];
  for (const b of content) {
    if (b?.type === 'image') out.push({ n: out.length, tool: null, src: b.source });
    else if (b?.type === 'tool_result' && Array.isArray(b.content)) {
      for (const x of b.content) if (x?.type === 'image') out.push({ n: out.length, tool: String(b.tool_use_id), src: x.source });
    }
  }
  return out;
}
const showable = (p: Pic) => p.src?.type === 'base64' && IMAGE_TYPES.has(p.src.media_type) && typeof p.src.data === 'string';
/** The names of an entry's pictures that can be shown, among those attached (tool: null) or handed back by one call. */
function picRefs(e: any, pics: Pic[], tool: string | null): string[] | undefined {
  const refs = pics.filter((p) => p.tool === tool && showable(p)).map((p) => `${e.uuid}/${p.n}`);
  return refs.length ? refs : undefined;
}

/** The nth picture of an entry, as a browser takes it. Null when there is none, or it cannot be shown. */
export function pictureIn(e: any, n: number): { type: string; bytes: Buffer } | null {
  const p = pictures(e)[n];
  return p && showable(p) ? { type: p.src.media_type, bytes: Buffer.from(p.src.data, 'base64') } : null;
}

type Classified = { k: 'user'; text: string; files?: Shown[] } | { k: 'note'; note: NoteKind; text: string } | { k: 'skip' };

/** A user-role text is either something the owner typed or a harness-injected turn. */
export function classifyUserText(raw: string): Classified {
  const t = stripReminders(raw);
  if (!t) return { k: 'skip' };
  if (t.startsWith('<task-notification>')) {
    return { k: 'note', note: 'task', text: tag(t, 'summary') || tag(t, 'status') || 'Background task update' };
  }
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) {
    return { k: 'note', note: 'command', text: `${tag(t, 'command-name')} ${tag(t, 'command-args')}`.trim() };
  }
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) {
    const out = (tag(t, 'local-command-stdout') || tag(t, 'local-command-stderr')).replace(ANSI, '').trim();
    return out ? { k: 'note', note: 'output', text: clip(out, 2000) } : { k: 'skip' };
  }
  if (t.startsWith('<local-command-caveat>')) return { k: 'skip' };
  if (t.startsWith('<bash-input>')) return { k: 'note', note: 'command', text: `! ${tag(t, 'bash-input')}` };
  if (t.startsWith('<bash-stdout>') || t.startsWith('<bash-stderr>')) {
    const out = `${tag(t, 'bash-stdout')}\n${tag(t, 'bash-stderr')}`.replace(ANSI, '').trim();
    return out ? { k: 'note', note: 'output', text: clip(out, 2000) } : { k: 'skip' };
  }
  if (t.startsWith('This session is being continued from a previous conversation')) return { k: 'note', note: 'summary', text: clip(t, 20_000) };
  if (/^\[Request interrupted by user/.test(t)) return { k: 'note', note: 'interrupt', text: 'Interrupted' };
  const { text, files } = splitFiles(t);
  return { k: 'user', text: clip(text, MAX_TEXT), ...(files ? { files } : {}) };
}

/**
 * A title for a session nobody has named, from its first prompt: a link shows as its site and
 * a file path as its file name, and the line is cut at a word.
 */
export function promptTitle(prompt: string, max = 60): string {
  const t = prompt
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/https?:\/\/\S+/g, (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } })
    // A path only where one starts (not 24/7/365, not and/or).
    .replace(/(^|[\s("'`])(?:~|\/)\S*\/([^\s/]+)/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const at = t.lastIndexOf(' ', max);
  return `${t.slice(0, at > max * 0.6 ? at : max).replace(/[\s.,;:!?-]+$/, '')}…`;
}

/** What a call did, in one line: the words Claude gave it where it has them, not the raw input. */
export function toolSummary(name: string, input: any): string {
  const i = input ?? {};
  switch (name) {
    case 'Bash': return firstLine(typeof i.description === 'string' && i.description.trim() ? i.description.trim() : i.command);
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': return fileFirst(i.file_path);
    case 'NotebookEdit': return fileFirst(i.notebook_path);
    case 'Grep': return `${i.pattern ?? ''}${i.path ? `  in ${shortPath(i.path)}` : ''}`;
    case 'Glob': return String(i.pattern ?? '');
    case 'WebFetch': return String(i.url ?? '');
    case 'WebSearch': return String(i.query ?? '');
    case 'Task': case 'Agent': return String(i.description ?? i.subagent_type ?? '');
    case 'Skill': return String(i.skill ?? i.command ?? '');
    case 'ToolSearch': return String(i.query ?? '');
    case 'SendMessage': return `to ${i.to ?? '?'}`;
    case 'TodoWrite': return `${(i.todos ?? []).length} items`;
    case 'AskUserQuestion': { const q = i.questions?.[0]?.question; return typeof q === 'string' ? firstLine(q) : ''; }
    default: return typeof i === 'object' && !Array.isArray(i) ? plainInput(i) : compact(i);
  }
}

function toolInput(name: string, input: any): string {
  const i = input ?? {};
  if (name === 'Bash') return clip(String(i.command ?? ''), MAX_INPUT);
  if (name === 'Edit') {
    // Whole, as JSON: the page draws it as a diff (web/src/tool-diff.ts). Cut off it would be no JSON, so a longer one goes as plain text.
    const json = JSON.stringify({ ...i, file_path: shortPath(i.file_path) }, null, 2);
    return json.length <= MAX_INPUT ? json : clip(`${shortPath(i.file_path)}\n--- old\n${i.old_string ?? ''}\n+++ new\n${i.new_string ?? ''}`, MAX_INPUT);
  }
  if (name === 'Write') return clip(`${shortPath(i.file_path)}\n${i.content ?? ''}`, MAX_INPUT);
  return clip(JSON.stringify(i, null, 2), MAX_INPUT);
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return clip(stripReminders(content).replace(ANSI, ''), MAX_RESULT);
  const { text, images } = textOf(content);
  const s = stripReminders(text).replace(ANSI, '') + (images ? `${text ? '\n' : ''}[${images} image${images > 1 ? 's' : ''}]` : '');
  return clip(s, MAX_RESULT);
}

/**
 * The ids an entry's message may have been sent under. One that joined a running turn is written as
 * an attachment with an id of its own; the id it was sent under is its source_uuid.
 */
export const originIds = (e: any): string[] => [e.uuid, e.attachment?.uuid, e.attachment?.source_uuid].filter((id) => typeof id === 'string');
/** An entry's recorded origin, by the id it was sent under. */
function originIn(e: any, originOf: OriginLookup | undefined): MessageOrigin | undefined {
  if (!originOf) return undefined;
  for (const id of originIds(e)) {
    const o = originOf(id);
    if (o) return o;
  }
  return undefined;
}

/**
 * One open conversation. Entries arrive in file order (initial load and live tail use the
 * same path). The shown path is the ancestors of the latest message (crossing compaction
 * via logicalParentUuid) plus side entries hanging off it, so a rewind hides the
 * abandoned branch.
 */
export class Conversation {
  list: Item[] = [];
  private order: string[] = [];
  private parent = new Map<string, string | null>();
  // Every other id an entry's message was sent under (originIds) -> the entry's own id.
  private aliases = new Map<string, string>();
  private queued = new Set<string>(); // items of messages that joined a turn already running, by key
  private isMsg = new Map<string, boolean>();
  private itemsOf = new Map<string, Item[]>();
  private tools = new Map<string, Item>();
  private blocks = new Map<string, number>();
  private included = new Set<string>();
  private leaf: string | null = null;
  // The last entry on the shown path: where a branch made now is cut.
  tip: string | null = null;
  // File position of each entry. A new message whose parent sits before the latest
  // message is a fork (rewind); anything at or after it is a continuation.
  private pos = new Map<string, number>();
  // Where the line of each entry that holds pictures sits in the file (byte offset, length):
  // a picture is read from there when it is asked for, never kept here.
  private spans = new Map<string, [number, number]>();
  // Which tool calls an entry answers (by its tool_result blocks): so a cut is refused while a
  // call it would carry is still open. Keyed by the raw entry, independent of what is shown.
  private resolved = new Map<string, string[]>();
  private originOf: OriginLookup | undefined;

  /** `originOf`: which messages Switchboard wrote (db.ts origins.get). Without it every user message reads as the owner's. */
  constructor(originOf?: OriginLookup) { this.originOf = originOf; }

  consume(e: any, span?: [number, number]): Change | null {
    if (!e || typeof e !== 'object' || e.isSidechain) return null;
    // Claude writes a stretch of entries again after a compaction, under the same ids and with
    // the same content. An id met a second time changes nothing: what is shown, and the place
    // its pictures are read from, both stay the first entry's.
    if (e.uuid && this.parent.has(e.uuid)) return null;
    const pics = e.type === 'user' && e.uuid ? pictures(e) : NO_PICS;
    if (span && pics.length) this.spans.set(e.uuid, span);
    const upsert = this.attachResults(e, pics);
    if (!e.uuid || !CHAIN.has(e.type)) return upsert.length ? { upsert } : null;

    const uuid: string = e.uuid;
    // A compaction boundary continues from what was on screen when it was written. Its
    // logicalParentUuid is not trustworthy: Claude can re-parent that entry under the
    // summary that follows, which turns the parent walk into a loop.
    const par: string | null = e.type === 'system' && e.subtype === 'compact_boundary'
      ? this.leaf ?? e.logicalParentUuid ?? null
      : e.parentUuid ?? e.logicalParentUuid ?? null;
    // Tool results only carry data for earlier tool cards; they never start a fork.
    const content = e.message?.content;
    const resultsOnly = e.type === 'user' && Array.isArray(content) && content.length > 0 && content.every((b: any) => b?.type === 'tool_result');
    const msg = e.type === 'assistant' || (e.type === 'user' && !resultsOnly);
    this.parent.set(uuid, par);
    for (const id of originIds(e)) if (id !== uuid) this.aliases.set(id, uuid);
    this.isMsg.set(uuid, msg);
    this.pos.set(uuid, this.order.length);
    this.order.push(uuid);
    const items = this.toItems(e, pics);
    this.itemsOf.set(uuid, items);

    // A null or unknown parent (history outside this file) counts as a continuation.
    const known = par !== null && this.parent.has(par);
    if (msg) {
      const atTip = this.leaf === null || !known || (this.included.has(par!) && this.pos.get(par!)! >= this.pos.get(this.leaf)!);
      this.leaf = uuid;
      if (!atTip) { this.rebuild(); return { reset: true }; }
    } else if (known && !this.included.has(par!)) {
      return upsert.length ? { upsert } : null; // side entry off an abandoned branch
    }
    this.included.add(uuid);
    this.tip = uuid;
    this.list.push(...items);
    return items.length || upsert.length ? { append: items, upsert } : null;
  }

  /**
   * Any entry id this file has held: shown, hidden (no card of its own) or on an abandoned branch. Also the id a
   * message was sent under, when it joined a running turn and was written under another.
   */
  has(uuid: string): boolean { return this.parent.has(uuid) || this.aliases.has(uuid); }

  /** Did this item's message join a turn already running, rather than begin one? */
  isQueued(key: string): boolean { return this.queued.has(key); }

  /** Where the message sent under this id starts in `list`; -1 when it is not on the shown path. */
  indexOf(uuid: string): number {
    const canonical = this.parent.has(uuid) ? uuid : this.aliases.get(uuid);
    return canonical === undefined ? -1 : this.list.findIndex((it) => it.key === canonical || it.key.startsWith(`${canonical}:`));
  }

  /**
   * Can a branch be cut after this entry: it is on the shown path, no call made at or before it is
   * still unanswered within that prefix (a fork carrying an open call cannot start), and, when the
   * owner picked the point (`mustBeReply`), it is one of Claude's replies, not a user or tool entry.
   */
  cutOk(uuid: string, mustBeReply = false): boolean {
    if (!this.included.has(uuid)) return false;
    const items = this.itemsOf.get(uuid) ?? [];
    if (mustBeReply && !items.some((it) => it.k === 'text')) return false;
    const cutPos = this.pos.get(uuid)!;
    const open = new Set<string>();
    for (const id of this.order) {
      const p = this.pos.get(id)!;
      if (p > cutPos) break;
      if (!this.included.has(id)) continue;
      for (const it of this.itemsOf.get(id) ?? []) if (it.k === 'tool' && it.toolId) open.add(it.toolId);
      for (const tid of this.resolved.get(id) ?? []) open.delete(tid);
    }
    return open.size === 0;
  }

  /**
   * Where a branch made now is cut: Claude's last reply on the shown path (never a trailing entry
   * with no card of its own, so the boundary is always a visible message a fork can carry). Null
   * when nothing has been answered yet.
   */
  endCut(): string | null {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i];
      if (this.included.has(id) && (this.itemsOf.get(id) ?? []).some((it) => it.k === 'text') && this.cutOk(id)) return id;
    }
    return null;
  }

  /**
   * Where a branch cut at this entry ends on screen: the key of the last item shown at or before
   * its place in the file (a tool's result entry has no item of its own, so the walk goes back to
   * its call; a cut the branch has since rewound past still resolves to the last item before it).
   * Null when the entry was never in this file.
   */
  cutKey(uuid: string): string | null {
    const at = this.pos.get(uuid);
    if (at === undefined) return null;
    for (let i = Math.min(at, this.order.length - 1); i >= 0; i--) {
      if (!this.included.has(this.order[i])) continue;
      const items = this.itemsOf.get(this.order[i]);
      if (items?.length) return items[items.length - 1].key;
    }
    return null;
  }

  /** Where an entry that holds pictures sits in the file, as consume() was told. */
  span(uuid: string) { return this.spans.get(uuid); }

  private rebuild() {
    const path = new Set<string>();
    for (let u = this.leaf; u && !path.has(u); u = this.parent.get(u) ?? null) path.add(u);
    this.included = new Set();
    this.tip = null;
    for (const id of this.order) {
      const p = this.parent.get(id) ?? null;
      if (path.has(id) || (!this.isMsg.get(id) && p !== null && this.included.has(p))) { this.included.add(id); this.tip = id; }
    }
    this.list = [];
    for (const id of this.order) {
      if (!this.included.has(id)) continue;
      this.list.push(...(this.itemsOf.get(id) ?? []));
    }
  }

  private attachResults(e: any, pics: Pic[]): Item[] {
    const out: Item[] = [];
    if (e.type !== 'user' || !Array.isArray(e.message?.content)) return out;
    const ids: string[] = [];
    for (const b of e.message.content) {
      if (b?.type !== 'tool_result') continue;
      ids.push(String(b.tool_use_id)); // recorded even if its call is not in this file (a fork's prefix)
      const it = this.tools.get(b.tool_use_id);
      if (!it) continue;
      it.result = resultText(b.content);
      it.imgs = picRefs(e, pics, String(b.tool_use_id));
      it.isError = b.is_error === true;
      it.done = true;
      out.push(it);
    }
    if (ids.length && e.uuid) this.resolved.set(e.uuid, ids);
    return out;
  }

  private toItems(e: any, pics: Pic[]): Item[] {
    const at = ts(e);
    const key = e.uuid as string;
    switch (e.type) {
      case 'user': {
        if (e.isMeta) {
          if (e.origin?.kind !== 'peer') return [];
          const { text } = textOf(e.message?.content);
          return [{ key, k: 'note', note: 'peer', at, text: clip(stripReminders(text), 4000) }];
        }
        if (e.isCompactSummary) return [{ key, k: 'note', note: 'summary', at, text: clip(textOf(e.message?.content).text, 20_000) }];
        const { text } = textOf(e.message?.content);
        const imgs = picRefs(e, pics, null);
        if (!text && !imgs) return [];
        if (e.origin?.kind === 'task-notification') return [{ key, k: 'note', note: 'task', at, text: tag(text, 'summary') || tag(text, 'status') || 'Background task update' }];
        const c = text ? classifyUserText(text) : ({ k: 'user', text: '' } as Classified);
        const origin = originIn(e, this.originOf);
        if (c.k === 'skip') return imgs ? [{ key, k: 'user', at, text: '', imgs, ...(origin ? { origin } : { src: e.promptSource }) }] : [];
        if (c.k === 'note') return [{ key, k: 'note', note: c.note, at, text: c.text }];
        return [{ key, k: 'user', at, text: c.text, imgs, files: c.files,
          ...(origin ? { origin } : { src: e.promptSource ?? (e.origin?.kind === 'human' ? 'typed' : undefined) }) }];
      }
      case 'assistant': {
        const mid: string | undefined = e.message?.id;
        const blocks = Array.isArray(e.message?.content) ? e.message.content : [];
        if (e.isApiErrorMessage || e.message?.model === '<synthetic>') {
          const { text } = textOf(blocks);
          return text ? [{ key, k: 'note', note: 'error', at, text: clip(text, 4000) }] : [];
        }
        const out: Item[] = [];
        blocks.forEach((b: any, i: number) => {
          const bi = mid ? (this.blocks.get(mid) ?? 0) : 0;
          if (mid) this.blocks.set(mid, bi + 1);
          const k = blocks.length > 1 ? `${key}:${i}` : key;
          if (b?.type === 'text' && b.text?.trim()) out.push({ key: k, k: 'text', at, text: clip(b.text, MAX_TEXT), mid, bi });
          else if (b?.type === 'thinking' && b.thinking?.trim()) out.push({ key: k, k: 'think', at, text: clip(b.thinking, MAX_TEXT), mid, bi });
          else if (b?.type === 'tool_use') {
            const it: Item = { key: k, k: 'tool', at, name: b.name, toolId: b.id, summary: toolSummary(b.name, b.input), input: toolInput(b.name, b.input), done: false, mid, bi };
            this.tools.set(b.id, it);
            out.push(it);
          }
        });
        return out;
      }
      case 'system': {
        const text = typeof e.content === 'string' ? e.content : '';
        switch (e.subtype) {
          case 'compact_boundary': return [{ key, k: 'note', note: 'compact', at, text: 'Conversation compacted' }];
          case 'away_summary': return text ? [{ key, k: 'note', note: 'recap', at, text: clip(text, 4000) }] : [];
          case 'local_command': {
            const c = classifyUserText(text);
            return c.k === 'note' ? [{ key, k: 'note', note: c.note, at, text: c.text }] : [];
          }
          case 'informational': case 'model_refusal_fallback':
            return text ? [{ key, k: 'note', note: e.level === 'error' ? 'error' : 'info', at, text: clip(text, 2000) }] : [];
          case 'api_error': return [{ key, k: 'note', note: 'error', at, text: clip(text || 'API error', 2000) }];
          default: return [];
        }
      }
      case 'attachment': {
        const a = e.attachment;
        if (a?.type !== 'queued_command') return [];
        const { text } = textOf(a.prompt); // plain text, or content blocks for a message that came in over stream-json
        if (!text) return [];
        // Written by Claude Code or another session, not by them: as for a message of its own (case 'user').
        if (a.isMeta && a.origin?.kind !== 'peer') return [];
        this.queued.add(key);
        if (a.isMeta) return [{ key, k: 'note', note: 'peer', at, text: clip(stripReminders(text), 4000) }];
        if (a.commandMode === 'task-notification') return [{ key, k: 'note', note: 'task', at, text: tag(text, 'summary') || 'Background task update' }];
        const c = classifyUserText(text);
        if (c.k === 'user') {
          const origin = originIn(e, this.originOf);
          return [{ key, k: 'user', at, text: c.text, files: c.files, ...(origin ? { origin } : { src: 'queued' }) }];
        }
        return c.k === 'note' ? [{ key, k: 'note', note: c.note, at, text: c.text }] : [];
      }
    }
    return [];
  }
}

const BG_ID = /(?:^Command running in background with ID: |agentId: )([A-Za-z0-9_-]{4,})/m;
const BG_END = /<task-id>([A-Za-z0-9_-]+)<\/task-id>/g;

/** Running metadata for the session list; fed every line, cheap, resumable from an offset. */
export class MetaAcc {
  m: SessionMeta;
  private cut: string | null;
  private originOf: OriginLookup | undefined;
  /**
   * `cut`: for a branch, the last entry it inherited. The parent's title travels with the copies and is not this session's.
   * `originOf`: which messages Switchboard wrote. They are activity, but never count as a prompt of the owner's.
   */
  constructor(init?: SessionMeta, cut: string | null = null, originOf?: OriginLookup) {
    this.m = init ?? {
      sessionId: '', cwd: '', entrypoint: '', version: '', firstAt: 0, lastAt: 0, lastUserAt: 0, lastAsstAt: 0,
      nPrompts: 0, firstPrompt: '', lastPrompt: '', aiTitle: '', customTitle: '', agentName: '',
    };
    this.cut = cut;
    this.originOf = originOf;
  }

  consume(e: any) {
    if (!e || typeof e !== 'object') return;
    const m = this.m;
    if (e.type === 'ai-title' || e.type === 'custom-title') {
      const text = String(e.aiTitle ?? e.customTitle ?? '');
      // Before the cut the title is the parent's, copied in. Claude also keeps that copy in the
      // branch's own state and writes it again each turn: the same words stay the parent's.
      if (this.cut && !m.pastCut) { (m.inherited ??= []).push(text); return; }
      if (m.inherited?.includes(text)) return;
    } else if (this.cut && !m.pastCut && e.uuid === this.cut) {
      m.pastCut = 1;
    }
    this.trackBackground(e);
    switch (e.type) {
      case 'ai-title': if (typeof e.aiTitle === 'string') m.aiTitle = e.aiTitle; return;
      case 'custom-title': if (typeof e.customTitle === 'string') m.customTitle = e.customTitle; return;
      case 'agent-name': if (typeof e.agentName === 'string') m.agentName = e.agentName; return;
    }
    if (!CHAIN.has(e.type) || e.isSidechain) return;
    const at = ts(e);
    if (at) { m.firstAt ||= at; m.lastAt = Math.max(m.lastAt, at); }
    if (!m.sessionId && e.sessionId) m.sessionId = e.sessionId;
    if (!m.cwd && e.cwd) m.cwd = e.cwd;
    if (!m.entrypoint && e.entrypoint) m.entrypoint = e.entrypoint;
    if (e.version) m.version = e.version;
    if (e.type === 'assistant' && !e.isApiErrorMessage && Array.isArray(e.message?.content) && e.message.content.some((b: any) => b?.type === 'text')) {
      m.lastAsstAt = Math.max(m.lastAsstAt, at);
    }
    let prompt = '';
    if (e.type === 'user' && !e.isMeta && !e.isCompactSummary && e.origin?.kind !== 'task-notification') {
      const { text } = textOf(e.message?.content);
      const c = text ? classifyUserText(text) : null;
      if (c?.k === 'user') prompt = c.text || (c.files?.map((f) => f.name).join(', ') ?? '');
    } else if (e.type === 'attachment' && e.attachment?.type === 'queued_command' && e.attachment.commandMode === 'prompt' && !e.attachment.isMeta) {
      const c = classifyUserText(textOf(e.attachment.prompt).text);
      if (c.k === 'user') prompt = c.text || (c.files?.map((f) => f.name).join(', ') ?? '');
    }
    if (prompt && !originIn(e, this.originOf)) {
      const short = prompt.replace(/\s+/g, ' ').slice(0, 240);
      m.nPrompts++;
      if (!m.firstPrompt) m.firstPrompt = short;
      m.lastPrompt = short;
      m.lastUserAt = Math.max(m.lastUserAt, at);
    }
  }

  // Background work the session started and has not heard back about: only real launches
  // count (Bash with run_in_background, Agent/Task), so a tool result that merely quotes a
  // task id does not. Finished = a task notification naming it, or a TaskStop of it.
  private trackBackground(e: any) {
    if (e.isSidechain) return;
    const at = ts(e) || Date.now();
    const bg = (this.m.bg ??= {});
    const launch = (this.m.bgLaunch ??= {});
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type !== 'tool_use') continue;
        if (b.name === 'Bash' && b.input?.run_in_background === true) launch[b.id] = 'start';
        else if ((b.name === 'Agent' || b.name === 'Task') && b.input?.run_in_background !== false) launch[b.id] = 'start';
        else if ((b.name === 'TaskStop' || b.name === 'KillShell' || b.name === 'KillBash') && (b.input?.task_id || b.input?.shell_id)) {
          launch[b.id] = `stop:${b.input.task_id ?? b.input.shell_id}`;
        }
      }
    } else if (e.type === 'user' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type === 'tool_result' && launch[b.tool_use_id]) {
          const kind = launch[b.tool_use_id];
          delete launch[b.tool_use_id];
          if (kind.startsWith('stop:')) { delete bg[kind.slice(5)]; continue; }
          const text = typeof b.content === 'string' ? b.content : textOf(b.content).text;
          const mm = text.match(BG_ID);
          if (mm) bg[mm[1]] = at;
        } else if (b?.type === 'text' && b.text?.includes('<task-id>')) {
          for (const mm of b.text.matchAll(BG_END)) delete bg[mm[1]];
        }
      }
    } else if (e.type === 'user' && typeof e.message?.content === 'string' && e.message.content.includes('<task-id>')) {
      for (const mm of e.message.content.matchAll(BG_END)) delete bg[mm[1]];
    } else if (e.type === 'attachment') {
      for (const mm of textOf(e.attachment?.prompt).text.matchAll(BG_END)) delete bg[mm[1]];
    }
    // Bounded: anything a day old is long gone with its process.
    for (const [k, v] of Object.entries(bg)) if (at - v > 86400_000) delete bg[k];
  }
}
