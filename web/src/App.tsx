import { useEffect, useRef, useState } from 'react';
import { useStore, connect, routeFromHash, openSession, get, undoLast, isSession, inPhoneApp, requestDeviceUnlock, voiceLock, cancelPasscodePrompt } from './store';
import { Sidebar } from './Sidebar';
import { SessionView } from './SessionView';
import { Toasts, bossOf, useNow } from './ui';
import { talk, isVoiceActive, onVoiceChange } from './voice';
import { nameOf } from './called';
import { shouldAutoReload, manualReloadBlockReason, hasPendingUpdate, type ReloadSnap } from './reload';

export function App() {
  const current = useStore((s) => s.current);
  useStore((s) => s.names); // a name changed on the server: the whole page is drawn again with it
  const everConnected = useStore((s) => s.everConnected);
  // The look follows who runs the open chat; with none open (New, the Fleet, the list) it is nobody's (styles.css, [data-boss]).
  const boss = useStore((s) => { const c = s.current ? s.sessions[s.current] : null; return c ? bossOf(c) : 'neutral'; });
  useEffect(() => { document.documentElement.dataset.boss = boss; }, [boss]);
  const searchRef = useRef<HTMLInputElement>(null);
  const [renameSignal, setRenameSignal] = useState(0);

  useEffect(() => {
    connect();
    // The home-screen Talk button opens /talk: straight into a voice chat. /talk?ptt=1 (the phone app): a new
    // chat with the mic off, talked to by holding the power button.
    if (location.pathname === '/talk') { const ptt = new URLSearchParams(location.search).get('ptt') === '1'; history.replaceState(null, '', '/#/'); void talk(ptt); }
    routeFromHash();
    window.addEventListener('popstate', routeFromHash);
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return; // a panel is open over the page: its keys are its own
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); searchRef.current?.focus(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); undoLast(); }
      else if (e.key === 'F2' && isSession(get().current)) { e.preventDefault(); setRenameSignal((n) => n + 1); }
      else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const rows = [...new Set([...document.querySelectorAll<HTMLElement>('nav [data-sid]')].map((el) => el.dataset.sid!))];
        const i = rows.indexOf(get().current ?? '');
        const next = rows[i + (e.key === 'ArrowUp' ? -1 : 1)];
        if (next) { e.preventDefault(); openSession(next); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('popstate', routeFromHash); window.removeEventListener('keydown', onKey); };
  }, []);

  if (!everConnected) return <div className="flex h-full items-center justify-center text-mute">Connecting…</div>;
  return (
    <div className="flex h-full flex-col">
    <div className="ambient" aria-hidden="true"><i className="m-neutral" /><i className="m-gemini" /><i className="m-claude" /><i className="m-codex" /></div>
    <UpdateBar />
    <LockBar />
    <div className="flex min-h-0 flex-1 md:gap-3 md:p-3">
      <div className={`${current ? 'hidden md:block' : 'block'} h-full w-full md:w-80 md:shrink-0 lg:w-[22rem]`}>
        <Sidebar searchRef={searchRef} />
      </div>
      <main className={`${current ? 'flex' : 'hidden md:flex'} h-full min-w-0 flex-1 flex-col`}>
        <div className="min-h-0 flex-1"><SessionView renameSignal={renameSignal} /></div>
      </main>
    </div>
      <Toasts />
    </div>
  );
}

const LOCK_BUTTON = 'shrink-0 rounded-md border border-line px-3 py-1 text-xs font-bold text-ink hover:bg-sunk max-md:py-2';
/** Locked: what still works, and the ways out; asked for the passcode, just that. Open by the spoken passcode: for how long, and the way back. */
function LockBar() {
  const locked = useStore((s) => s.phoneLocked);
  const until = useStore((s) => s.voiceUntil);
  const passcode = useStore((s) => s.voicePasscodeConfigured);
  const prompt = useStore((s) => s.passcodePrompt);
  if (!locked && until === null) return null;
  if (locked && prompt) return (
    <div className="safe-t border-b border-line bg-panel">
      <div role="status" className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
        <strong className="min-w-0">Say your passcode to continue</strong>
        <button onClick={() => void cancelPasscodePrompt(prompt.id)} className={LOCK_BUTTON}>Cancel</button>
      </div>
    </div>
  );
  return (
    <div className="safe-t border-b border-line bg-panel">
      <div className="flex items-center justify-between gap-3 px-4 py-2 text-sm text-mute">
        {locked ? <span className="min-w-0">Phone locked: talking, and only the tools set up for a locked phone. Say {nameOf('claude')} or {nameOf('gemini')}, or hold the power button to talk. {nameOf('codex')} cannot answer a locked phone. Unlock for everything else{passcode ? ', or say “unlock” and your passcode' : ''}.</span> : <VoiceLeft until={until!} />}
        {locked ? inPhoneApp && <button onClick={() => requestDeviceUnlock()} className={LOCK_BUTTON}>Unlock phone</button>
          : <button onClick={() => void voiceLock()} className={LOCK_BUTTON}>Lock now</button>}
      </div>
    </div>
  );
}
function VoiceLeft({ until }: { until: number }) {
  const left = Math.max(1, Math.ceil((until - useNow(30_000)) / 60_000));
  return <span className="min-w-0">Voice unlocked (expires in {left}m)</span>;
}

