// Small shared pieces: icons, status dot, time labels, markdown, the modal dialog.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { useStore, dismiss, undo, toast, type Session, type Group } from './store';
import { shouldShutOnLock } from './lock-guard';
import type { Word } from './status';
import type { CrewFlag } from './drawer';
import { nameOf, type Boss } from './called';

const PATHS: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5',
  chevron: 'M9 6l6 6-6 6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  pin: 'M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5zM12 14v6',
  archive: 'M4 7h16v13H4zM3 4h18v3H3zM10 11h4',
  terminal: 'M4 5h16v14H4zM7 9l3 3-3 3M12 15h5',
  stop: 'M7 7h10v10H7z',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3',
  micoff: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16',
  loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  speaker: 'M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12',
  send: 'M5 12h13M13 6l6 6-6 6',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  clip: 'M21 11l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8L13.2 3.2a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6L15 6.6',
  file: 'M14 3H6v18h12V7zM14 3v4h4',
  back: 'M15 6l-6 6 6 6',
  x: 'M6 6l12 12M18 6L6 18',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  takeover: 'M12 4v10M8 10l4 4 4-4M5 19h14',
  power: 'M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0',
  pencil: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
  phone: 'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2',
  lanes: 'M4 6h8M10 12h10M4 18h12',
  branch: 'M6 3v12M18 9a9 9 0 0 1-9 9M21 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
};
/** A byte count as people read it. */
export const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function Icon({ name, size = 16, className = '' }: { name: keyof typeof PATHS | string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}

/** The lab's mark. Its bubbles rise while `live`: something is working. */
export function Flask({ size = 18, live, title, className = '' }: { size?: number; live?: boolean; title?: string; className?: string }) {
  const from = (dx: number, dy: number) => ({ '--dx': `${dx}px`, '--dy': `${dy}px` }) as CSSProperties;
  return (
    <svg width={size} height={size} viewBox="6 4 54 54" className={`flask shrink-0 ${live ? 'live' : ''} ${className}`} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <path d="M21.5 23h17M25.5 23v8.5L14.4 48.7A3.5 3.5 0 0 0 17.3 54h25.4a3.5 3.5 0 0 0 2.9-5.3L34.5 31.5V23" fill="none" stroke="currentColor" strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19.5 42h21l4.3 6.7a3.2 3.2 0 0 1-2.7 4.9H17.9a3.2 3.2 0 0 1-2.7-4.9z" fill="currentColor" />
      <g fill="currentColor">
        <circle cx="33.5" cy="15" r="3" style={from(-3, 9)} /><circle cx="43.5" cy="11" r="3.7" style={from(-12, 13)} /><circle cx="50.5" cy="21" r="2.4" style={from(-19, 4)} />
      </g>
    </svg>
  );
}

/** The mark while Gemini is the boss: a four-point spark in the accent colour, turning slowly while something works. */
export function Spark({ size = 18, live, title, className = '' }: { size?: number; live?: boolean; title?: string; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={`spark shrink-0 text-accent ${live ? 'live' : ''} ${className}`} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <path d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.900 4.9-10.5 10.5C11.400 16.900 7.100 12.600 1.500 12 7.100 11.400 11.400 7.100 12 1.500z" fill="currentColor" />
    </svg>
  );
}

const HUES = [255, 300, 350, 50, 205, 125, 90, 20];
/** A group's colour, for .gtag. It follows the group (`n`: its place among all groups ever made), never its place in the list. */
export const hueOf = (g: Group) => ({ '--h': agentOf(g) ? AGENT[agentOf(g)!] : HUES[g.n % HUES.length] }) as CSSProperties;
/** The two voice groups wear their boss's colour and initial: orange for Claude, blue for Gemini. */
const AGENT: Record<Boss, number> = { claude: 45, gemini: 260 };
const agentOf = (g: Group): Boss | undefined => (['claude', 'gemini'] as const).find((b) => g.name.trim().toLowerCase() === `chatting with ${nameOf(b)}`.toLowerCase());
/** Who runs a chat. A list row sets it as data-boss, so its badge, dot and highlight take that colour. */
export const bossOf = (s: Session) => (s.provider === 'gemini' ? 'gemini' : 'claude');
export function BossTag({ s }: { s: Session }) {
  const name = nameOf(bossOf(s));
  return (
    <span className="grid size-4 shrink-0 place-items-center rounded-full bg-accent text-[10px] leading-none font-bold text-[var(--on)]" title={`${name} runs this chat`}>
      <span aria-hidden="true">{name[0].toUpperCase()}</span><span className="sr-only">{name}: </span>
    </span>
  );
}
const CREW_TITLE: Record<CrewFlag, string> = {
  waiting: 'needs an answer',
  retrying: 'is retrying after a temporary error',
  busy: 'is working',
};
/** On a boss's chat: one of its workers needs an answer, is being tried again, or is working. */
export function CrewTag({ flag }: { flag: CrewFlag }) {
  return (
    <span className={`flex shrink-0 items-center gap-1 text-[11px] ${flag === 'busy' ? 'text-faint' : 'font-bold text-warn-ink'}`} title={`${nameOf('claude')}, a worker of this chat, ${CREW_TITLE[flag]}`}>
      <span aria-hidden="true" className={`size-1.5 rounded-full ${flag === 'busy' ? 'bg-accent pulse' : 'bg-warn'}`} />{nameOf('claude')}{flag === 'retrying' && ' retry'}
    </span>
  );
}
/** A voice group says no more than the badge does, so beside a chat's title only the badge shows. */
export const isVoiceGroup = (g: Group) => !!agentOf(g);
/** A group's letter in its colour. */
export function GroupTag({ g }: { g: Group }) {
  return <span className="gtag" style={hueOf(g)} title={g.name} aria-hidden="true">{[...(agentOf(g) ? nameOf(agentOf(g)!) : g.name.trim())][0]?.toUpperCase()}</span>;
}

const STATUS: Record<Session['status'], { cls: string; label: string }> = {
  busy: { cls: 'bg-accent pulse', label: 'working' },
  waiting: { cls: 'bg-warn', label: 'needs an answer' },
  idle: { cls: 'bg-faint', label: 'idle' },
  starting: { cls: 'bg-info pulse', label: 'starting' },
  stopping: { cls: 'bg-info pulse', label: 'stopping' },
  closed: { cls: 'border border-faint bg-transparent', label: 'closed' },
};
export const statusLabel = (s: Session) => (s.compacting ? 'compacting' : STATUS[s.status].label);
export function StatusDot({ s, className = '' }: { s: Session; className?: string }) {
  const cls = s.error ? 'bg-danger' : s.unread && s.status !== 'busy' && s.status !== 'waiting' ? 'bg-accent' : STATUS[s.status].cls;
  return <span className={`inline-block size-2 shrink-0 rounded-full ${cls} ${className}`} title={s.error ?? statusLabel(s)} />;
}

/** How a state word is coloured, wherever it shows (list rows, the empty screen). */
export const WORD_TONE: Record<Word['tone'], string> = {
  danger: 'font-bold text-danger-ink', warn: 'font-bold text-warn-ink', new: 'font-bold text-accent-ink', busy: 'text-accent-ink', info: 'text-info',
};

const FILL: Partial<Record<Word['tone'], string>> = { danger: 'bg-danger-soft', warn: 'bg-warn-soft', new: 'bg-accent-soft' };
/** A state word. The three that want the owner sit on a soft fill; the others stay plain words. */
export function StateWord({ w }: { w: Word }) {
  return <span className={`${WORD_TONE[w.tone]} ${FILL[w.tone] ? `rounded-full px-1.5 py-px ${FILL[w.tone]}` : ''}`}>{w.text}</span>;
}

export const WHERE: Record<Session['where'], string> = {
  here: 'here', terminal: 'terminal', background: 'background', headless: 'other app', closed: 'closed',
};

export function ago(ms: number) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 6 * 86400) return new Date(ms).toLocaleDateString(undefined, { weekday: 'short' });
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
export const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
/** "Thu 3:00 PM" for a moment within six days either way; further off the day name would mislead, so "Oct 24, 3:00 PM". */
export const dayTime = (ms: number) => new Date(ms).toLocaleString(undefined, {
  ...(Math.abs(ms - Date.now()) < 6 * 86400_000 ? { weekday: 'short' } : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit',
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
});
marked.setOptions({ gfm: true, breaks: false });
const mdCache = new Map<string, string>();
export function md(text: string): string {
  const hit = mdCache.get(text);
  if (hit !== undefined) return hit;
  const html = DOMPurify.sanitize(marked.parse(text, { async: false }) as string, { FORBID_TAGS: ['style', 'form', 'input', 'img'] });
  if (text.length < 200_000) {
    mdCache.set(text, html);
    if (mdCache.size > 600) mdCache.delete(mdCache.keys().next().value!);
  }
  return html;
}
export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  return <div className={`md ${className}`} dangerouslySetInnerHTML={{ __html: md(text) }} />;
}

