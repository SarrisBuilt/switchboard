// The transcript: prompts, replies, tool cards, notes, the live overlay and unsent messages.
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { get, useStore, loadEarlier, dropPending, retryPending, branch, select, openSession, openDrawer, closeDrawer, clearHeartbeat, answerOption, type Conv, type Focus, type Item, type Overlay, type Pending } from './store';
import { Icon, Flask, Markdown, Toasts, clock, isTouch, fileSize, copyText } from './ui';
import { InteractionCard } from './Interactions';
import { rows, kinds, toolKind, kindLabel } from './runs';
import { diffLines, type DiffResult } from './diff';
import { parseEditTool, isNewlineOnlyEdit } from './tool-diff';
import { openDecision, type OpenDecision } from './decision-options';
import { classifyOrigin, originNavTarget, type OriginTone } from './origins';

const toolLabel = (name = '') => name.startsWith('mcp__') ? name.slice(5).replace('__', ' · ') : name;

const NONE: Pending[] = [];
const PEEK = 6;
const FAILURES = '__failures__'; // what a stretch is opened to when only its failed calls show
const MINI = 'flex shrink-0 items-center gap-1 rounded-md border border-line bg-solid px-1.5 py-0.5 text-[11px] text-mute hover:text-ink';

/** Scroll a search hit into view and mark the searched words in it (browsers without the CSS Custom Highlight API show the outline only). */
function showHit(box: HTMLElement, el: Element, words: string[]) {
  const ranges: Range[] = [];
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '(?!)', 'gi');
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    for (const m of n.textContent!.matchAll(re)) {
      const r = new Range();
      r.setStart(n, m.index);
      r.setEnd(n, m.index + m[0].length);
      ranges.push(r);
    }
  }
  if ('highlights' in CSS) CSS.highlights.set('hit', new Highlight(...ranges));
  box.scrollTop += (ranges[0] ?? el).getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
}

/** Which chat the conversation on screen belongs to, for the parts deep inside it (branch buttons, pictures). */
const ConvId = createContext<string | null>(null);

/**
 * One chat's conversation: `conv` is what is loaded of chat `id` (the open chat's, or the worker's in
 * the drawer beside it). Everything done from here (answers, retries, older messages) goes to `id`.
 */