// ---------- a new web build ----------
// The build this tab last reloaded for: if the page is still behind after that, it waits for a tap instead of looping.
const RELOADED = 'sb.reloadedBuild';
// Set once sessionStorage refuses that note: with no note nothing stops a loop, so from then on only a tap reloads.
let guardDenied = false;

// Each takes the store's state, so the snapshot and the bar's selectors can never disagree.
const draftText = (s: ReturnType<typeof get>) => Object.values(s.drafts).some((d) => !!d.text.trim());
const draftAttachments = (s: ReturnType<typeof get>) => Object.values(s.drafts).some((d) => d.images.length > 0 || d.files.length > 0);
const inFlight = (s: ReturnType<typeof get>) => Object.values(s.outbox).some((xs) => xs.some((p) => p.state === 'sending' || p.state === 'sent'));
// Not yet accepted (sending, sent, unknown or failed) and still holding picture bytes for a retry.
const outboxImages = (s: ReturnType<typeof get>) => Object.values(s.outbox).some((xs) => xs.some((p) => p.state !== 'accepted' && p.payload.length > 0));

function snapshot(): ReloadSnap {
  const s = get(), el = document.activeElement as HTMLElement | null;
  let reloaded: string | null = null;
  try { reloaded = sessionStorage.getItem(RELOADED); } catch { /* storage unavailable */ }
  return {
    pageBuild: __SB_BUILD__,
    targetBuild: s.updateBuild,
    hasDraftText: draftText(s),
    hasDraftAttachments: draftAttachments(s),
    hasInFlightOutbox: inFlight(s),
    hasOutboxImages: outboxImages(s),
    voiceActive: isVoiceActive(),
    inputFocused: !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable),
    dialogOpen: !!document.querySelector('dialog[open]'),
    alreadyReloadedBuild: reloaded,
    canPersistGuard: !guardDenied,
  };
}

/** A reload by itself, only once the note that stops a loop is written; false (and no reload) when storage refuses it. */
function autoReloadFor(build: string): boolean {
  try { sessionStorage.setItem(RELOADED, build); } catch { guardDenied = true; return false; }
  location.reload();
  return true;
}

/** A reload they asked for: the note is best effort, the reload happens either way. */
function reloadFor(build: string) {
  try { sessionStorage.setItem(RELOADED, build); } catch { /* storage unavailable: they chose this reload */ }
  location.reload();
}

/** Reloads into a new build by itself once nothing would be lost; until then a slim bar offers it, with what holds it back. */
function UpdateBar() {
  const build = useStore((s) => s.updateBuild);
  // Each a plain value, so typing in a draft re-runs the check only when one of them flips.
  const text = useStore(draftText);
  const attached = useStore(draftAttachments);
  const sending = useStore(inFlight);
  const unsentImages = useStore(outboxImages);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [tapOnly, setTapOnly] = useState(false);
  useEffect(() => {
    if (!build) return;
    const check = () => {
      const snap = snapshot();
      if (shouldAutoReload(snap) && autoReloadFor(build)) return;
      setBlocked(manualReloadBlockReason(snap));
      setTapOnly(snap.alreadyReloadedBuild === build || guardDenied);
    };
    // Checked once the event is over: moving from one field to the next blurs one before it focuses the other.
    let timer = 0;
    const soon = () => { clearTimeout(timer); timer = window.setTimeout(check, 0); };
    const offVoice = onVoiceChange(soon);
    window.addEventListener('focusin', soon);
    window.addEventListener('focusout', soon);
    document.addEventListener('close', soon, true); // a <dialog> closing
    document.addEventListener('visibilitychange', soon);
    const dialogs = new MutationObserver(soon); // a <dialog> opening or closing, however it happens
    dialogs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    // A spoken message's wait expires without a word: look again now and then.
    const slow = window.setInterval(check, 30_000);
    check();
    return () => {
      clearTimeout(timer);
      clearInterval(slow);
      offVoice();
      window.removeEventListener('focusin', soon);
      window.removeEventListener('focusout', soon);
      document.removeEventListener('close', soon, true);
      document.removeEventListener('visibilitychange', soon);
      dialogs.disconnect();
    };
  }, [build, text, attached, sending, unsentImages]);
  if (!build || !hasPendingUpdate({ pageBuild: __SB_BUILD__, targetBuild: build })) return null;
  const note = blocked ? ` ${blocked}.` : tapOnly ? ' Reload to load the latest version.' : '';
  // Looked at again on the tap itself: something may have started since the bar last checked.
  const onReload = () => {
    const why = manualReloadBlockReason(snapshot());
    if (why) { setBlocked(why); return; }
    reloadFor(build);
  };
  // .safe-t sets padding-top unlayered, which would override py-1.5 on the same element: the two sit on separate boxes.
  return (
    <div className="safe-t border-b border-line bg-panel">
      <div role="status" className="flex items-center justify-between gap-3 px-4 py-1.5 text-xs">
        <span className="min-w-0"><strong>New version ready.</strong><span className="text-mute">{note}</span></span>
        <button disabled={!!blocked} title={blocked ?? undefined} onClick={onReload}
          className="shrink-0 rounded border border-line px-2 py-0.5 font-bold hover:bg-sunk disabled:opacity-40">Reload</button>
      </div>
    </div>
  );
}