export const isTouch = () => window.matchMedia('(pointer: coarse)').matches;

/** Focus-preserving execCommand fallback when navigator.clipboard is unavailable or rejected (for example non-HTTPS or WebView). */
function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const prior = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]');
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  host.appendChild(ta);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch { ok = false; } finally {
    ta.remove();
    prior?.focus({ preventScroll: true });
  }
  return ok;
}

/** Copy a text and say so; `done` is the message ("Copied reply"). Falls back cleanly when clipboard API is blocked. */
export function copyText(text: string, done: string) {
  const fail = () => {
    if (fallbackCopy(text)) toast(done);
    else toast('Could not copy. Select and copy the text instead.', { level: 'error' });
  };
  if (!navigator.clipboard?.writeText) { fail(); return; }
  try { navigator.clipboard.writeText(text).then(() => toast(done), fail); } catch { fail(); }
}

/** The time, kept current: every minute, and at once when the page is looked at again. */
export function useNow(everyMs = 60_000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [everyMs]);
  return now;
}

/** For a panel a locked phone may not show: closes it when the phone locks. True = draw nothing, from that very moment. */
export function useShutOnLock(onClose: () => void): boolean {
  const phoneLocked = useStore((s) => s.phoneLocked);
  const lockGen = useStore((s) => s.lockGen);
  const [opened] = useState(lockGen); // locked and unlocked again since: what it holds is from before
  const shut = shouldShutOnLock(phoneLocked, lockGen, opened);
  useEffect(() => { if (shut) onClose(); }, [shut]);
  return shut;
}