export function Conversation({ id, conv: shownConv }: { id: string; conv: Conv | null }) {
  const conv = shownConv?.id === id ? shownConv : null;
  const s = useStore((st) => st.sessions[id] ?? null);
  const pending = useStore((st) => st.outbox[id] ?? NONE);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const prevFirst = useRef<string | null>(null);
  const prevHeight = useRef(0);
  const shown = useRef<Focus | null>(null);
  // A branch: the items it inherited from its parent come first, folded into one line unless opened.
  const [inherited, setInherited] = useState(false);
  const cut = conv?.cut ? conv.items.findIndex((it) => it.key === conv.cut) + 1 : 0;
  const own = useMemo(() => rows((conv?.items ?? []).slice(cut)), [conv?.items, cut]);
  const carried = useMemo(() => (inherited ? rows((conv?.items ?? []).slice(0, cut)) : []), [conv?.items, cut, inherited]);
  // Entries holding a call: a reply in one of them is no place to branch from (the call's answer would be cut off).
  const calling = useMemo(() => new Set((conv?.items ?? []).filter((it) => it.k === 'tool').map((it) => it.key.split(':')[0])), [conv?.items]);
  // The question waiting on them, if there is one with lettered options: its reply gets the buttons.
  const phoneLocked = useStore((st) => st.phoneLocked);
  const decision = useMemo(() => openDecision(conv?.items ?? []), [conv?.items]);
  const live = !!conv?.overlay && !conv.items.some((i) => i.mid === conv.overlay!.mid && i.bi === conv.overlay!.idx);
  const ask = s && !phoneLocked && !live && !conv?.interactions.length && pending.every((p) => p.state === 'failed') ? decision : null;

  // Keep the view pinned to the bottom while new output arrives, unless the owner scrolled up.
  // A search hit goes first, once: its message, not the bottom.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !conv) return;
    const first = conv.items[0]?.key ?? null;
    const hit = conv.focus && !conv.loading && conv.focus !== shown.current ? el.querySelector(`[data-key="${CSS.escape(conv.focus.key)}"]`)?.lastElementChild : null;
    if (hit) {
      shown.current = conv.focus!;
      stick.current = false;
      showHit(el, hit, conv.focus!.words);
    } else if (prevFirst.current && first !== prevFirst.current && el.scrollHeight > prevHeight.current && !stick.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current; // older items were prepended
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevFirst.current = first;
    prevHeight.current = el.scrollHeight;
  }, [conv?.items, conv?.overlay, pending, conv?.interactions, ask, s?.status]);

  // Pinned stays pinned when the room for it changes too (the voice stage above the message box comes and goes).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const seen = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    seen.observe(el);
    return () => seen.disconnect();
  }, [conv?.id]);

  useEffect(() => { stick.current = true; setShowJump(false); setInherited(false); if ('highlights' in CSS) CSS.highlights.delete('hit'); }, [conv?.id]);

  const onScroll = () => {
    const el = box.current!;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stick.current = near;
    setShowJump(!near);
    if (el.scrollTop < 200 && conv && conv.start > 0 && !conv.loading) loadEarlier(id);
  };

  if (!conv) return <div className="flex-1" />;
  const items = conv.items;
  const draw = (list: (Item | Item[])[]) => list.map((row, i) => {
    const before = list[i - 1];
    const prev = Array.isArray(before) ? before[before.length - 1] : before;
    return Array.isArray(row)
      ? <ToolRun key={row[0].key} run={row} prev={prev} focus={conv.focus} />
      : <ItemView key={row.key} it={row} prev={prev} hit={row.key === conv.focus?.key} cuttable={row.k === 'text' && !calling.has(row.key.split(':')[0])} ask={ask?.key === row.key ? ask : undefined} />;
  });
  return (
    <ConvId.Provider value={id}>
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={onScroll} className="fade h-full overflow-y-auto overscroll-contain px-3 py-4 md:px-8">
        <div className="mx-auto flex max-w-4xl flex-col gap-2.5">
          {conv.start > 0 && (
            <button onClick={() => loadEarlier(id)} className="self-center rounded-full border border-line px-3 py-1 text-xs text-mute hover:text-ink">
              {conv.loading ? 'Loading…' : `Load earlier (${conv.start})`}
            </button>
          )}
          {s?.branchOf && <Carried parent={s.branchOf} n={cut} pending={!s.hasTranscript} open={inherited} onToggle={() => setInherited(!inherited)} />}
          {!items.length && !conv.loading && !pending.length && (
            <div className="py-16 text-center text-faint">
              {s?.branchOf && !s.hasTranscript ? 'Your first message here is where this branch parts from it.' : s?.hasTranscript === false ? 'No messages yet.' : 'Nothing to show yet.'}
            </div>
          )}
          {conv.loading && !items.length && <div className="py-16 text-center text-faint">Loading…</div>}
          {carried.length > 0 && <>{draw(carried)}<Rule text="Branched here" /></>}
          {draw(own)}
          {live && <OverlayView o={conv.overlay!} />}
          {conv.interactions.map((it) => <InteractionCard key={it.requestId} id={conv.id} it={it} />)}
          {pending.map((p) => <PendingView key={p.uuid} id={conv.id} p={p} busy={s?.status === 'busy'} />)}
          {s?.status === 'busy' && s.where === 'here' && !conv.overlay && !pending.some((p) => p.state !== 'accepted') && (
            <Working word="working…" />
          )}
        </div>
      </div>
      {showJump && (
        <button
          onClick={() => { const el = box.current!; el.scrollTop = el.scrollHeight; stick.current = true; setShowJump(false); }}
          className="absolute right-4 bottom-3 pop rounded-full px-3 py-1 text-xs"
        >
          ↓ Latest
        </button>
      )}
    </div>
    </ConvId.Provider>
  );
}

