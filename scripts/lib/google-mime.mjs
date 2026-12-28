// Gmail message text both ways: an RFC 2822 UTF-8 draft built for the API's raw field, and a fetched message's MIME
// tree read back into headers, a plain body and an attachment list. Pure functions (tested in test/google-mcp.test.ts).
import crypto from 'node:crypto';
import { ToolError } from './mcp-stdio.mjs';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64url = (s) => Buffer.from(String(s ?? ''), 'base64url');

/** A header value must stay one line: a CR, LF or NUL would let text start a new header (or the body). */
function headerSafe(v, k) {
  if (/[\r\n\0]/.test(v)) throw new ToolError(`${k} must not contain line breaks.`);
  return v.trim();
}

/** RFC 2047 encoded words for non-ASCII text, each at most 75 characters, never splitting a character. */
export function encodeWord(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words = []; let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch) > 45) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

/** Split an address list on commas outside quotes and angle brackets. */
export function splitAddresses(v) {
  const out = []; let cur = ''; let q = false; let angle = false;
  for (const ch of v) {
    if (ch === '"') q = !q;
    else if (ch === '<' && !q) angle = true;
    else if (ch === '>' && !q) angle = false;
    if (ch === ',' && !q && !angle) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** An address header: each item has an @, a non-ASCII display name is encoded, the address itself stays as typed. */
export function addressHeader(v, k) {
  const raw = Array.isArray(v) ? v.join(', ') : v;
  if (typeof raw !== 'string') throw new ToolError(`${k} must be a string or a list of strings.`);
  const items = splitAddresses(headerSafe(raw, k));
  if (!items.length) return '';
  return items.map((it) => {
    const m = it.match(/^"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>$/);
    if (m) return m[1].trim() ? `${/^[\x20-\x7e]*$/.test(m[1]) ? `"${m[1].trim().replace(/"/g, '')}"` : encodeWord(m[1].trim())} <${m[2]}>` : `<${m[2]}>`;
    if (/^[^\s<>@",]+@[^\s<>@",]+$/.test(it)) return it;
    throw new ToolError(`${k} has an address that does not look right: ${it.slice(0, 80)}`);
  }).join(', ');
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/**
 * Plain text as one flat div with <br> between lines: Gmail's web composer put blank divs before nested line divs and
 * wrapped them in white <font> tags, hence also the explicit color. A space at either end of a line or after another
 * space becomes &nbsp; (a tab counts as four), so indents survive and lines still wrap.
 */
export function textToHtml(text) {
  const src = String(text ?? '');
  if (src === '') return '<div dir="ltr" style="color:#000000"><br></div>';
  const lines = src.replace(/\r\n?/g, '\n').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]).replace(/\t/g, '    ').split('\n')
    .map((l) => l.replace(/(?<=^| ) | (?=$)/g, '&nbsp;'));
  if (lines.at(-1) === '') lines.push(''); // browsers do not show a div's last <br>, so an empty last line needs one more
  return `<div dir="ltr" style="color:#000000">${lines.join('<br>')}</div>`;
}

/** Base64 of UTF-8 text, wrapped at 76 characters. */
const b64Lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}(?=.)/g, '$&\r\n');

/**
 * The raw (base64url) form of a UTF-8 message holding the body as plain text and as HTML: a draft with no HTML part
 * opens in Gmail's narrow "Plain text" mode. Every header value is checked for line breaks; both parts go as base64
 * so any text survives unchanged.
 */