/** Short messages about what just happened, some with Undo. Announced to a screen reader. */
export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div role="status" className="toasts pointer-events-none fixed bottom-20 left-1/2 z-50 flex w-[min(92vw,28rem)] -translate-x-1/2 flex-col gap-2 md:bottom-4 md:left-4 md:translate-x-0">
      {toasts.map((t) => (
        <div key={t.id} className={`pointer-events-auto flex items-center gap-3 rounded-lg border px-3 py-2 text-xs shadow-lg ${t.level === 'error' ? 'border-danger/40 bg-danger-soft' : 'border-line bg-panel'}`}>
          <span className="min-w-0 flex-1">{t.text}</span>
          {t.undo && <button onClick={() => { dismiss(t.id); undo(t.undo!, !!t.redo); }} className="font-bold text-accent-ink">{t.redo ? 'Redo' : 'Undo'}</button>}
          <button onClick={() => dismiss(t.id)} className="text-faint hover:text-ink" aria-label="Dismiss">×</button>
        </div>
      ))}
    </div>
  );
}

/**
 * A panel over the page. The browser's own modal dialog: focus stays inside it, the page behind
 * cannot be reached, Escape closes it and focus returns to where it was. A click beside it closes it too.
 * `guardClose` is asked before any of these: false keeps it open (something in it is not saved yet).
 */