/** The date line above an item that comes more than half an hour after the one before it. */
function stamp(it: Item, prev?: Item) {
  const gap = !prev || it.at - prev.at > 30 * 60_000;
  return gap && it.at ? <div className="mt-2 text-center text-[11px] text-faint">{new Date(it.at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div> : null;
}

const ItemView = memo(function ItemView({ it, prev, hit, inRun, cuttable, ask }: { it: Item; prev?: Item; hit?: boolean; inRun?: boolean; cuttable?: boolean; ask?: OpenDecision }) {
  // No box of its own (the column's spacing stays); the key is how a search hit finds its message.
  return <div data-key={it.key} className={hit ? 'hit contents' : 'contents'}>{stamp(it, prev)}{itemBody(it, inRun, cuttable, ask)}</div>;
});

/** The part a branch inherited from its parent, as one line: open it to read it, or go to the parent. */
function Carried({ parent, n, pending, open, onToggle }: { parent: string; n: number; pending: boolean; open: boolean; onToggle: () => void }) {
  const title = useStore((st) => st.sessions[parent]?.title ?? 'a session that is gone');
  const why = n ? (open ? 'Hide what was carried over' : 'Show what was carried over') : pending ? 'Shown once your first message here has been sent' : 'Load earlier to reach it';
  return (
    <div className="flex flex-wrap items-center gap-x-1 text-xs text-mute">
      <button onClick={onToggle} disabled={!n} aria-expanded={open} title={why} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 enabled:hover:bg-sunk enabled:hover:text-ink">
        <Icon name="chevron" size={11} className={`shrink-0 text-faint ${open ? 'rotate-90' : ''} ${n ? '' : 'invisible'}`} />
        <Icon name="branch" size={12} className="shrink-0" /> Carried over from
      </button>
      <button onClick={() => select(parent)} className="min-w-0 truncate rounded-md px-1 py-1 font-bold hover:bg-sunk hover:text-ink" title="Open the session this one was branched from">{title}</button>
    </div>
  );
}

/** One of Claude's replies. A pointer resting on it (on a phone, a tap) offers to copy it, or to branch the conversation from it. */
function Reply({ it, cuttable, ask }: { it: Item; cuttable?: boolean; ask?: OpenDecision }) {
  const id = useContext(ConvId);
  const locked = useStore((st) => st.phoneLocked);
  const [acts, setActs] = useState(false);
  return (
    <div className="group/m relative" onClick={() => { if (isTouch()) setActs(!acts); }}>
      <Markdown text={it.text ?? ''} className="px-1" />
      {ask && id && <DecisionBar key={ask.ref} id={id} ask={ask} />}
      {/* Unseen they take no tap, so a phone's first one only brings them up. */}
      <div onClick={(e) => e.stopPropagation()} className={`absolute top-0 right-0 flex gap-1 ${acts ? '' : 'pointer-events-none opacity-0 group-hover/m:pointer-events-auto group-hover/m:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'}`}>
        {cuttable && id && !locked && (
          <button onClick={() => branch(id, it.key)} title="A new session that knows everything up to this reply, and goes its own way from there" className={`${MINI} shadow-sm`}>
            <Icon name="branch" size={11} /> Branch from here
          </button>
        )}
        <button onClick={() => copyText(it.text ?? '', 'Copied reply')} title="Copy this reply as it was written (markdown)" className={`${MINI} shadow-sm`}>Copy</button>
      </div>
    </div>
  );
}

/** The lettered options of the question waiting on them, one button each: a tap sends that letter, once (POST /api/sessions/<id>/answer). */
function DecisionBar({ id, ask }: { id: string; ask: OpenDecision }) {
  const busy = useStore((st) => st.sessions[id]?.status === 'busy');
  const [shut, setShut] = useState(false); // from the tap on; open again only when nothing was sent
  const [status, setStatus] = useState('');
  const tap = useRef<{ letter: string; uuid: string } | null>(null);
  const sending = useRef(false); // a second tap can come before the buttons are drawn as off
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (status) line.current?.scrollIntoView({ block: 'nearest' }); }, [status]);
  if (busy && !status) return null;
  const choose = async (letter: string) => {
    if (sending.current) return;
    sending.current = true;
    if (tap.current?.letter !== letter) tap.current = { letter, uuid: crypto.randomUUID() }; // the same option again is the same tap
    setShut(true);
    setStatus(`Sending ${letter}…`);
    const r = await answerOption(id, ask.ref, letter, tap.current.uuid);
    setStatus(r.text);
    if (!r.final) { sending.current = false; setShut(false); }
  };
  return (
    <div role="group" aria-label="Answer this question" onClick={(e) => e.stopPropagation()} className="mt-2 px-1">
      <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap">
        {ask.options.map((o) => (
          <button
            key={o.letter}
            disabled={shut}
            onClick={() => choose(o.letter)}
            title={o.detail || undefined}
            className={`min-w-0 rounded-lg border px-3 py-1.5 text-left disabled:opacity-50 sm:max-w-72 ${o.letter === ask.recommend ? 'border-accent/50 bg-accent-soft' : 'border-line bg-panel enabled:hover:bg-sunk'}`}
          >
            <span className="block font-bold">{o.letter}. {o.label}{o.letter === ask.recommend && <span className="ml-1.5 text-[11px] font-normal text-accent-ink">Recommended</span>}</span>
            {o.detail && <span className="line-clamp-2 text-xs text-mute">{o.detail}</span>}
          </button>
        ))}
      </div>
      <p ref={line} role="status" className={status ? 'mt-1 text-xs text-mute' : 'sr-only'}>{status}</p>
    </div>
  );
}

/** A thin line with a word on it: where something changed in the flow. */
const Rule = ({ text }: { text: string }) => <div className="flex items-center gap-2 py-1 text-[11px] text-faint"><span className="h-px flex-1 bg-line" />{text}<span className="h-px flex-1 bg-line" /></div>;

/**
 * A stretch of calls between two messages as one line: each kind with its count, in words.
 * A kind opens to its calls, each saying what it did; a call still running shows by itself
 * until it is done.
 */