export function buildRaw({ to, cc, bcc, subject, body, inReplyTo, references }) {
  const lines = [];
  const add = (k, v) => { if (v) lines.push(`${k}: ${v}`); };
  add('To', addressHeader(to, 'to'));
  if (cc !== undefined) add('Cc', addressHeader(cc, 'cc'));
  if (bcc !== undefined) add('Bcc', addressHeader(bcc, 'bcc'));
  add('Subject', encodeWord(headerSafe(subject ?? '', 'subject')));
  if (inReplyTo) add('In-Reply-To', headerSafe(inReplyTo, 'inReplyTo'));
  if (references) add('References', headerSafe(Array.isArray(references) ? references.join(' ') : references, 'references'));
  const text = String(body ?? '').replace(/\r\n?|\n/g, '\r\n');
  const boundary = `sb-${crypto.randomBytes(16).toString('hex')}`;
  lines.push('MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${boundary}"`, '');
  for (const [type, content] of [['text/plain', text], ['text/html', textToHtml(text)]]) {
    lines.push(`--${boundary}`, `Content-Type: ${type}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64', '', b64Lines(content));
  }
  lines.push(`--${boundary}--`, '');
  return b64url(lines.join('\r\n'));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** HTML mail as readable text: scripts and styles dropped, breaks kept, tags removed, entities decoded. */
export function stripHtml(html) {
  return String(html)
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeText(data, mimeHeaders) {
  const ct = mimeHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const charset = /charset="?([\w-]+)"?/i.exec(ct)?.[1] ?? 'utf-8';
  const buf = fromB64url(data);
  try { return new TextDecoder(charset).decode(buf); } catch { return buf.toString('utf8'); }
}

/** The headers a reader wants, by lower-case name. */
export function headerMap(payload) {
  const want = ['from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'in-reply-to', 'references'];
  const out = {};
  for (const h of payload?.headers ?? []) { const k = h.name.toLowerCase(); if (want.includes(k) && !(k in out)) out[k] = h.value; }
  return out;
}

const isText = (p) => !p.filename && ['text/plain', 'text/html'].includes((p.mimeType ?? '').toLowerCase());
function parts(p, out = []) { if (p) { out.push(p); for (const c of p.parts ?? []) parts(c, out); } return out; }

/**
 * The text parts whose content Gmail left behind an attachment id (a large body): the plain one if there is one,
 * else the HTML one. Their ids are fetched and passed back to readMessage as `fetched`.
 */
export function bodyAttachmentIds(msg) {
  const text = parts(msg?.payload).filter(isText);
  const plain = text.filter((p) => p.mimeType.toLowerCase() === 'text/plain');
  const pick = plain.length ? plain : text;
  return pick.slice(0, 1).filter((p) => !p.body?.data && p.body?.attachmentId).map((p) => ({ attachmentId: p.body.attachmentId, size: p.body.size ?? 0 }));
}

/**
 * A fetched message (format=full) as { headers, body, attachments }: text/plain preferred, stripped HTML otherwise.
 * fetched: attachment id -> base64url data for a body Gmail kept behind an attachment id; without it, bodyIncomplete
 * (also when only the plain part is missing and the HTML one stands in for it).
 * Every attachment carries its partId: a small one Gmail sent inline (no attachmentId) is saved by partId.
 * scrub runs on the whole decoded body before it is cut, so a secret straddling the cut never leaves its start behind.
 */
export function readMessage(msg, maxBodyChars = 12_000, fetched = {}, scrub = (s) => s) {
  let plain = null; let html = null; let plainIncomplete = false; let htmlIncomplete = false; const attachments = [];
  for (const p of parts(msg.payload)) {
    const mime = (p.mimeType ?? '').toLowerCase();
    if (p.filename && (p.body?.attachmentId || p.body?.data)) {
      attachments.push({ filename: p.filename, mimeType: p.mimeType, size: p.body?.size ?? 0, attachmentId: p.body?.attachmentId ?? null, partId: p.partId ?? null, messageId: msg.id,
        ...(p.body?.attachmentId ? {} : { inline: true }) });
      continue;
    }
    if (!isText(p)) continue;
    const data = p.body?.data ?? (p.body?.attachmentId ? fetched[p.body.attachmentId] : undefined);
    if (data === undefined) { if (p.body?.attachmentId) { if (mime === 'text/plain') plainIncomplete = true; else htmlIncomplete = true; } continue; }
    if (mime === 'text/plain' && plain === null) plain = decodeText(data, p.headers ?? []);
    else if (mime === 'text/html' && html === null) html = decodeText(data, p.headers ?? []);
  }
  let body = scrub(plain ?? (html !== null ? stripHtml(html) : ''));
  const truncated = body.length > maxBodyChars;
  if (truncated) body = body.slice(0, maxBodyChars);
  const h = headerMap(msg.payload);
  return { messageId: msg.id, threadId: msg.threadId, labelIds: msg.labelIds ?? [], from: h.from, to: h.to, cc: h.cc, bcc: h.bcc, subject: h.subject, date: h.date,
    rfc822MessageId: h['message-id'], inReplyTo: h['in-reply-to'], references: h.references, snippet: msg.snippet, body, bodyTruncated: truncated,
    ...(plain === null && (plainIncomplete || (html === null && htmlIncomplete)) ? { bodyIncomplete: true } : {}), attachments };
}

/** One part of a message by its partId, or null. */
export const partById = (msg, partId) => parts(msg?.payload).find((p) => p.partId === partId) ?? null;