export function Modal({ title, onClose, guardClose, wide, children }: { title: string; onClose: () => void; guardClose?: () => boolean; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const mayClose = () => !guardClose || guardClose();
  const close = () => { if (mayClose()) ref.current?.close(); };
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => { if (e.target === ref.current && !mayClose()) e.preventDefault(); }}
      // A browser may close it on a second Escape or a phone's back without asking (no cancel to prevent): then it opens again.
      onClose={() => { if (mayClose()) onClose(); else ref.current?.showModal(); }}
      // The dialog has no padding of its own, so a click that lands on it landed on the backdrop.
      onClick={(e) => { if (e.target === ref.current) close(); }}
      className={`m-auto max-h-[90vh] w-[calc(100%-2rem)] ${wide ? 'max-w-3xl' : 'max-w-md'} overflow-y-auto rounded-xl border border-line bg-panel text-ink shadow-xl backdrop:bg-black/40`}
    >
      <div className="p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-bold">{title}</h2>
          <button onClick={close} className="text-faint hover:text-ink" aria-label="Close"><Icon name="x" size={16} /></button>
        </div>
        {children}
      </div>
      {/* The page behind is out of reach while this is open, its messages included: they show here (styles.css hides the page's own). */}
      <Toasts />
    </dialog>
  );
}

const ASK_BTN = 'rounded-md border border-line px-3 py-1 text-xs hover:bg-sunk disabled:opacity-40';
const ASK_GO = 'rounded-md px-3 py-1 text-xs font-bold text-white disabled:opacity-40 dark:text-black';
/**
 * What the two questions below share: the action runs once, and the dialog closes itself after it, so its one close
 * event reports it and focus goes back. An action that throws leaves it open.
 */
function useAsk() {
  const form = useRef<HTMLFormElement>(null); // gone (null) once closed by hand while the action was still running
  const [busy, setBusy] = useState(false);
  const close = () => form.current?.closest('dialog')?.close();
  const run = async (act: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await act(); close(); } finally { setBusy(false); }
  };
  return { form, busy, close, run };
}

/** A yes or no question over the page. Never inside another Modal: React passes its close event on to the dialogs around it. */
export function ConfirmModal({ title, message, confirmLabel = 'Confirm', danger, onConfirm, onClose }: { title: string; message: string; confirmLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const { form, busy, close, run } = useAsk();
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => { first.current?.focus(); }, []); // after showModal, which would pick the close button
  return (
    <Modal title={title} onClose={onClose}>
      <form ref={form} onSubmit={(e) => { e.preventDefault(); void run(onConfirm); }}>
        <p className="mb-4 text-xs leading-relaxed text-mute">{message}</p>
        <div className="flex justify-end gap-2">
          <button ref={danger ? first : undefined} type="button" onClick={close} disabled={busy} className={ASK_BTN}>Cancel</button>
          <button ref={danger ? undefined : first} type="submit" disabled={busy} className={`${ASK_GO} ${danger ? 'bg-danger' : 'bg-accent'}`}>{confirmLabel}</button>
        </div>
      </form>
    </Modal>
  );
}

/** A question answered with one line of text. Never inside another Modal, like ConfirmModal. */
export function PromptModal({ title, label, initialValue = '', placeholder, submitLabel = 'Save', maxLength = 80, onSubmit, onClose }: { title: string; label?: string; initialValue?: string; placeholder?: string; submitLabel?: string; maxLength?: number; onSubmit: (value: string) => void | Promise<void>; onClose: () => void }) {
  const { form, busy, close, run } = useAsk();
  const [value, setValue] = useState(initialValue);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []); // after showModal, which would pick the close button
  const text = value.trim();
  return (
    <Modal title={title} onClose={onClose}>
      <form ref={form} onSubmit={(e) => { e.preventDefault(); if (text) void run(() => onSubmit(text)); }}>
        <label className="mb-4 flex flex-col gap-1 text-xs text-mute">{label}
          <input ref={input} value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} maxLength={maxLength} placeholder={placeholder} aria-label={label ? undefined : title}
            className="w-full rounded-md border border-line bg-bg px-2 py-1.5 text-sm text-ink outline-none placeholder:text-faint focus:border-accent" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={busy} className={ASK_BTN}>Cancel</button>
          <button type="submit" disabled={busy || !text} className={`${ASK_GO} bg-accent`}>{submitLabel}</button>
        </div>
      </form>
    </Modal>
  );
}