function ToolRun({ run, prev, focus }: { run: Item[]; prev?: Item; focus?: Focus }) {
  const [open, setOpen] = useState<string | null>(null);
  const [seen, setSeen] = useState<Focus | undefined>(undefined);
  // A search hit inside this stretch opens its kind (each time it is picked, also after the
  // kind was closed again). Decided while rendering, so the hit is on screen in the same pass
  // that scrolls to it.
  if (focus !== seen) {
    setSeen(focus);
    const target = run.find((it) => it.key === focus?.key);
    if (target) setOpen(toolKind(target));
  }
  const failed = run.filter((it) => it.k === 'tool' && it.isError);
  const shown = run.filter((it) => (open === FAILURES ? failed.includes(it) : toolKind(it) === open) || (it.k === 'tool' && !it.done));
  return (
    <>
      {stamp(run[0], prev)}
      <div className="flex flex-col gap-1">
        <div className="flex w-fit max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 rounded-xl border border-line bg-bg px-1 py-0.5 text-xs shadow-[var(--hi)]">
          {kinds(run).map(([kind, xs]) => {
            const [dot, state] = xs.some((it) => it.k === 'tool' && !it.done) ? ['bg-info pulse', 'running']
              : xs.some((it) => it.isError) ? ['bg-danger', 'with a failure'] : xs[0].k === 'think' ? ['bg-faint', ''] : ['bg-accent', 'done'];
            const words = kindLabel(kind, xs.length);
            // A pointer resting on a kind sees what its first calls did, without opening it.
            const peek = xs[0].k === 'tool' ? [...xs.slice(0, PEEK).map((it) => it.summary || toolLabel(it.name)), ...(xs.length > PEEK ? [`and ${xs.length - PEEK} more`] : [])].join('\n') : words;
            return (
              <button
                key={kind}
                onClick={() => setOpen(open === kind ? null : kind)}
                aria-expanded={open === kind}
                aria-label={state ? `${words}, ${state}` : words}
                title={peek}
                className={`flex items-center gap-1.5 rounded-md px-1.5 py-1 ${open === kind ? 'bg-sunk text-ink' : 'text-mute hover:bg-sunk hover:text-ink'}`}
              >
                <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${dot}`} />
                {words}
              </button>
            );
          })}
          {failed.length > 0 && (
            <button
              onClick={() => setOpen(open === FAILURES ? null : FAILURES)}
              aria-expanded={open === FAILURES}
              title="Show only the calls that failed"
              className={`rounded-md px-1.5 py-1 font-bold text-danger-ink ${open === FAILURES ? 'bg-danger-soft' : 'hover:bg-danger-soft'}`}
            >
              Failures ({failed.length})
            </button>
          )}
          <Pictures fold refs={run.flatMap((it) => it.imgs ?? [])} />
        </div>
        {shown.length > 0 && (
          <div className="ml-2 flex flex-col gap-0.5 border-l-2 border-line pl-1.5">
            {shown.map((it) => (it.k === 'think'
              ? <div key={it.key} data-key={it.key} className="contents"><div className="px-1.5 py-1 text-xs whitespace-pre-wrap text-mute">{it.text}</div></div>
              // Its own item as "the one before": no date line inside a stretch.
              : <ItemView key={it.key} it={it} prev={it} hit={it.key === focus?.key} inRun />))}
          </div>
        )}
      </div>
    </>
  );
}

const ORIGIN_TONE: Record<OriginTone, { card: string; badge: string }> = {
  neutral: { card: 'border-line bg-sunk', badge: 'text-mute' },
  accent: { card: 'border-accent/40 bg-sunk', badge: 'text-accent-ink' },
  warn: { card: 'border-warn/50 bg-warn-soft/50', badge: 'text-warn-ink' },
  danger: { card: 'border-danger/40 bg-danger-soft/50', badge: 'text-danger-ink' },
};

/** A message Switchboard wrote, not the owner: what it is, and a way to the chat it came from. One root element: a search hit marks the last one (showHit). */
function OriginCard({ it, origin }: { it: Item; origin: NonNullable<Item['origin']> }) {
  const convId = useContext(ConvId);
  const phoneLocked = useStore((st) => st.phoneLocked);
  const beating = useStore((st) => !!(convId && st.sessions[convId]?.heartbeat));
  // On a locked phone the other chat is not even looked up.
  const source = useStore((st) => (!st.phoneLocked && origin.sourceSession ? st.sessions[origin.sourceSession] ?? null : null));
  const v = classifyOrigin({
    origin, text: it.text ?? '', sourceTitle: source?.title, phoneLocked, hasActiveHeartbeat: beating,
    sourceIsOwnWorker: !!source && source.workerOf === convId && !source.archived,
  });
  const go = () => {
    if (!source) return;
    const { drawerId, current } = get();
    const target = originNavTarget(v.actionKind, { sourceId: source.id, convId, drawerId, current });
    if (target === 'drawer') openDrawer(source.id);
    else if (target === 'select') select(source.id);
    else if (target === 'close_drawer') closeDrawer(); // its boss's chat is right behind the drawer
    else if (target === 'open') openSession(source.id);
  };
  const tone = ORIGIN_TONE[v.tone];
  const button = 'ml-auto shrink-0 rounded-md border border-line bg-panel px-2 py-0.5 hover:bg-sunk';
  return (
    <div className={`mt-2 rounded-lg border px-3 py-2 text-xs ${tone.card}`} title={clock(it.at)}>
      <div className="mb-1 flex items-center gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className={`font-bold ${tone.badge}`}>{v.badge}</span>
          {source && <span className="max-w-full truncate text-mute">{source.title}</span>}
          {v.summary && <span className="text-faint">{v.summary}</span>}
        </div>
        {v.actionLabel && <button onClick={go} className={button}>{v.actionLabel}</button>}
        {v.showEndHeartbeat && convId && <button onClick={() => clearHeartbeat(convId)} className={button}>End heartbeat</button>}
      </div>
      {it.imgs && <Pictures refs={it.imgs} className="mb-1.5" />}
      {it.files && <FileCards files={it.files} />}
      <div className="whitespace-pre-wrap break-words">{v.body}</div>
    </div>
  );
}

function itemBody(it: Item, inRun?: boolean, cuttable?: boolean, ask?: OpenDecision) {
  switch (it.k) {
    case 'user':
      if (it.origin) return <OriginCard it={it} origin={it.origin} />;
      return (
        <div className="mt-2 flex justify-end">
          <div className="max-w-[88%] rounded-2xl rounded-br-md bubble px-3.5 py-2 whitespace-pre-wrap break-words md:max-w-[75%]" title={clock(it.at)}>
            {it.imgs && <Pictures refs={it.imgs} className="mb-1.5" />}
            {it.files && <FileCards files={it.files} />}
            {it.text}
            {it.src === 'queued' && <div className="mt-1 text-[11px] text-faint">sent while busy</div>}
          </div>
        </div>
      );
    case 'text': return <Reply it={it} cuttable={cuttable} ask={ask} />;
    case 'think': return <Fold label="Thinking" body={it.text ?? ''} />;
    case 'tool': return <ToolCard it={it} inRun={inRun} />;
    case 'note': return <Note it={it} />;
  }
}

function Fold({ label, body }: { label: string; body: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-1 text-xs text-mute">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1 hover:text-ink">
        <Icon name="chevron" size={11} className={open ? 'rotate-90' : ''} /> {label}
      </button>
      {open && <div className="mt-1 border-l-2 border-line pl-3 whitespace-pre-wrap">{body}</div>}
    </div>
  );
}

/** One call as one line saying what it did; it opens to what was run (an edit as its diff) and what came back. */
function ToolCard({ it, inRun }: { it: Item; inRun?: boolean }) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false); // an edit's input as it was sent, not as a diff
  const edit = useMemo(() => parseEditTool(it.name, it.input), [it.name, it.input]);
  const diff = useMemo(() => (open && edit && !raw ? diffLines(edit.oldText, edit.newText) : null), [open, edit, raw]); // only while it shows
  const newlineOnly = !!edit && !!diff && isNewlineOnlyEdit(edit, diff);
  const state = !it.done ? 'bg-info pulse' : it.isError ? 'bg-danger' : 'bg-accent';
  // Inside a stretch the open kind already names the tool; an MCP call keeps which of its server's tools it was.
  const label = !inRun ? toolLabel(it.name) : it.name?.startsWith('mcp__') ? it.name.split('__').slice(2).join(' ').replaceAll('_', ' ') : '';
  const text = it.summary || (label ? '' : toolLabel(it.name));
  return (
    <div className="text-xs">
      <div className="flex items-center gap-1">
        <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-sunk">
          <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${state}`} />
          {(!it.done || it.isError) && <span className="sr-only">{it.done ? 'Failed: ' : 'Running: '}</span>}
          {/* A long name gives way before it runs under the count of pictures beside it. */}
          {label && <span className="min-w-0 truncate font-bold">{label}</span>}
          <span className={`min-w-0 flex-1 truncate ${label ? 'text-mute' : ''}`}>{text}</span>
          <Icon name="chevron" size={11} className={`shrink-0 text-faint ${open ? 'rotate-90' : ''}`} />
        </button>
        {/* Inside a stretch the pictures of all its calls sit on its line of kinds. */}
        {!inRun && it.imgs && <Pictures fold refs={it.imgs} />}
      </div>
      {open && (
        <div className="space-y-2 py-1 pr-1.5 pl-5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {edit && diff && (
                <>
                  {edit.filePath && <span className="min-w-0 font-mono break-all text-mute">{edit.filePath}</span>}
                  {!newlineOnly && <span className="shrink-0 font-mono"><span className="text-accent-ink">+{diff.added}</span> <span className="text-danger-ink">-{diff.removed}</span></span>}
                  {edit.replaceAll && <span className="shrink-0 rounded-full bg-warn-soft px-1.5 py-px text-[11px] text-warn-ink" title="Every place this text appears in the file was changed">replace all</span>}
                </>
              )}
              <span className="ml-auto flex shrink-0 gap-1">
                {edit && !newlineOnly && <button onClick={() => setRaw(!raw)} className={MINI}>{raw ? 'Diff' : 'Raw JSON'}</button>}
                {it.input && <button onClick={() => copyText(it.input!, 'Copied input')} aria-label="Copy input" className={MINI}>Copy</button>}
              </span>
            </div>
            {diff?.fallback && <p className="text-mute">Diff too large to align line by line; showing raw JSON.</p>}
            {newlineOnly && <p className="text-mute">Only line endings or trailing newline changed; showing raw JSON.</p>}
            {diff && !diff.fallback && !newlineOnly ? <DiffView diff={diff} /> : <pre className="max-h-72 overflow-auto rounded-lg border border-line bg-bg p-2 whitespace-pre-wrap break-words">{it.input}</pre>}
          </div>
          {it.done ? (
            <div className="space-y-1">
              {it.result && <div className="flex justify-end"><button onClick={() => copyText(it.result!, 'Copied result')} aria-label="Copy result" className={MINI}>Copy</button></div>}
              <pre className={`max-h-96 overflow-auto rounded-lg border p-2 whitespace-pre-wrap break-words ${it.isError ? 'border-danger/30 bg-danger-soft' : 'border-line bg-bg'}`}>{it.result || '(no output)'}</pre>
            </div>
          ) : (
            <div className="text-faint">running…</div>
          )}
        </div>
      )}
    </div>
  );
}

const DIFF_LINE = { ins: ['bg-accent-soft text-accent-ink', '+ '], del: ['bg-danger-soft text-danger-ink', '- '], same: ['text-mute', '  '] } as const;
/** What an edit changed, line by line. */
function DiffView({ diff }: { diff: DiffResult }) {
  return (
    <pre className="max-h-96 overflow-auto rounded-lg border border-line bg-bg p-2 whitespace-pre-wrap break-words">
      {diff.lines.map((l, i) => {
        if (l.kind === 'fold') return <div key={i} className="text-faint italic">... {l.count} unchanged lines ...</div>;
        const [tone, mark] = DIFF_LINE[l.kind];
        return <div key={i} className={tone}>{mark}{l.text}</div>;
      })}
    </pre>
  );
}

/**
 * The pictures of one message, call or stretch of calls, and the one picked over the page.
 * The owner's own show as small ones in a row. A call's fold into one count (`fold`) that
 * opens the first: Claude reads screenshots to check its work, and a row of them under every
 * stretch buried the conversation.
 */
function Pictures({ refs, fold, className = '' }: { refs: string[]; fold?: boolean; className?: string }) {
  const id = useContext(ConvId);
  // The one picked is kept by its name, not its place: a call that reports late adds its pictures before it.
  const [picked, setPicked] = useState<string | null>(null);
  if (!id || !refs.length) return null;
  const srcs = refs.map((r) => `/api/sessions/${id}/image/${r}`);
  const at = picked ? srcs.indexOf(picked) : -1;
  const count = srcs.length === 1 ? '1 picture' : `${srcs.length} pictures`;
  return (
    <>
      {fold ? (
        <button onClick={() => setPicked(srcs[0])} aria-label={`Open ${count}`} className={`flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-mute hover:bg-sunk hover:text-ink ${className}`}>
          <Icon name="image" size={12} className="shrink-0" />{count}
        </button>
      ) : (
        // SHORTCUT: a small one is the whole picture, fetched as it nears the screen and scaled down
        // by the browser. Small copies made on the server if a phone on a slow line feels it.
        <div className={`flex gap-1.5 overflow-x-auto ${className}`}>
          {srcs.map((src, i) => <Thumb key={src} src={src} label={`picture ${i + 1} of ${srcs.length}`} onOpen={() => setPicked(src)} />)}
        </div>
      )}
      {at >= 0 && <Viewer srcs={srcs} at={at} go={(i) => setPicked(srcs[i])} onClose={() => setPicked(null)} />}
    </>
  );
}

/** A frame of one size, so a picture that arrives late, or not at all, moves nothing around it. It shows the picture's top, as wide as the frame. */
function Thumb({ src, label, onOpen }: { src: string; label: string; onOpen: () => void }) {
  const [gone, setGone] = useState(false);
  return (
    <button onClick={onOpen} aria-label={`Open ${label}`} className="flex h-20 w-32 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line bg-sunk text-[11px] text-faint hover:border-faint md:h-30 md:w-48">
      {gone ? 'not available' : <img src={src} alt="" loading="lazy" decoding="async" onError={() => setGone(true)} className="size-full object-cover object-top" />}
    </button>
  );
}

/**
 * One picture over the whole page, in the browser's own modal dialog (Escape and a phone's
 * back close it; focus returns to its small one). It opens fitted to the screen, or, when it
 * is a long page that fitting would shrink to a strip, as wide as the screen to scroll down;
 * "Full size", or a tap on the picture, gives every pixel of it, to move around in.
 */
function Viewer({ srcs, at, go, onClose }: { srcs: string[]; at: number; go: (i: number) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [full, setFull] = useState(false);
  const [long, setLong] = useState(false);
  // By name, like the one picked: bytes that are no picture, or a record that has changed since.
  // Moving on forgets it, so coming back asks for the picture again.
  const [gone, setGone] = useState<string | null>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const many = srcs.length > 1;
  const step = (d: number) => { if (many) { setFull(false); setLong(false); setGone(null); go((at + d + srcs.length) % srcs.length); } };
  const label = `Picture ${at + 1} of ${srcs.length}`;
  return (
    <dialog
      ref={ref}
      aria-label={label}
      onClose={onClose}
      onKeyDown={(e) => { if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1); }}
      className="safe-t safe-b h-dvh max-h-none w-dvw max-w-none flex-col bg-black text-white open:flex"
    >
      {/* Outside the part that scrolls: the way out stays in reach at full size too. */}
      <div className="flex shrink-0 items-center gap-1 px-2 py-1 text-xs">
        <span className="flex-1 px-1">{many && `${at + 1} of ${srcs.length}`}</span>
        <button onClick={() => setFull(!full)} aria-pressed={full} className={`rounded-md px-2.5 py-2 hover:bg-white/15 ${full ? 'bg-white/15' : ''}`}>Full size</button>
        {many && <button onClick={() => step(-1)} aria-label="Previous picture" className="rounded-md p-2.5 hover:bg-white/15"><Icon name="back" size={20} /></button>}
        {many && <button onClick={() => step(1)} aria-label="Next picture" className="rounded-md p-2.5 hover:bg-white/15"><Icon name="chevron" size={20} /></button>}
        <button onClick={() => ref.current?.close()} aria-label="Close" className="rounded-md p-2.5 hover:bg-white/15"><Icon name="x" size={20} /></button>
      </div>
      <div
        // A tap beside the picture closes it.
        onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close(); }}
        className={`min-h-0 flex-1 overflow-auto overscroll-contain ${full || long ? '' : 'flex items-center justify-center'}`}
      >
        {gone === srcs[at] ? <p className="p-6 text-center text-sm text-white/70">This picture is not available.</p> : (
          <img
            key={srcs[at]}
            src={srcs[at]}
            alt={label}
            // Long: fitting its height would leave it under two thirds of the width it can have.
            onLoad={(e) => { const i = e.currentTarget, box = i.parentElement!; setLong(box.clientHeight / i.naturalHeight < (2 / 3) * Math.min(1, box.clientWidth / i.naturalWidth)); }}
            onError={() => setGone(srcs[at])}
            onClick={() => setFull(!full)}
            // The faint edge shows where a dark picture ends.
            className={`outline outline-white/15 ${full ? 'max-w-none cursor-zoom-out' : `cursor-zoom-in ${long ? 'mx-auto block max-w-full' : 'max-h-full max-w-full object-contain'}`}`}
          />
        )}
      </div>
      <Toasts />
    </dialog>
  );
}

