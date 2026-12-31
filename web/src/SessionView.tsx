// One session: header (name, group, where it runs, actions), conversation, composer.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  useStore, get, select, isSession, setQuery, setSidebarTab, setBossFilter, rename, moveToGroup, setPinned, setArchived, createGroup, takeOver, openInTerminal,
  stopProcess, interrupt, sendMessage, sendMessageTo, openSession, openDrawer, closeDrawer, setDraft, attachFile, setNewDraft, loadContexts, unlink, toast, setModel, setMode, setEffort, setAutoRoute, stopTask, openWindow, setAutoCompact, branch, retryClaude, setDone, post,
  MODELS, EFFORTS, geminiOf, codexEfforts, applySetup, clearHeartbeat, retryHealthEffect, cancelWorkerRetry, MODES, modeLabel, type Session, type Draft, type BgTask, type CompactRule, type WorkerPolicyInfo,
} from './store';
import { Conversation } from './Conversation';
import { drawerSend, tucked, crewActive, crewFlags, olderPolicy, type CrewFlag } from './drawer';
import { ProblemCard } from './Health';
import { GuideCard } from './Guide';
import { Icon, Emblem, GroupTag, BossTag, CrewTag, bossOf, isVoiceGroup, StateWord, StatusDot, statusLabel, isTouch, fileSize, useNow, Modal, PromptModal, useShutOnLock } from './ui';
import { shouldShutOnLock } from './lock-guard';
import { called, chatBoss, fullNameOf, nameOf, type Boss } from './called';
import { dueIn } from './health-view';
import { rowWord, needsYouSummary, overviewInPlay, leftOf, leftWord } from './status';
import { Menu } from './Menu';
import { FleetView } from './Fleet';
import { SetupsPanel } from './Setups';
import { useVoice, startRecording, stopRecording, cancelRecording, stopSpeaking, playBlocked, setKeep, mute, unmute } from './voice';

/** What a locked phone may stop: only what runs with its own limits (http.ts holds this too). */
const mayStop = (s: Session | null, locked: boolean) => !locked || s?.mode === 'locked';

export function SessionView({ renameSignal }: { renameSignal: number }) {
  const locked = useStore((st) => st.phoneLocked);
  const current = useStore((s) => s.current);
  const s = useStore((st) => (isSession(st.current) ? st.sessions[st.current] ?? null : null));
  const boss = useStore((st) => st.boss);
  const conv = useStore((st) => st.conv);
  if (current === 'new') return <NewSession />;
  if (current === 'fleet') return <FleetView />;
  if (!current) return <Empty />;
  // The chat on the left stays live and usable while a worker of it is open in the drawer on the right.
  return (
    <div className="flex h-full min-h-0">
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <Header s={s} id={current} renameSignal={renameSignal} />
      {s && <WorkerStateBanner s={s} id={current} />}
      {s?.error && <div className="strip border-danger/30 bg-danger-soft px-4 py-1.5 text-xs">{s.error}</div>}
      {s?.provider === 'codex' && bossOf(s) === 'claude' && <div className="strip flex flex-wrap items-center justify-between gap-2 bg-panel px-4 py-2 text-xs">
        <span><strong>Continuing with Codex.</strong> {s.retryAt && s.retryAt > Date.now()
          ? `Claude will be tried again after ${new Date(s.retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
          : 'Your next message will try Claude again.'}</span>
        {!locked && <button disabled={s.status === 'busy' || s.status === 'waiting' || s.status === 'starting'} onClick={() => retryClaude(s.id)}
          className="rounded border border-line px-2 py-1 hover:bg-sunk disabled:opacity-40">Try Claude next message</button>}
      </div>}
      {s && !s.workerOf && bossOf(s) !== boss && <div className="strip bg-panel px-4 py-1.5 text-xs text-mute">
        {`This chat started with ${fullNameOf(bossOf(s))} and stays with ${nameOf(bossOf(s))}.`}
      </div>}
      <Conversation id={current} conv={conv} />
      <VoiceLine id={current} />
      <Composer s={s} id={current} />
    </section>
    <WorkerDrawer />
    </div>
  );
}

/** "in 12s", counting down. The clock lives in here, so only these words are drawn again each second. */
function RetryCountdown({ at }: { at: number }) {
  return <>{dueIn(at, useNow(1000))}</>;
}

/** What a worker waits for once its turn has ended: the next try after a temporary error, or its background tasks. Nothing for any other chat. */
function WorkerStateBanner({ s, id }: { s: Session; id: string }) {
  const locked = useStore((st) => st.phoneLocked);
  const r = s.retrying;
  if (!r && !s.settling) return null;
  const button = 'shrink-0 rounded border border-line px-2 py-1 text-ink hover:bg-sunk';
  if (!r) {
    return (
      <div className="strip bg-panel px-4 py-1.5 text-xs text-info">
        Waiting for {s.bgTasks > 0 ? `${s.bgTasks} background task${s.bgTasks > 1 ? 's' : ''}` : 'background work'} to finish before reporting to boss.
      </div>
    );
  }
  return (
    <div className="strip flex flex-wrap items-center gap-2 border-warn/40 bg-warn-soft px-4 py-1.5 text-xs text-warn-ink">
      <span className="min-w-0 flex-1 basis-48 break-words">
        {r.state === 'waiting'
          ? <>Temporary error ({r.reason}). Automatic retry {r.attempt} of {r.max} <RetryCountdown at={r.nextAt} /></>
          : <>Automatic retry {r.attempt} of {r.max} running ({r.reason}).</>}
      </span>
      {r.state === 'waiting' ? !locked && <>
        <button onClick={() => void retryHealthEffect('worker_retry', id)} className={button}>Retry now</button>
        <button onClick={() => void cancelWorkerRetry(id)} className={button}>Cancel retry</button>
      </> : mayStop(s, locked) && <button onClick={() => interrupt(id)} className={button}>Stop</button>}
    </div>
  );
}

/** The open sandbox sheet: shuts through useShutOnLock so even a batched lock/unlock never leaves an earlier sheet open. */
function SandboxModal({ policy, older, onClose }: { policy: WorkerPolicyInfo; older: number | null; onClose: () => void }) {
  if (useShutOnLock(onClose)) return null;
  return (
    <Modal title="Worker sandbox" onClose={onClose}>
      {older !== null && (
        <p className="mb-3 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-ink">
          This worker's process started under {older ? `policy version ${older}` : 'no worker limits at all'}, so it may have tool servers and tools not listed here. It takes no new work, and restarts under the limits below once it is quiet.
        </p>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        <dt className="text-mute">{older === null ? 'Policy' : 'After its restart'}</dt><dd>Version {policy.version}</dd>
        <dt className="text-mute">Tool servers</dt><dd>{policy.mcpServers} MCP servers <code className="font-mono text-faint">(--strict-mcp-config)</code></dd>
      </dl>
      <h3 className="mt-4 mb-1.5 text-xs font-bold">Built-in tools it may use ({policy.tools.length})</h3>
      <ul className="flex flex-wrap gap-1.5">
        {policy.tools.toSorted().map((t) => <li key={t} className="rounded border border-line bg-bg px-1.5 py-0.5 font-mono text-[11px]">{t}</li>)}
      </ul>
    </Modal>
  );
}

/** What a worker can reach, on its header: opens the full list. Nothing for another chat, or on a locked phone. */
function SandboxChip({ s }: { s: Session | null }) {
  const phoneLocked = useStore((st) => st.phoneLocked);
  const lockGen = useStore((st) => st.lockGen);
  const policy = useStore((st) => st.workerPolicy);
  // Keep the generation at which the sheet was opened so a batched lock/unlock while policy is null never remounts it.
  const [openedGen, setOpenedGen] = useState<number | null>(null);
  const open = openedGen !== null && !shouldShutOnLock(phoneLocked, lockGen, openedGen);
  useEffect(() => {
    if (openedGen !== null && shouldShutOnLock(phoneLocked, lockGen, openedGen)) setOpenedGen(null);
  }, [openedGen, phoneLocked, lockGen]);
  if (!s?.workerOf || phoneLocked || !policy) return null;
  const older = olderPolicy(s, policy.version);
  return (
    <>
      <button onClick={() => setOpenedGen(lockGen)} className={`flex shrink-0 ${CHIP} ${older === null ? '' : 'font-bold text-warn-ink'} hover:bg-sunk hover:text-ink`} title={older === null ? 'What this worker can use' : 'Started under older limits: restarts once it is quiet'}>
        <span className="text-faint">sandbox</span>{older === null ? <>v{policy.version} · {policy.mcpServers} MCP · {policy.tools.length} tools</> : <>v{older}, restart needed</>}
      </button>
      {open && <SandboxModal policy={policy} older={older} onClose={() => setOpenedGen(null)} />}
    </>
  );
}

/**
 * A worker of the open chat, beside it: watch it, answer what it asks, tell it more or stop it, without
 * leaving the chat. A panel on the right on a wide screen, the whole screen on a phone.
 */
function WorkerDrawer() {
  const id = useStore((st) => st.drawerId);
  const conv = useStore((st) => st.drawerConv);
  const w = useStore((st) => (st.drawerId ? st.sessions[st.drawerId] ?? null : null));
  const fams = useStore((st) => st.gemini);
  useEffect(() => {
    if (!id) return;
    // Esc closes it, unless something nearer took the key first (a reply being stopped, a menu, a picture).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      closeDrawer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id]);
  if (!id) return null;
  const retryWaits = w?.retrying?.state === 'waiting';
  const gem = w?.provider === 'gemini' ? geminiOf(w, fams) : null;
  const tag = w ? [gem ? gem.fam.name : w.model.replace(/^claude-/, ''), gem ? gem.effort : w.effort].filter(Boolean).join(' · ') : '';
  return (
    // Over the chat until the screen has room for both: the whole screen on a phone, a sheet on the right on a
    // tablet or small laptop, and a pane beside the chat from xl up (the chat keeps 488 px at 1280 wide).
    <aside aria-label="Worker" className="pop fixed inset-0 z-30 flex min-h-0 flex-col overflow-hidden max-md:border-0 md:left-auto md:w-[460px] md:max-w-[calc(100vw-3rem)] md:rounded-l-2xl xl:static xl:z-auto xl:ml-3 xl:w-[440px] xl:max-w-none xl:shrink-0 xl:rounded-2xl xl:bg-panel 2xl:w-[520px]">
      <header className="safe-t border-b border-line">
        <div className="flex items-center gap-2 px-2 py-2 md:px-3">
          <button onClick={closeDrawer} className="rounded p-1 text-mute hover:text-ink md:hidden" aria-label="Back to the chat">
            <Icon name="back" size={20} />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5 font-bold">
              {w && <StatusDot s={w} />}
              <span className="shrink-0">{nameOf('claude')}</span>
              <span className="text-faint">·</span>
              <span className="truncate">{w?.title ?? 'Worker'}</span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-mute">
              {w && <span className={`shrink-0 ${STATUS_TONE[w.status] ?? ''}`}>{statusLabel(w)}</span>}
              {tag && <><span className="text-faint">·</span><span className="truncate">{tag}</span></>}
              <SandboxChip s={w} />
            </div>
          </div>
          {(w?.status === 'busy' || !!w?.retrying) && (
            <button onClick={() => (retryWaits ? cancelWorkerRetry(id) : interrupt(id))} className="flex shrink-0 items-center gap-1 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk" title={retryWaits ? 'Cancel the automatic retry' : `Stop ${nameOf('claude')}'s reply`}>
              <Icon name="stop" size={12} /> {retryWaits ? 'Cancel' : 'Stop'}
            </button>
          )}
          <button onClick={() => select(id)} className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk" title="Open this worker as its own chat">Open full</button>
          <button onClick={closeDrawer} className="hidden rounded-md p-1.5 text-mute hover:bg-sunk hover:text-ink md:block" aria-label="Close the worker (Esc)" title="Close (Esc)">
            <Icon name="x" size={16} />
          </button>
        </div>
      </header>
      {w && <WorkerStateBanner s={w} id={id} />}
      <Conversation id={id} conv={conv} />
      <DrawerInput id={id} busy={w?.status === 'busy'} />
    </aside>
  );
}

