// Files the owner attaches to a message that are not pictures sent inline: a PDF, a sheet, a
// document, code. Each is saved on this machine under <data>/files/<session>/<file id>/<name>,
// and the message carries one line per file naming where it is, so Claude (or Codex) opens it
// with its own tools. Those lines are the only record: the conversation turns them back into
// file cards (splitFiles), and a card downloads the file from its folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';

export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_TOTAL = 2 * 1024 * 1024 * 1024; // everything kept, all sessions together
export const MAX_FILES = 10; // per message
const SID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const FID = /^[A-Za-z0-9_-]{12}$/;

export type Saved = { id: string; name: string; size: number; path: string };
export type Shown = { name: string; size: string; ref: string }; // ref = "<session>/<file id>/<name>"

/** `status`: what the page is answered with. */
export class FileError extends Error { status: number; constructor(message: string, status = 400) { super(message); this.status = status; } }

let inflight = 0; // bytes promised to uploads still arriving, so two at once cannot pass the cap together

/** A name that is safe as one path part and cannot break the note line. */
export function safeName(raw: string): string {
  let n = path.basename(String(raw ?? '').replace(/\\/g, '/'))
    .replace(/[\x00-\x1f\x7f[\]]/g, '_').trim().replace(/^\.+/, '_');
  if (n.length > 120) {
    const ext = path.extname(n).slice(0, 16);
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n || 'file';
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---- the note a message carries, and reading it back ----

const LINE = new RegExp(`^\\[Attached file: (.+) \\(([^()]+)\\) at (/.*/files/(${SID})/([A-Za-z0-9_-]{12})/([^/]+))\\]$`);
const READ = /^\[Read the attached files? before answering\.\]$/;

export function fileNote(files: Saved[]): string {
  if (!files.length) return '';
  const lines = files.map((f) => `[Attached file: ${f.name} (${fmtSize(f.size)}) at ${f.path}]`);
  return `${lines.join('\n')}\n[Read the attached file${files.length > 1 ? 's' : ''} before answering.]`;
}

/** The message text without its file lines, and the files they name. */
export function splitFiles(text: string): { text: string; files?: Shown[] } {
  if (!text.includes('[Attached file: ')) return { text };
  const files: Shown[] = [];
  const keep: string[] = [];
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m) files.push({ name: m[1], size: m[2], ref: `${m[4]}/${m[5]}/${m[6]}` });
    else if (!(files.length && READ.test(line))) keep.push(line);
  }
  return files.length ? { text: keep.join('\n').trim(), files } : { text };
}

// ---- on disk ----

const sessionDir = (root: string, sid: string) => path.join(root, sid);

// SHORTCUT: walks every saved file on each upload; keep a running total if uploads number in the thousands.
function usedBytes(root: string): number {
  let total = 0;
  const walk = (d: string) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* gone */ } }
    }
  };
  walk(root);
  return total;
}

/**
 * Save one upload. The body is counted as it arrives; anything over the cap, or cut off, leaves nothing behind. Nor does one
 * that `beforeCommit` throws a FileError for: asked once the whole body is in, with no wait between it and the file's own name.
 */
export async function save(root: string, sid: string, rawName: string, declared: number, body: Readable, beforeCommit?: () => void): Promise<Saved> {
  if (!new RegExp(`^${SID}$`).test(sid)) throw new FileError('Bad session id');
  if (declared > MAX_FILE) throw new FileError(`Files can be up to ${fmtSize(MAX_FILE)}`);
  // A body of unknown length is held to the per-file cap, so that much is set aside for it.
  const reserve = declared >= 0 ? declared : MAX_FILE;
  if (usedBytes(root) + inflight + reserve > MAX_TOTAL) throw new FileError('Attached files have used the 2 GB kept for them');
  const name = safeName(rawName);
  const id = crypto.randomBytes(9).toString('base64url');
  const dir = path.join(sessionDir(root, sid), id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, name);
  const part = path.join(dir, '.part');
  let size = 0;
  inflight += reserve;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_FILE || (declared >= 0 && size > declared) ? new FileError(`Files can be up to ${fmtSize(MAX_FILE)}`) : null, chunk);
    },
  });
  try {
    await pipeline(body, count, fs.createWriteStream(part, { mode: 0o600 }));
    if (body.readableAborted) throw new FileError('The upload was cut off');
    beforeCommit?.();
    fs.renameSync(part, dest);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e instanceof FileError ? e : new FileError('The upload did not finish');
  } finally {
    inflight -= reserve;
  }
  return { id, name, size, path: dest };
}

/**
 * A file saved for one session, attached to a message of another: its folder moves over, so its
 * path in the message and its download both belong to the session that has it. This happens when
 * a new session's first message failed and is sent again as a different new session.
 */
export function adopt(root: string, from: string, fid: string, to: string): Saved | null {
  if (!find(root, from, fid) || !new RegExp(`^${SID}$`).test(to)) return null;
  fs.mkdirSync(sessionDir(root, to), { recursive: true, mode: 0o700 });
  try { fs.renameSync(path.join(sessionDir(root, from), fid), path.join(sessionDir(root, to), fid)); } catch { return null; }
  return find(root, to, fid);
}

/** A file saved earlier for this session, or null. */
export function find(root: string, sid: string, fid: string): Saved | null {
  if (!new RegExp(`^${SID}$`).test(sid) || !FID.test(fid)) return null;
  const dir = path.join(sessionDir(root, sid), fid);
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => n !== '.part'); } catch { return null; }
  if (names.length !== 1) return null;
  const p = path.join(dir, names[0]);
  try {
    const st = fs.statSync(p);
    return st.isFile() ? { id: fid, name: names[0], size: st.size, path: p } : null;
  } catch { return null; }
}