const NOTE_LABEL: Record<string, string> = {
  compact: 'Conversation compacted', interrupt: 'Interrupted', task: 'Background task', command: 'Command', output: 'Output',
  peer: 'Message from another session', info: 'Notice', error: 'Error', summary: 'Summary carried over from compaction', recap: 'While you were away',
};

function Note({ it }: { it: Item }) {
  const n = it.note ?? 'info';
  if (n === 'compact' || n === 'interrupt') return <Rule text={NOTE_LABEL[n]} />;
  if (n === 'summary') return <Fold label={NOTE_LABEL.summary} body={it.text ?? ''} />;
  if (n === 'recap') {
    return <div className="rounded-lg border border-line bg-sunk px-3 py-2 text-xs"><div className="mb-0.5 font-bold text-mute">{NOTE_LABEL.recap}</div>{it.text}</div>;
  }
  if (n === 'command') return <div className="px-1 text-xs text-mute">{it.text}</div>;
  // A background task reporting back is one more step: a plain line like the calls around it.
  if (n === 'task') return <div className="px-1.5 py-1 text-xs text-mute"><span className="font-bold">{NOTE_LABEL.task}</span> {it.text}</div>;
  // What a slash command printed (/context, /model, /usage ...) is the answer: show it open.
  if (n === 'output') return <div className="rounded-lg border border-line bg-panel px-3 py-2"><Markdown text={it.text ?? ''} /></div>;
  const tone = n === 'error' ? 'border-danger/40 bg-danger-soft' : 'border-line bg-panel';
  return (
    <div className={`rounded-lg border px-3 py-1.5 text-xs ${tone}`}>
      <span className="font-bold text-mute">{NOTE_LABEL[n] ?? 'Note'}: </span>
      <span className="whitespace-pre-wrap">{it.text}</span>
    </div>
  );
}