/** One line that grows as it is typed into: a follow-up for the drawer's worker, never for the chat beside it. */
function DrawerInput({ id, busy }: { id: string; busy: boolean }) {
  const draft = useStore((st) => st.drafts[id]) ?? EMPTY;
  const ta = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.3)}px`;
  }, [draft.text]);
  // Pictures or files staged in the full chat are never dropped from here: the box says so and sends nothing.
  const plan = drawerSend(draft);
  const blocked = plan && 'blocked' in plan ? plan.blocked : null;
  const submit = async () => {
    if (!plan || 'blocked' in plan || sending) return;
    const { text } = plan;
    setSending(true);
    setDraft(id, null);
    // Only a definite failure gives the text back, as in the main box.
    if ((await sendMessageTo(id, text)) === 'failed' && !get().drafts[id]) setDraft(id, draft);
    setSending(false);
  };
  return (
    <div className="safe-b border-t border-line px-3 py-2">
      {blocked && <div className="mb-1 truncate text-[11px] text-warn-ink" role="status" title={blocked}>{blocked}</div>}
      <div className="mb-2 flex items-end gap-2 rounded-xl border border-line bg-bg px-2 py-1.5 focus-within:border-accent">
        <textarea
          ref={ta}
          rows={1}
          value={draft.text}
          placeholder={`Tell ${nameOf('claude')} more${busy ? ' (runs after this reply)' : ''}`}
          aria-label="Message to the worker"
          onChange={(e) => setDraft(id, { ...draft, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch()) { e.preventDefault(); submit(); }
          }}
          className="max-h-[30vh] min-h-[1.6em] flex-1 resize-none bg-transparent py-1 outline-none placeholder:text-faint"
        />
        <button onClick={submit} disabled={sending || !plan || !!blocked} className="send mb-0.5 rounded-lg p-1.5" aria-label="Send to the worker">
          <Icon name="send" size={16} />
        </button>
      </div>
    </div>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Ctrl K', 'Search sessions'],
  ['Alt ↑ ↓', 'Previous or next session'],
  ['F2', 'Rename the open session'],
  ['Esc', 'Stop a reply'],
  ['Ctrl Z', 'Undo the last change'],
];
const SHOWN = 8; // rows of each list on the home screen
const PROBLEMS_SHOWN = 5;
const HOME_HEAD = 'text-xs font-bold tracking-wide text-mute uppercase';

/** One session on the home screen. `summary`: what it needs, on a line of its own. */
function HomeRow({ s, summary, crew }: { s: Session; summary?: string | null; crew?: CrewFlag }) {
  const word = rowWord(s);
  return (
    <li>
      <button data-boss={bossOf(s)} onClick={() => openSession(s.id)} className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sunk">
        <StatusDot s={s} />
        <BossTag s={s} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{s.title}</span>
          {summary && <span className="block truncate text-[11px] text-mute" title={summary}>{summary}</span>}
        </span>
        {crew && <CrewTag flag={crew} />}
        {word && <span className="shrink-0 text-[11px]"><StateWord w={word} /></span>}
      </button>
    </li>
  );
}

/** Nothing open (wide screens only): what needs the owner, what is wrong and what is running (each only when there is any), a way to start, where the files live, the shortcuts. */
function Empty() {
  const phoneLocked = useStore((s) => s.phoneLocked);
  const health = useStore((s) => s.health);
  const sessions = useStore((s) => s.sessions);
  const { queue, working, flags, busy } = useMemo(() => {
    const all = Object.values(sessions);
    const listed = all.filter((s) => !tucked(s, sessions));
    return { ...overviewInPlay(all, listed, { crewActive: crewActive(sessions) }), flags: crewFlags(sessions), busy: all.some((s) => s.status === 'busy' && !s.archived) };
  }, [sessions]);
  const problems = phoneLocked ? [] : health?.problems ?? [];
  return (
    // Centred by the margin, not by the flex box: that would cut off the top of a list taller than the window.
    <div className="flex h-full overflow-y-auto p-8">
      <div className="m-auto w-full max-w-xl space-y-6">
        <Emblem size={64} live={busy} />
        <section>
          <h1 className="text-lg font-bold tracking-tight">{queue.length ? `${queue.length} session${queue.length > 1 ? 's need' : ' needs'} you` : 'Nothing needs you'}</h1>
          {!queue.length && <p className="text-xs text-mute">Pick a session on the left, or start a new one.</p>}
          <ul className="mt-1">{queue.slice(0, SHOWN).map((s) => <HomeRow key={s.id} s={s} summary={needsYouSummary(s)} />)}</ul>
          {queue.length > SHOWN && <p className="text-xs text-faint">and {queue.length - SHOWN} more under Needs you in the list</p>}
        </section>
        {problems.length > 0 && (
          <section>
            <h2 className={HOME_HEAD}>System health</h2>
            {problems.slice(0, PROBLEMS_SHOWN).map((p) => <ProblemCard key={p.id} p={p} />)}
            {problems.length > PROBLEMS_SHOWN && <p className="mt-1 text-xs text-faint">+{problems.length - PROBLEMS_SHOWN} more in System health</p>}
          </section>
        )}
        {working.length > 0 && (
          <section>
            <h2 className={`flex items-center gap-1.5 ${HOME_HEAD}`}>In play right now <span className="rounded-full bg-accent-soft px-1.5 text-[11px] text-accent-ink">{working.length}</span></h2>
            <ul className="mt-1">{working.slice(0, SHOWN).map((s) => <HomeRow key={s.id} s={s} crew={flags.get(s.id)} />)}</ul>
            {/* A search covers the tabs, so it is cleared for the Active list to show; one boss's filter would hide some of these. */}
            {working.length > SHOWN && <button onClick={() => { setQuery(''); setBossFilter('all'); setSidebarTab('active'); }} className="text-xs text-faint hover:text-ink">Show all {working.length} in Active</button>}
          </section>
        )}
        <button onClick={() => { setNewDraft({ name: '', groupId: null }); select('new'); }} className="bright flex items-center gap-1 rounded-xl px-3.5 py-2 text-xs font-bold">
          <Icon name="plus" size={13} /> New session
        </button>
        <GuideCard />
        <div>
          <h2 className="mb-1.5 text-xs font-bold tracking-wide text-mute uppercase">Shortcuts</h2>
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1.5 text-xs">
            {SHORTCUTS.map(([keys, what]) => (
              <Fragment key={keys}>
                <dt><kbd className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11px]">{keys}</kbd></dt>
                <dd className="text-mute">{what}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
        <p className="text-xs text-faint">Sessions open in a terminal show in the list live. Take one over to type to it from here.</p>
      </div>
    </div>
  );
}

const NO_TASKS: BgTask[] = [];
const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** How full the session's context is, with the rule that will compact it. */
const limits = (r: CompactRule) => [r.pct > 0 ? `${r.pct}%` : '', r.tokens > 0 ? `${kTokens(r.tokens)} tokens` : ''].filter(Boolean).join(' or ');

// A fixed place of its own beside the title, so it is whole on every width, phones included.
function ContextMeter({ s, rule }: { s: Session; rule: CompactRule }) {
  const pct = s.ctx ?? 0;
  const over = (rule.pct > 0 && pct >= rule.pct) || (rule.tokens > 0 && s.ctxUsed >= rule.tokens);
  const tone = pct >= 85 ? 'bg-danger' : over ? 'bg-warn' : 'bg-faint';
  const auto = !limits(rule) ? '' : s.autoCompact
    ? ` Compacts by itself once it is over ${limits(rule)} and has been quiet for ${rule.quietMin} minutes.`
    : ' Auto-compact is off for this session.';
  return (
    <div className="w-20 shrink-0 text-[11px] leading-tight text-mute" title={`Context ${pct}% full${s.ctxMax ? ` (${kTokens(s.ctxUsed)} of ${kTokens(s.ctxMax)} tokens)` : ''}.${auto}`}>
      <div className={`flex justify-between ${over ? 'font-bold text-warn-ink' : ''}`}><span>context</span><span>{pct}%</span></div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-sunk"><div className={`h-full ${tone}`} style={{ width: `${Math.min(100, Math.max(4, pct))}%` }} /></div>
    </div>
  );
}
const SHORT_MODE: Record<string, string> = { plan: 'plan mode', manual: 'manual approvals', auto: 'auto permissions', acceptEdits: 'accepts edits, asks for the rest', locked: 'locked phone limits' }; // locked: while the process that answered the locked phone still runs
const STATUS_TONE: Partial<Record<Session['status'], string>> = { busy: 'text-accent-ink', waiting: 'font-bold text-warn-ink', starting: 'text-info', stopping: 'text-info' };
const CHIP = 'min-w-0 items-center gap-1 rounded border border-line px-1';
const tick = (on: boolean, label: string) => `${on ? '✓ ' : '   '}${label}`;

function Header({ s, id, renameSignal }: { s: Session | null; id: string; renameSignal: number }) {
  const groups = useStore((st) => st.groups);
  const bg = useStore((st) => (st.conv?.id === id ? st.conv.bg : NO_TASKS));
  const compact = useStore((st) => st.compact);
  const parent = useStore((st) => (s?.branchOf && st.sessions[s.branchOf]) || null); // what a branch was cut from
  const boss = useStore((st) => (s?.workerOf && st.sessions[s.workerOf]) || null); // the chat this worker was started from
  const fams = useStore((st) => st.gemini);
  const codexModels = useStore((st) => st.codexModels);
  const [editing, setEditing] = useState(false);
  const [groupFor, setGroupFor] = useState<string | null>(null); // the session a new group is being named for
  const locked = useStore((st) => st.phoneLocked); // then nothing here changes the chat: it is there to be read and talked to
  const first = useRef(renameSignal);
  useEffect(() => { if (renameSignal !== first.current) setEditing(true); }, [renameSignal]);
  useEffect(() => { setEditing(false); setGroupFor(null); }, [id, locked]);
  if (!s) return <div className="bar glass safe-t"><div className="h-14" /></div>;
  const group = groups.find((g) => g.id === s.groupId);
  const gem = s.provider === 'gemini' ? geminiOf(s, fams) : null; // a Gemini chat: its own model families and levels
  const codex = bossOf(s) === 'codex'; // one Codex runs, not one it stands in on: its own models and efforts

  // "running" is left out where the header is phone-narrow, so a mode chip still fits beside it.
  const where = s.where === 'here' ? <><span className="hidden @md:inline">running </span>here</>
    : s.where === 'terminal' ? `open in a terminal${s.liveName ? ` (${s.liveName})` : ''}`
    : s.where === 'background' ? 'running in the background'
    : s.where === 'headless' ? 'run by another program'
    : 'a message resumes it here';
  const copy = (text: string, what: string) => navigator.clipboard?.writeText(text).then(() => toast(`Copied ${what}`), () => toast(text));
  /** The part of the menu that changes nothing, so a locked phone has it too. */
  const look = [
    { label: 'Open in new window', onClick: () => openWindow(s.id) },
    { label: 'Copy resume command', disabled: codex && !s.codexThreadId, onClick: () => copy(s.provider === 'codex' && s.codexThreadId ? `codex resume ${s.codexThreadId}` : `claude --resume ${s.id}`, 'resume command') },
    { label: 'Copy session id', onClick: () => copy(s.id, 'session id') },
  ];

  // What shows depends on the room this header has (@container), not on the window: beside the
  // sidebar it can be as narrow as a phone.
  return (
    <header className="bar glass safe-t">
      <div className="@container flex items-center gap-2 px-2 py-2 md:px-4">
        <button onClick={() => select(null)} className="rounded p-1 text-mute hover:text-ink md:hidden" aria-label="Back to sessions">
          <Icon name="back" size={20} />
        </button>
        <div className="min-w-0 flex-1">
          {editing && !locked ? (
            <input
              autoFocus
              defaultValue={s.name ?? s.title}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={() => setEditing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setEditing(false);
                if (e.key === 'Enter') { const v = e.currentTarget.value.trim(); setEditing(false); if (v !== (s.name ?? s.title)) rename(s.id, v === s.claudeTitle ? '' : v); }
              }}
              className="w-full rounded border border-accent bg-bg px-1.5 py-0.5 font-bold outline-none"
            />
          ) : (
            <button onClick={() => setEditing(true)} disabled={locked} className="group flex max-w-full items-center gap-1.5 text-left font-bold" title={locked ? undefined : 'Rename (F2)'}>
              <span className="shrink-0 rounded-full bg-accent-soft px-2 text-[11px] leading-5 text-accent-ink">{nameOf(bossOf(s))}</span>
              {group && !isVoiceGroup(group) && <GroupTag g={group} />}
              <span className="truncate">{s.title}</span>
              {!locked && <Icon name="pencil" size={12} className="shrink-0 text-faint opacity-0 group-hover:opacity-100" />}
            </button>
          )}
          {/* Status first, then labelled chips. The line wraps rather than cut one of them. */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-mute">
            <span className="flex min-w-0 items-center gap-1.5">
              <StatusDot s={s} />
              <span className={`shrink-0 ${STATUS_TONE[s.status] ?? ''}`}>{statusLabel(s)}</span>
              <span className="text-faint">·</span>
              <span className="truncate">{where}</span>
            </span>
            {s.mode !== 'bypassPermissions' && <span className="rounded border border-warn/40 bg-warn-soft px-1 font-bold text-warn-ink">{SHORT_MODE[s.mode] ?? s.mode}</span>}
            {s.model && <span className={`hidden @lg:flex ${CHIP}`} title={s.autoRoute ? `Auto-picked per message. ${s.routeNote ?? ''}` : undefined}><span className="text-faint">{s.autoRoute ? 'auto' : 'model'}</span><span className="truncate">{gem ? gem.fam.name : s.model.replace(/^claude-/, '')}</span></span>}
            {(gem ? gem.effort : s.effort) && <span className={`hidden @xl:flex ${CHIP}`} title={s.autoRoute ? `Auto-picked per message. ${s.routeNote ?? ''}` : undefined}><span className="text-faint">effort</span>{gem ? gem.effort : s.effort}</span>}
            {s.context && <span className={`flex max-w-56 ${CHIP}`} title={`Started with background on ${s.context}`}><span className="text-faint">background</span><span className="truncate">{s.context}</span></span>}
            {parent && (
              <button onClick={() => select(parent.id)} className={`flex max-w-56 ${CHIP} hover:bg-sunk hover:text-ink`} title={`Branched from ${parent.title}. Open it.`}>
                <Icon name="branch" size={11} className="shrink-0 text-faint" /><span className="truncate">{parent.title}</span>
              </button>
            )}
            {s.workerOf && (
              <button onClick={() => boss && select(boss.id)} className={`flex max-w-56 ${CHIP} hover:bg-sunk hover:text-ink`} title={boss ? `A worker started by the boss of ${boss.title}. Open that chat.` : 'A worker started by another chat\'s boss.'}>
                <span className="text-faint">worker of</span><span className="truncate">{boss?.title ?? 'a closed chat'}</span>
              </button>
            )}
            <SandboxChip s={s} />
            {s.heartbeat && (
              <span className={`flex ${CHIP}`} title="A recurring nudge keeps this chat working until then.">
                <span className="text-faint">heartbeat</span>every {s.heartbeat.every}m, until {new Date(s.heartbeat.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                {!locked && <button onClick={() => clearHeartbeat(s.id)} className="ml-0.5 rounded px-1 hover:bg-sunk hover:text-ink" aria-label="End the heartbeat">✕</button>}
              </span>
            )}
          </div>
          {leftOf(s) && (
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-mute">
              <span className="shrink-0"><StateWord w={leftWord(leftOf(s)!.state)} /></span>
              <span className="truncate" title={leftOf(s)!.line}>{leftOf(s)!.line}</span>
              {!locked && <button onClick={() => setDone(s.id, true)} className="shrink-0 rounded border border-line px-1.5 hover:bg-sunk hover:text-ink" title="Take it off Left unfinished. Anything new in this chat puts it back up for reading.">Mark done</button>}
            </div>
          )}
        </div>

        {s.bgTasks > 0 && (
          <Menu
            items={s.where === 'here' && bg.length
              ? bg.map((t) => ({ label: `${locked ? '' : 'Stop: '}${(t.description ?? t.task_id).slice(0, 60)}`, disabled: locked, onClick: () => stopTask(s.id, t.task_id) }))
              : [{ label: `${s.bgTasks} task${s.bgTasks > 1 ? 's' : ''} running in the terminal copy`, disabled: true }]}
            trigger={(open) => (
              <button onClick={open} className="flex shrink-0 items-center gap-1 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk" title="Background tasks">
                <span className="size-1.5 rounded-full bg-info pulse" /> {s.bgTasks} background
              </button>
            )}
          />
        )}

        {s.ctx !== null && <ContextMeter s={s} rule={compact} />}
        {!locked && <select
          value={s.groupId && groups.some((g) => g.id === s.groupId) ? s.groupId : ''}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '__new') { e.target.value = s.groupId ?? ''; setGroupFor(s.id); return; }
            moveToGroup(s.id, v || null);
          }}
          className="hidden max-w-40 rounded-md border border-line bg-bg px-1.5 py-1 text-xs @2xl:block"
          title="Group"
        >
          <option value="">No group</option>
          {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          <option value="__new">New group…</option>
        </select>}

        {s.where === 'terminal' && !locked && <span className="hidden @xl:block"><TakeOverButton s={s} /></span>}
        {s.where === 'here' && s.status !== 'busy' && mayStop(s, locked) && (
          <button onClick={() => stopProcess(s.id)} className="hidden items-center gap-1 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk @xl:flex" title="Stop the claude process (the next message starts it again)">
            <Icon name="power" size={13} /> Stop
          </button>
        )}
        <Menu
          items={locked ? [
            ...(s.where === 'here' && mayStop(s, locked) ? [{ label: 'Stop process', disabled: s.status === 'busy', onClick: () => stopProcess(s.id) }] : []),
            ...look,
          ] : [
            ...(gem && (s.where === 'here' || s.where === 'closed') ? [
              { label: `Model: ${gem.fam.name}`, sub: fams.map((f) => ({ label: tick(gem.fam.id === f.id, f.name), onClick: () => setModel(s.id, f.id) })) },
              ...(gem.fam.efforts.length ? [{ label: `Effort: ${gem.effort}`, sub: gem.fam.efforts.map((e) => ({ label: tick(gem.effort === e, e), onClick: () => setEffort(s.id, e) })) }] : []),
              ...(s.autoRoute !== null ? [{ label: tick(!!s.autoRoute, 'Auto-pick effort (on Neon)'), onClick: () => setAutoRoute(s.id, !s.autoRoute) }] : []),
              // Claude's "auto" mode does not exist in Google's tool; plan mode asks before anything runs.
              { label: `Permissions: ${modeLabel(s.baseMode)}`, sub: MODES.filter(([k]) => k !== 'auto').map(([k, label]) => ({ label: tick(s.baseMode === k, label), onClick: () => setMode(s.id, k) })) },
              ...(s.where === 'here' ? [s.mode === 'plan'
                ? { label: 'Leave plan mode', onClick: () => setMode(s.id, s.baseMode) }
                : { label: 'Plan mode (plan first, you approve)', onClick: () => setMode(s.id, 'plan') }] : []),
            ] : []),
            ...(codex && (s.where === 'here' || s.where === 'closed') ? [
              { label: `Model: ${s.model || 'default'}`, sub: [
                { label: tick(false, 'Default'), onClick: () => setModel(s.id, '') },
                ...codexModels.map((m) => ({ label: tick(s.model === m.id, m.id), onClick: () => setModel(s.id, m.id) })),
              ] },
              { label: `Effort: ${s.effort || 'default'}`, sub: [
                { label: tick(!s.effort, 'Default'), onClick: () => setEffort(s.id, '') },
                ...codexEfforts(s.model, codexModels).map((e) => ({ label: tick(s.effort === e, e), onClick: () => setEffort(s.id, e) })),
              ] },
              ...(s.autoRoute !== null ? [{ label: tick(!!s.autoRoute, 'Auto-pick effort'), onClick: () => setAutoRoute(s.id, !s.autoRoute) }] : []),
              // Codex has neither Claude's "auto" mode nor a plan mode, and takes a new sandbox only between replies.
              { label: `Permissions: ${modeLabel(s.baseMode)}`, sub: MODES.filter(([k]) => k !== 'auto').map(([k, label]) => ({ label: tick(s.baseMode === k, label), disabled: s.status !== 'idle' && s.status !== 'closed', onClick: () => setMode(s.id, k) })) },
              'sep' as const,
            ] : []),
            ...(bossOf(s) === 'claude' && s.provider !== 'codex' && (s.where === 'here' || s.where === 'closed') ? [
              { label: `Model: ${s.model.replace(/^claude-/, '') || 'default'}`, sub: [
                { label: tick(false, 'Default (from settings)'), onClick: () => setModel(s.id, '') },
                ...MODELS.map((m) => ({ label: tick(s.model === m, m), onClick: () => setModel(s.id, m) })),
              ] },
              { label: `Effort: ${s.effort || 'default'}`, sub: [
                { label: tick(!s.effort, 'Default'), onClick: () => setEffort(s.id, '') },
                ...EFFORTS.map((e) => ({ label: tick(s.effort === e, e), onClick: () => setEffort(s.id, e) })),
              ] },
              ...(s.autoRoute !== null ? [{ label: tick(!!s.autoRoute, 'Auto-pick model and effort'), onClick: () => setAutoRoute(s.id, !s.autoRoute) }] : []),
              { label: `Permissions: ${modeLabel(s.baseMode)}`, sub: MODES.map(([k, label]) => ({ label: tick(s.baseMode === k, label), onClick: () => setMode(s.id, k) })) },
              ...(s.where === 'here' ? [s.mode === 'plan'
                ? { label: 'Leave plan mode', onClick: () => setMode(s.id, s.baseMode) }
                : { label: 'Plan mode (plan first, you approve)', onClick: () => setMode(s.id, 'plan') }] : []),
              ...(s.where === 'here' ? [{ label: s.ctx !== null ? `Compact now (${s.ctx}% full)` : 'Compact now', disabled: s.status !== 'idle', onClick: () => { sendMessage('/compact', []); } }] : []),
              ...(limits(compact) ? [{ label: tick(s.autoCompact, `Auto-compact over ${limits(compact)}`), onClick: () => setAutoCompact(s.id, !s.autoCompact) }] : []),
              'sep' as const,
            ] : []),
            // A new session that knows everything said here; the end moves while a reply is being written.
            ...(s.hasTranscript ? [{ label: s.status === 'idle' || s.status === 'closed' ? 'Branch from now' : 'Branch from now (once it is idle)', disabled: s.status !== 'idle' && s.status !== 'closed', onClick: () => branch(s.id) }] : []),
            ...(s.where === 'here' || s.where === 'closed' ? [{ label: 'Open in terminal', onClick: () => openInTerminal(s.id) }] : []),
            ...(s.where === 'here' ? [{ label: 'Stop process', disabled: s.status === 'busy', onClick: () => stopProcess(s.id) }] : []),
            { label: s.pinned ? 'Unpin' : 'Pin to top', onClick: () => setPinned(s.id, !s.pinned) },
            { label: s.archived ? 'Restore' : 'Archive', onClick: () => setArchived(s.id, !s.archived) },
            'sep',
            {
              label: 'Move to',
              sub: [
                ...groups.map((g) => ({ label: g.name, disabled: g.id === s.groupId, onClick: () => moveToGroup(s.id, g.id) })),
                ...(s.groupId ? [{ label: 'No group', onClick: () => moveToGroup(s.id, null) }] : []),
              ],
            },
            ...look,
          ]}
          trigger={(open) => (
            <button onClick={open} className="rounded-md p-1.5 text-mute hover:bg-sunk hover:text-ink" aria-label="Session actions">
              <Icon name="more" size={16} />
            </button>
          )}
        />
      </div>
      {groupFor && !locked && (
        <PromptModal title="New group" label="Group name" submitLabel="Create and move" maxLength={60} onSubmit={async (name) => { const gid = await createGroup(name); if (gid) await moveToGroup(groupFor, gid); }} onClose={() => setGroupFor(null)} />
      )}
    </header>
  );
}

function TakeOverButton({ s, big }: { s: Session; big?: boolean }) {
  const [busy, setBusy] = useState(false);
  const blocked = s.status === 'busy' ? 'Busy in the terminal; take over once it finishes'
    : s.status === 'waiting' ? 'Waiting for an answer in the terminal; answer it there first'
    : s.status === 'starting' ? 'Moving…' : '';
  return (
    <button
      disabled={!!blocked || busy}
      title={blocked || 'Close it in the terminal and continue here'}
      onClick={async () => { setBusy(true); await takeOver(s.id); setBusy(false); }}
      className={`flex shrink-0 items-center gap-1 rounded-lg go font-bold whitespace-nowrap disabled:opacity-40 ${big ? 'px-3 py-1.5' : 'px-2 py-1 text-xs'}`}
    >
      <Icon name="takeover" size={13} /> {busy ? 'Taking over…' : 'Take over'}
    </button>
  );
}

const EMPTY: Draft = { text: '', images: [], files: [] };

function Composer({ s, id }: { s: Session | null; id: string }) {
  const locked = useStore((st) => st.phoneLocked);
  const draft = useStore((st) => st.drafts[id]) ?? EMPTY;
  if (s && (s.where === 'terminal' || s.where === 'background' || s.where === 'headless')) {
    const why = s.where === 'terminal'
      ? (s.status === 'busy' ? 'Working in the terminal. You can take it over when it finishes.' : s.status === 'waiting' ? 'It is waiting for your answer in the terminal.' : 'Open in a terminal. Take it over to type here.')
      : s.where === 'background' ? 'Running as a Claude background session.' : 'Run by another program; watch only.';
    return (
      <div className="safe-b">
        <div className="glass mx-3 my-2 flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-xs text-mute md:mx-8">
          <span>{why}</span>
          {s.where === 'terminal' && !locked && <TakeOverButton s={s} big />}
        </div>
      </div>
    );
  }
  return <><Workers id={id} /><Editor key={id} id={id} draft={draft} busy={s?.status === 'busy' && s.where === 'here'} /></>;
}

/** What a worker is at beyond its dot: it asks something, is tried again, or waits for its background tasks. */
function WorkerPill({ w }: { w: Session }) {
  const r = w.retrying;
  const warn = 'shrink-0 rounded-full bg-warn-soft px-1.5 py-px text-[11px] font-bold text-warn-ink';
  if (w.status === 'waiting') return <span className={warn}>needs you</span>;
  if (r) return <span className={warn}>retry {r.attempt}/{r.max}{r.state === 'waiting' && <> <RetryCountdown at={r.nextAt} /></>}</span>;
  if (w.settling) return <span className="shrink-0 text-[11px] text-info">settling{w.bgTasks > 0 && ` · ${w.bgTasks} bg`}</span>;
  return null;
}

/** The workers this chat's boss started, right above the message box: each opens in the drawer beside the chat, and closes again. */
function Workers({ id }: { id: string }) {
  const sessions = useStore((st) => st.sessions);
  const open = useStore((st) => st.drawerId);
  const locked = useStore((st) => st.phoneLocked); // no drawer then: a worker opens as a chat
  const mine = useMemo(() => Object.values(sessions).filter((w) => w.workerOf === id && !w.archived).sort((a, b) => a.firstAt - b.firstAt), [sessions, id]);
  if (!mine.length) return null;
  return (
    <div className="shrink-0 px-3 pt-2 md:px-8"><div className="glass mx-auto flex max-w-4xl min-w-0 items-center gap-1.5 overflow-x-auto rounded-xl px-3 py-1.5 text-xs" aria-label="Workers">
      <span className="shrink-0 text-faint">Workers</span>
      {mine.map((w) => (
        <button key={w.id} onClick={() => (locked ? select(w.id) : open === w.id ? closeDrawer() : openDrawer(w.id))} aria-pressed={open === w.id}
          className={`flex max-w-72 shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 ${open === w.id ? 'border-accent bg-accent-soft' : 'border-line hover:bg-sunk'}`}
          title={`${nameOf('claude')} · ${w.title}: ${statusLabel(w)}${w.askingSummary ? ` (${w.askingSummary})` : ''}. ${locked ? 'Open it.' : open === w.id ? 'Close it.' : 'Open it beside this chat.'}`}>
          <StatusDot s={w} /><span className="shrink-0 font-bold">{nameOf('claude')}</span><span className="text-faint">·</span><span className="truncate">{w.title}</span><WorkerPill w={w} />
        </button>
      ))}
    </div></div>
  );
}

const NO_COMMANDS: string[] = [];

/**
 * The message box. `children` sit directly above it, inside the same block (the New session settings). `named`: the boss the
 * words typed so far call by name; a new chat goes to that one, and the box says so. Never for a chat that exists. `box`: the
 * draft it holds, where that is not the chat's own (New on a locked phone).
 */
function Editor({ id, box = id, draft, busy, placeholder, named, children }: { id: string; box?: string; draft: Draft; busy?: boolean; placeholder?: string; named?: Boss | null; children?: ReactNode }) {
  const who = useStore((st) => nameOf(chatBoss(st.sessions[id])));
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState(false);
  const commands = useStore((st) => (st.conv?.id === id ? st.conv.commands : st.drawerConv?.id === id ? st.drawerConv.commands : NO_COMMANDS));
  const [pick, setPick] = useState(0);
  const locked = useStore((st) => st.phoneLocked); // no commands, no files (a picture goes in the message itself), and only its own replies to stop
  const stoppable = useStore((st) => !!busy && mayStop(st.sessions[id] ?? null, st.phoneLocked));
  // Slash commands, as in the terminal: typing "/" lists them, Tab or Enter completes.
  const word = draft.text.match(/^\/([\w:.-]*)$/)?.[1];
  const matches = word === undefined || locked ? [] : commands
    .filter((c) => c.toLowerCase().startsWith(word.toLowerCase()) || (word.length > 1 && c.toLowerCase().includes(word.toLowerCase())))
    .sort((a, b) => Number(!a.startsWith(word)) - Number(!b.startsWith(word)) || a.length - b.length)
    .slice(0, 8);
  const complete = (c: string) => { update({ text: `/${c} ` }); setPick(0); ta.current?.focus(); };

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [draft.text]);
  useEffect(() => { if (!isTouch()) ta.current?.focus(); }, [id]);

  const update = (d: Partial<Draft>) => setDraft(box, { ...draft, ...d });
  // Pictures up to 5 MB go in the message itself (Claude sees them directly); anything else,
  // a bigger picture too, is saved on the server and Claude opens it from there.
  const addFiles = async (list: FileList | File[]) => {
    const all = [...list];
    const inline = all.filter((x) => /^image\/(png|jpeg|gif|webp)$/.test(x.type) && x.size <= 5 * 1024 * 1024).slice(0, 8 - draft.images.length);
    const saved = all.filter((x) => !inline.includes(x));
    const room = 10 - draft.files.length;
    if (saved.length > room) toast(`Up to 10 files a message: ${saved.length - Math.max(room, 0)} left out`, { level: 'error' });
    for (const f of saved.slice(0, Math.max(room, 0))) {
      if (f.size > 25 * 1024 * 1024) { toast(`${f.name || 'File'} is over 25 MB`, { level: 'error' }); continue; }
      void attachFile(box, f);
    }
    if (!inline.length) return;
    const imgs: Draft['images'] = [];
    for (const f of inline) {
      const data = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.readAsDataURL(f); });
      imgs.push({ media_type: f.type, data, url: URL.createObjectURL(f) });
    }
    // Read afresh: a file upload may have changed the box meanwhile.
    const cur = get().drafts[box] ?? EMPTY;
    setDraft(box, { ...cur, images: [...cur.images, ...imgs] });
  };
  const uploading = draft.files.some((f) => !f.id);
  const submit = async () => {
    const text = draft.text.trim();
    if ((!text && !draft.images.length && !draft.files.length) || sending) return;
    if (uploading) { toast('Still uploading a file. Send again when it shows its size.'); return; }
    if (/^\/clear\b/.test(text)) { toast('/clear starts a new conversation. Use New instead; this one stays in the list.', { level: 'error' }); return; }
    setSending(true);
    setDraft(box, null);
    const files = draft.files.map((f) => ({ id: f.id!, name: f.name, size: f.size, sid: f.sid }));
    // This box's own chat, named: a box for any chat but the open one never sends into the open one.
    const outcome = id === 'new' || id === get().current ? await sendMessage(text, draft.images, files, undefined, (id === 'new' && named) || undefined) : await sendMessageTo(id, text, draft.images, files);
    // Only a definite failure gives the text back; an uncertain one stays in the
    // conversation with its own retry, so it can never be sent twice under two ids.
    if (outcome === 'failed' && !get().drafts[box]) setDraft(box, draft);
    setSending(false);
  };

  return (
    <div
      className="safe-b"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } }}
    >
      {/* The padding sits inside: on the element that carries the safe area it would be replaced by it. */}
      <div className="px-3 pt-2 pb-2 md:px-8">
        <div className="relative mx-auto max-w-4xl">
          {matches.length > 0 && (
            <div className="absolute bottom-full left-0 z-20 mb-1 w-72 pop overflow-hidden rounded-xl py-1">
              {matches.map((c, i) => (
                <button
                  key={c}
                  onMouseDown={(e) => { e.preventDefault(); complete(c); }}
                  className={`block w-full truncate px-3 py-1 text-left ${i === Math.min(pick, matches.length - 1) ? 'bg-sunk' : 'hover:bg-sunk'}`}
                >
                  /{c}
                </button>
              ))}
            </div>
          )}
          {children}
          {draft.images.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {draft.images.map((im, i) => (
                <div key={i} className="relative">
                  <img src={im.url} alt="" className="size-16 rounded-md border border-line object-cover" />
                  <button onClick={() => update({ images: draft.images.filter((_, j) => j !== i) })} className="absolute -top-1.5 -right-1.5 rounded-full bg-ink p-0.5 text-on" aria-label="Remove image">
                    <Icon name="x" size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {draft.files.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {draft.files.map((f) => (
                <div key={f.key} className="flex max-w-64 items-center gap-1.5 rounded-md border border-line bg-bg py-1 pr-1 pl-2 text-xs">
                  <Icon name="file" size={13} className="shrink-0 text-faint" />
                  <span className="truncate">{f.name}</span>
                  <span className="shrink-0 text-faint">{f.id ? fileSize(f.size) : 'uploading…'}</span>
                  <button onClick={() => { const cur = get().drafts[box] ?? EMPTY; setDraft(box, { ...cur, files: cur.files.filter((x) => x.key !== f.key) }); }} className="shrink-0 rounded p-0.5 text-faint hover:text-ink" aria-label={`Remove ${f.name}`}>
                    <Icon name="x" size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="composer glass p-1.5">
            <input ref={file} type="file" accept={locked ? 'image/*' : undefined} multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
            <textarea
              ref={ta}
              rows={1}
              value={draft.text}
              placeholder={placeholder ?? (busy ? (isTouch() ? 'Queue a message' : 'Working… a message now runs after this reply') : `Message ${who}`)}
              onChange={(e) => update({ text: e.target.value })}
              onPaste={(e) => { const fs = [...e.clipboardData.files]; if (fs.length) { e.preventDefault(); addFiles(fs); } }}
              onKeyDown={(e) => {
                if (matches.length) {
                  const at = Math.min(pick, matches.length - 1);
                  if (e.key === 'ArrowDown') { e.preventDefault(); setPick((at + 1) % matches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setPick((at - 1 + matches.length) % matches.length); return; }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && matches[at] !== word)) { e.preventDefault(); complete(matches[at]); return; }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch()) { e.preventDefault(); submit(); }
                if (e.key === 'Escape' && stoppable) { e.preventDefault(); interrupt(id); }
              }}
              className="block max-h-[40vh] min-h-[1.6em] w-full resize-none bg-transparent px-2 pt-1.5 pb-1 outline-none placeholder:text-faint"
            />
            <div className="flex flex-wrap items-end gap-2">
              <button onClick={() => file.current?.click()} className="mb-0.5 rounded-lg p-1.5 text-faint hover:bg-sunk hover:text-ink" aria-label={locked ? 'Attach pictures' : 'Attach files'} title={locked ? 'Attach pictures' : 'Attach files or pictures (or paste, or drop them here)'}>
                <Icon name="clip" size={18} />
              </button>
              {/* Always there on New, so a screen reader hears the words come and go. */}
              <span role="status" className="mr-auto mb-0.5 self-center">{named && <span data-boss={named} className="flex items-center gap-1.5 rounded-full border border-(--accent-line) bg-accent-soft px-2.5 py-0.5 text-xs whitespace-nowrap text-accent-ink"><span aria-hidden="true" className="size-1.5 rounded-full bg-accent" />Routing to {nameOf(named)}</span>}</span>
              {stoppable && (
                <button onClick={() => interrupt(id)} className="mb-0.5 flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-xs hover:bg-sunk" title="Stop this reply (Esc)">
                  <Icon name="stop" size={12} /> Stop
                </button>
              )}
              {!locked && <SwearSwitch />}
              <MicButton id={id} />
              <button
                onClick={submit}
                disabled={sending || uploading || (!draft.text.trim() && !draft.images.length && !draft.files.length)}
                className="send mb-0.5 rounded-xl p-1.5"
                aria-label="Send"
              >
                <Icon name="send" size={16} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The swearing switch of the owner's persona hook (server/persona.ts); not shown when there is no hook. Read again when the app comes back to the front, since the hook's file can be changed elsewhere. */
function SwearSwitch() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    const load = () => fetch('/api/swear').then((r) => (r.ok ? r.json() : null)).then((j) => j && setOn(j.available ? !!j.on : null), () => {});
    load();
    const vis = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', vis);
    return () => document.removeEventListener('visibilitychange', vis);
  }, []);
  if (on === null) return null;
  const flip = async () => {
    const j = await post('/api/swear', { on: !on });
    if (j) { setOn(!!j.on); toast(j.on ? 'Swearing on.' : 'Swearing off. Replies stay clean.'); }
  };
  return (
    <button
      onClick={flip}
      role="switch"
      aria-checked={on}
      className={`mb-0.5 flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs ${on ? 'border-(--accent-line) text-ink' : 'border-line text-faint hover:text-ink'}`}
      title={on ? 'Swearing is on in replies to you. Tap to keep it clean.' : 'Swearing is off. Tap to allow it.'}
    >
      <span className={`relative inline-block h-3.5 w-6 rounded-full transition-colors ${on ? 'bg-accent' : 'bg-white/15'}`}>
        <span className={`absolute top-0.5 h-2.5 w-2.5 rounded-full transition-all ${on ? 'left-3 bg-on' : 'left-0.5 bg-mute'}`} />
      </span>
      Swear
    </button>
  );
}

/** Talk instead of typing: tap, speak, it sends when you pause; the reply is read aloud. */
function MicButton({ id }: { id: string }) {
  const phase = useVoice((v) => v.phase);
  const level = useVoice((v) => v.level);
  const keep = useVoice((v) => v.keep);
  const muted = useVoice((v) => v.muted);
  if (phase === 'off') return null;
  return (
    <>
      <button
        onClick={() => setKeep(!keep)}
        aria-pressed={keep}
        className={`mb-0.5 rounded-lg p-1.5 ${keep ? 'go' : 'text-faint hover:text-ink'}`}
        aria-label="Keep talking"
        title={keep ? 'Keep talking is on: after each reply the mic opens again. Tap to turn it off.' : 'Keep talking: after each reply, the mic opens again by itself'}
      >
        <Icon name="loop" size={16} />
      </button>
      {keep && (
        <button
          onClick={() => (muted ? unmute(id) : mute())}
          aria-pressed={muted}
          className={`mb-0.5 flex items-center gap-1 rounded-lg border px-2 py-1 text-xs ${muted ? 'border-danger bg-danger/10 font-bold text-danger' : 'border-line hover:bg-sunk'}`}
          aria-label={muted ? 'Unmute' : 'Mute'}
          title={muted ? 'Muted: the mic stays shut. Tap to listen again.' : 'Mute: the mic closes and stays shut, nothing is sent. Replies are still read. Keep talking stays on.'}
        >
          <Icon name={muted ? 'micoff' : 'mic'} size={14} /> {muted ? 'Unmute' : 'Mute'}
        </button>
      )}
      <Mic id={id} phase={phase} level={level} keep={keep} />
    </>
  );
}

/** Above the message box while something spoken is heard, thought about or answered: who is at it, and the words still waited on. */
function VoiceLine({ id }: { id: string }) {
  const phase = useVoice((v) => v.phase), arming = useVoice((v) => v.arming), waits = useVoice((v) => v.waits);
  const fetching = useVoice((v) => v.fetchingWho), speaking = useVoice((v) => v.speakingWho);
  const here = useStore((st): Boss => (id === 'new' ? st.boss : chatBoss(st.sessions[id])));
  const owing = [...new Set(waits.map((w) => w.boss))];
  // Between two replies the phase stays "speaking" while the next one is fetched (voice.ts next()): nobody is talking then.
  const text = phase === 'recording' || arming ? `${nameOf(here)} is listening`
    : (phase === 'speaking' || phase === 'blocked') && (speaking || !fetching) ? (phase === 'blocked' ? 'Tap Play reply to hear the answer' : `${nameOf(speaking ?? here)} is speaking`)
    : phase === 'sending' ? 'Writing down what you said'
    : owing.length ? `${owing.map(nameOf).join(' and ')} ${owing.length > 1 ? 'are' : 'is'} thinking` : fetching ? `${nameOf(fetching)} is about to speak` : '';
  const heard = text.endsWith('thinking') ? waits.at(-1)?.heard : '';
  if (!text) return null;
  return (
    <div role="status" className="shrink-0 px-3 pt-2 text-xs text-mute md:px-8">
      <div className="mx-auto flex max-w-4xl gap-2"><span className="shrink-0 font-bold text-accent-ink">{text}</span>{heard && <span className="truncate">“{heard}”</span>}</div>
    </div>
  );
}

function Mic({ id, phase, level, keep }: { id: string; phase: string; level: number; keep: boolean }) {
  const base = 'mb-0.5 flex items-center gap-1 rounded-lg p-1.5 text-xs';
  if (phase === 'recording') {
    return (
      <span className="mb-0.5 flex items-center gap-1">
        {!keep && (
          <button onClick={() => cancelRecording()} className="rounded p-1 text-faint hover:text-ink" aria-label="Cancel recording" title="Cancel: nothing is sent">
            <Icon name="x" size={14} />
          </button>
        )}
        <button onClick={stopRecording} className={`${base} bg-danger text-on`} style={{ boxShadow: `0 0 0 ${2 + Math.round(level * 6)}px color-mix(in oklab, var(--color-danger) 35%, transparent)` }} aria-label="Stop and send" title="Listening. Pause to send, or tap to send now.">
          <Icon name="mic" size={16} />
        </button>
      </span>
    );
  }
  if (phase === 'sending') return <span className={`${base} text-faint`} title="Writing down what you said"><Icon name="mic" size={16} className="pulse" /></span>;
  if (phase === 'speaking') {
    return (
      <button onClick={stopSpeaking} className={`${base} border border-line hover:bg-sunk`} aria-label="Stop reading" title="Stop reading the reply aloud">
        <Icon name="speaker" size={16} /> Stop
      </button>
    );
  }
  if (phase === 'blocked') {
    return (
      <button onClick={playBlocked} className={`${base} go font-bold`} aria-label="Play the reply">
        <Icon name="speaker" size={16} /> Play reply
      </button>
    );
  }
  return (
    <button onClick={() => void startRecording(id)} className={`${base} text-faint hover:text-ink`} aria-label="Talk" title="Talk: tap, speak, and it sends when you pause. The reply is read aloud.">
      <Icon name="mic" size={18} />
    </button>
  );
}

// Taller on a phone, where a thumb has to hit it.
const FIELD = 'w-full min-w-0 rounded-lg border border-line bg-bg px-1.5 py-1 text-xs text-ink max-md:py-2';

/** One setting of a new session: its label sits above its control. */
function Field({ label, className = '', children }: { label: string; className?: string; children: ReactNode }) {
  return <label className={`flex min-w-0 flex-col gap-0.5 text-[11px] text-mute ${className}`}>{label}{children}</label>;
}

/** Everything a new session can be given sits in one block right above the first message. */
function NewSession() {
  const groups = useStore((s) => s.groups);
  const contexts = useStore((s) => s.contexts);
  const nd = useStore((s) => s.newDraft);
  const router = useStore((s) => s.router);
  const auto = router && nd.model === 'auto';
  const linked = useStore((s) => s.linked);
  const linking = useStore((s) => s.linking);
  useEffect(() => { loadContexts(); }, []);
  const byLink = linking || (!!linked && nd.contextId === linked.id);
  const locked = useStore((s) => s.phoneLocked); // it runs with the locked phone's limits (launch.ts LOCKED): no settings to show
  // A draft of its own while locked: what they typed unlocked and did not send is not for whoever holds the phone (voice.ts keep too).
  const box = locked ? 'new-locked' : 'new';
  const draft = useStore((s) => s.drafts[box]) ?? EMPTY;
  const boss = useStore((s) => s.boss);
  // A name typed first ("Claude, ...") decides over the master switch, and everything below follows it: what is shown, what is
  // sent, and the words in the box. Each boss's own model and level stay as they are kept, so taking the name out brings them back.
  const named = called(draft.text), runs = named ?? boss;
  const gemini = runs === 'gemini'; // Gemini runs the new chat: Claude's model and effort do not apply
  const codex = runs === 'codex'; // the same with Codex
  const codexModels = useStore((s) => s.codexModels);
  const cauto = nd.cmodel === 'auto', cefforts = codexEfforts(nd.cmodel, codexModels);
  const fams = useStore((s) => s.gemini);
  const fam = fams.find((f) => f.id === nd.gmodel) ?? fams[0];
  const gauto = nd.gmodel === 'auto'; // also with no judge set up: small spoken commands and the defaults need none (router.ts decideGemini)
  const setups = useStore((s) => s.setups).filter((x) => x.boss === runs);
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (locked) setEditing(false); }, [locked]);
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="bar glass safe-t">
        <div className="flex items-center gap-2 px-2 py-2 md:px-4">
          <button onClick={() => select(null)} className="rounded p-1 text-mute hover:text-ink md:hidden" aria-label="Back to sessions">
            <Icon name="back" size={20} />
          </button>
          <h1 className="font-bold">New session</h1>
        </div>
      </header>
      <div className="hero flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden px-5 text-center">
        <Emblem size={68} className="mb-2" />
        <h2 className="text-2xl font-bold tracking-tight md:text-3xl">Hello</h2>
        <p className="max-w-[46ch] text-sm text-balance text-mute">Start typing or talking. Start with "{nameOf('claude')}," "{nameOf('gemini')}," or "{nameOf('codex')}," to route by name.</p>
        {locked && codex && <p className="max-w-[46ch] text-xs text-balance text-warn-ink">{nameOf('codex')} cannot be held to a locked phone's limits. Unlock your phone, or start with "{nameOf('claude')}," or "{nameOf('gemini')},".</p>}
        <span data-boss={boss} className="flex items-center gap-1.5 rounded-full border border-line bg-white/[.03] px-2.5 py-0.5 text-[11px] text-mute">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-accent opacity-80" />Default: {nameOf(boss)}
        </span>
      </div>
      <VoiceLine id="new" />
      <Editor id="new" box={box} draft={draft} named={named} placeholder="Message Switchboard">
        {!locked && <div className="glass mb-2 grid max-h-[45dvh] overflow-y-auto grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-x-3 gap-y-2 rounded-2xl p-3">
          {byLink && (
            <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="text-[11px] text-mute">Background</span>
              {linking || !linked ? <span className="text-faint">Loading what this link attaches…</span> : (
                <>
                  <span className="min-w-0 truncate text-ink" title={linked.name}>{linked.name}</span>
                  <button onClick={unlink} className="rounded-md border border-line px-1.5 py-0.5 hover:bg-sunk">Remove</button>
                </>
              )}
            </div>
          )}
          <Field label="Name" className="col-span-2">
            <input value={nd.name} onChange={(e) => setNewDraft({ name: e.target.value })} placeholder="Optional" className={`${FIELD} outline-none placeholder:text-faint focus:border-accent`} />
          </Field>
          <Field label="Group">
            <select value={nd.groupId ?? ''} onChange={(e) => setNewDraft({ groupId: e.target.value || null })} className={FIELD}>
              <option value="">No group</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </Field>
          {!byLink && contexts && contexts.items.length > 0 && (
            <Field label={contexts.label}>
              <select value={nd.contextId ?? ''} onChange={(e) => setNewDraft({ contextId: e.target.value || null })} className={FIELD}>
                <option value="">None</option>
                {contexts.items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
              </select>
            </Field>
          )}
          <Field label="Setup">
            <span className="flex min-w-0 gap-1">
              <select value={setups.some((x) => x.id === nd.setupId) ? nd.setupId! : ''} onChange={(e) => applySetup(e.target.value || null)} className={FIELD}>
                <option value="">None</option>
                {setups.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <button type="button" onClick={() => setEditing(true)} className="shrink-0 rounded-lg border border-line px-1.5 text-xs hover:bg-sunk" title="Save, edit or delete setups">Edit</button>
            </span>
          </Field>
          <Field label="Permissions">
            <select value={(gemini || codex) && nd.mode === 'auto' ? 'manual' : nd.mode} onChange={(e) => setNewDraft({ mode: e.target.value })} className={FIELD}>
              {MODES.filter(([k]) => (!gemini && !codex) || k !== 'auto').map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
          {gemini && <Field label="Model">
            <select value={gauto ? 'auto' : fam.id} onChange={(e) => setNewDraft({ gmodel: e.target.value })} className={FIELD}>
              <option value="auto">Auto</option>
              {fams.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </Field>}
          {gemini && fam.efforts.length > 0 && <Field label="Effort">
            <select value={gauto ? '' : fam.efforts.includes(nd.geffort) ? nd.geffort : fam.efforts[fam.efforts.length - 1]} disabled={gauto} onChange={(e) => setNewDraft({ geffort: e.target.value })} className={`${FIELD} disabled:opacity-60`}>
              {gauto && <option value="">Auto</option>}
              {fam.efforts.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </Field>}
          {codex && <Field label="Model">
            <select value={nd.cmodel} onChange={(e) => setNewDraft({ cmodel: e.target.value })} className={FIELD}>
              <option value="auto">Auto</option>
              <option value="">Default</option>
              {nd.cmodel && !cauto && !codexModels.some((m) => m.id === nd.cmodel) && <option value={nd.cmodel}>{nd.cmodel}</option>}
              {codexModels.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
            </select>
          </Field>}
          {codex && <Field label="Effort">
            <select value={cauto || !cefforts.includes(nd.ceffort) ? '' : nd.ceffort} disabled={cauto} onChange={(e) => setNewDraft({ ceffort: e.target.value })} className={`${FIELD} disabled:opacity-60`}>
              <option value="">{cauto ? 'Auto' : 'Default'}</option>
              {cefforts.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </Field>}
          {!gemini && !codex && <Field label="Model">
            <select value={!router && nd.model === 'auto' ? '' : nd.model} onChange={(e) => setNewDraft({ model: e.target.value })} className={FIELD}>
              {router && <option value="auto">Auto</option>}
              <option value="">Default</option>
              {MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>}
          {!gemini && !codex && <Field label="Effort">
            <select value={auto ? '' : nd.effort} disabled={auto} onChange={(e) => setNewDraft({ effort: e.target.value })} className={`${FIELD} disabled:opacity-60`}>
              <option value="">{auto ? 'Auto' : 'Default'}</option>
              {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </Field>}
          <p className="col-span-full text-[11px] text-faint">
            {gemini && gauto ? `${fullNameOf('gemini')} runs this chat on Neon, and Auto picks the effort for each message. Choosing them by hand, here or later in the session menu, keeps them fixed.`
              : gemini ? `${fullNameOf('gemini')} runs this chat. Neon is the quick one; Carbon thinks longer before it answers. ${fullNameOf('claude')} only writes code when ${nameOf('gemini')} hands it some; Astra reviews it.`
              : codex && cauto ? `${fullNameOf('codex')} runs this chat on its default model, and Auto picks the effort for each message. Choosing them by hand, here or later in the session menu, keeps them fixed.`
              : codex ? `${fullNameOf('codex')} runs this chat, on your ChatGPT subscription. ${fullNameOf('claude')} advises and reviews where it is installed.`
              : byLink || nd.contextId
              ? 'Claude reads that background before it answers. It stays fixed for this session.'
              : auto ? 'Auto picks the model and effort for each message. Choosing them by hand, here or later in the session menu, keeps them fixed.'
              : 'Permissions, model and effort are remembered, and can be changed later in the session menu.'}
          </p>
        </div>}
      </Editor>
      {editing && !locked && <SetupsPanel boss={runs} onClose={() => setEditing(false)} />}
    </section>
  );
}