/** Claude is at it and has nothing to show yet: the flask bubbles. */
const Working = ({ word }: { word: string }) => <div className="flex items-center gap-1.5 px-1 text-xs text-faint"><Flask size={15} live className="text-accent" />{word}</div>;

function OverlayView({ o }: { o: Overlay }) {
  if (o.kind === 'think') return <Working word="thinking…" />;
  if (o.kind === 'tool') {
    return (
      <div className="flex items-center gap-2 px-1.5 py-1 text-xs">
        <span className="size-1.5 rounded-full bg-info pulse" /><span className="font-bold">{toolLabel(o.name)}</span><span className="text-faint">preparing…</span>
      </div>
    );
  }
  return <Markdown text={o.text} className={`px-1 ${o.done ? '' : 'caret'}`} />;
}

/** The files attached to a message, each a download once it has a place (ref). */
function FileCards({ files }: { files: { name: string; size: string; ref?: string }[] }) {
  return (
    <div className="mb-1.5 flex flex-col gap-1 whitespace-normal">
      {files.map((f, i) => {
        const inner = (
          <>
            <Icon name="file" size={14} className="shrink-0 text-faint" />
            <span className="truncate">{f.name}</span>
            <span className="shrink-0 text-xs text-faint">{f.size}</span>
          </>
        );
        const cls = 'flex max-w-full items-center gap-1.5 rounded-lg border border-line bg-bg/60 px-2 py-1 text-sm';
        return f.ref
          ? <a key={i} href={`/api/files/${f.ref.split('/').map(encodeURIComponent).join('/')}`} download={f.name} className={`${cls} hover:border-accent`} title={`Download ${f.name}`}>{inner}</a>
          : <div key={i} className={cls}>{inner}</div>;
      })}
    </div>
  );
}

function PendingView({ id, p, busy }: { id: string; p: Pending; busy: boolean }) {
  const label = p.imagesLost ? 'Not confirmed, and its images were not kept after a reload. Dismiss it and send again with the images.'
    : p.state === 'failed' ? `Not sent: ${p.error ?? 'error'}`
    : p.state === 'unknown' ? `Delivery unknown${p.error ? ` (${p.error})` : ''}. If it arrived it will appear above.`
    : p.state === 'sending' ? 'sending…' : p.state === 'sent' && busy ? 'queued, runs after the current reply' : p.state === 'sent' ? 'delivered' : 'received';
  const stuck = p.state === 'failed' || p.state === 'unknown';
  return (
    <div className="mt-2 flex flex-col items-end">
      <div className={`max-w-[88%] rounded-2xl rounded-br-md px-3.5 py-2 whitespace-pre-wrap break-words md:max-w-[75%] ${p.state === 'failed' ? 'border border-danger/50 bg-danger-soft' : p.state === 'unknown' ? 'border border-warn/50 bg-warn-soft' : 'bubble opacity-70'}`}>
        {p.images.length > 0 && (
          <div className="mb-1 flex gap-1">{p.images.map((u, i) => <img key={i} src={u} alt="" className="size-14 rounded object-cover" />)}</div>
        )}
        {p.files && <FileCards files={p.files.map((f) => ({ name: f.name, size: fileSize(f.size) }))} />}
        {p.text}
      </div>
      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-faint">
        {label}
        {stuck && !p.imagesLost && <button onClick={() => retryPending(id, p.uuid)} className="underline">{p.state === 'unknown' ? 'send it (once)' : 'retry'}</button>}
        {stuck && <button onClick={() => dropPending(id, p.uuid)} className="underline">dismiss</button>}
      </div>
    </div>
  );
}
