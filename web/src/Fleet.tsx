// The Fleet screen: what the owner's other systems and timed jobs did, from the reading their
// own command gives (server/fleet.ts). What failed and what waits on the owner come first, in
// words; the strip under them shows when. Nothing here changes anything anywhere.
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { useStore, select, loadFleet, openContext, toast } from './store';
import { Icon, clock, dayTime, useNow } from './ui';
import { RANGES, BIN, span, at, midnights, failures, open, comingUp, waitingTotal, nearest, took, type Fleet, type Lane, type Mark, type Tape, type Failure } from './tape';

const H = 3600_000;
const STALE = 15 * 60_000;
// How wide the strip is at least, per range: narrower than this a short run cannot be told from its neighbour.
const WIDTH: Record<number, number> = { 24: 560, 72: 860, 168: 1100 };
const SHOWN = 12;

export function FleetView() {
  const fleet = useStore((s) => s.fleet);
  const [hours, setHours] = useState(72);
  const [reading, setReading] = useState(false);
  const now = useNow();
  // Opening the screen asks again; the daemon decides whether its last reading is still good.
  useEffect(() => { void loadFleet(); }, []);
  const again = async () => {
    setReading(true);
    if (!(await loadFleet(true))) toast('Could not reach Switchboard to read the fleet again.', { level: 'error' });
    setReading(false);
  };
  const old = !!fleet?.tape && (fleet.failed || now - fleet.at > STALE);
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="safe-t border-b border-line bg-panel">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-2 py-2 md:px-4">
          <button onClick={() => select(null)} className="rounded p-1 text-mute hover:text-ink md:hidden" aria-label="Back to sessions">
            <Icon name="back" size={20} />
          </button>
          <h1 className="font-bold">Fleet</h1>
          <div role="group" aria-label="How far back" className="flex overflow-hidden rounded-md border border-line text-xs">
            {RANGES.map(([h, label]) => (
              <button key={h} aria-pressed={h === hours} onClick={() => setHours(h)} className={`px-2 py-1 max-md:py-1.5 ${h === hours ? 'bg-sunk font-bold' : 'text-mute hover:bg-sunk hover:text-ink'}`}>{label}</button>
            ))}
          </div>
          <span className={`ml-auto text-[11px] ${old ? 'font-bold text-warn-ink' : 'text-faint'}`} aria-live="polite">
            {fleet === undefined || reading ? 'Reading…' : fleet?.tape ? `Read ${dayTime(fleet.at)}` : ''}
          </span>
          {fleet && <button onClick={again} disabled={reading} className="rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk disabled:opacity-40 max-md:py-1.5">Read again</button>}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {fleet?.tape ? <Board fleet={fleet} tape={fleet.tape} hours={hours} now={now} /> : (
          <p className="p-8 text-center text-mute">
            {fleet === undefined ? 'Reading what your fleet did…'
              : fleet === null ? 'This instance reads no fleet: set SB_FLEET_CMD to a command of your own (see the README).'
              : 'The fleet could not be read just now. Nothing is shown rather than a guess.'}
          </p>
        )}
      </div>
    </section>
  );
}

const TONE = { danger: 'bg-danger-soft text-danger-ink', warn: 'bg-warn-soft text-warn-ink', ok: 'bg-accent-soft text-accent-ink' } as const;
const Pill = ({ tone, children }: { tone: keyof typeof TONE; children: ReactNode }) => <span className={`rounded-full px-2 py-px text-xs font-bold ${TONE[tone]}`}>{children}</span>;
const Card = ({ children, flush }: { children: ReactNode; flush?: boolean }) => <section className={`rounded-xl border border-line bg-panel ${flush ? '' : 'p-3 md:p-4'}`}>{children}</section>;
const LINK = 'shrink-0 rounded-md border border-line px-1.5 py-0.5 text-xs whitespace-nowrap text-mute hover:bg-sunk hover:text-ink max-md:py-1';

/** Where a line leads: the owner's own tool, and a chat about it here. Nothing at all when the reading gave neither. */
function Links({ url, context }: { url: string; context: string }) {
  if (!url && !context) return null;
  return (
    <span className="flex shrink-0 gap-1.5">
      {context && <a href={`#/new?context=${context}`} onClick={(e) => { e.preventDefault(); openContext(context); }} className={LINK}>Chat</a>}
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className={LINK}>Open<span aria-hidden="true"> ↗</span><span className="sr-only"> in a new tab</span></a>}
    </span>
  );
}

const WORD: Record<Mark['state'], [string, string]> = {
  ok: ['ran', 'text-faint'], failed: ['failed', 'font-bold text-danger-ink'], waiting: ['waiting on you', 'font-bold text-warn-ink'], running: ['working now', 'text-accent-ink'],
  skipped: ['no result', 'text-mute'],
};
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const weekday = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
/** When a mark was and how long it took. One that stands for several failed runs says how many (for the rest, its note says what they were). */
const when = (m: Mark) => [dayTime(m.start), took(m.end - m.start), m.n > 1 && m.state === 'failed' ? `${m.n.toLocaleString()} times` : ''].filter(Boolean).join(' · ');
/** What became of a job after its latest failure, as far as the record shows. */
const after = (f: Failure) => (f.then === 'passed' ? 'It has passed since.' : f.then === 'running' ? 'It is running again now.'
  : `${f.then === 'since' ? 'It has not passed since: its later runs ended without a result.' : 'That was its latest run.'}${f.next ? ` Next run ${dayTime(f.next)}.` : ''}`);

function Board({ fleet, tape, hours, now }: { fleet: Fleet; tape: Tape; hours: number; now: number }) {
  const [picked, setPicked] = useState<{ lane: string; mark: Mark | null } | null>(null);
  const { t0, t1 } = span(hours, now);
  const from = Math.max(t0, tape.since); // nothing is claimed about the time before the record starts
  const words = RANGES.find(([h]) => h === hours)![1];
  // A run still under way reaches to now.
  const lanes = useMemo(() => tape.lanes.map((l) => ({ ...l, marks: l.marks.map((m) => (m.state === 'running' ? { ...m, end: Math.max(m.end, now) } : m)) })), [tape, now]);
  const failed = useMemo(() => failures(lanes, from, now), [lanes, from, now]);
  const waiting = tape.waiting.filter((w) => w.count > 0);
  const next = comingUp(lanes, now).slice(0, 8);
  const lane = lanes.find((l) => l.name === picked?.lane) ?? null;
  // The same run after a new reading: found again by what it is, not by the object it was.
  const mark = picked?.mark ? lane?.marks.find((m) => m.key === picked.mark!.key && m.start === picked.mark!.start) ?? null : null;
  return (
    <div className="mx-auto max-w-7xl space-y-3 p-3 md:p-5">
      {fleet.failed && <p role="status" className="rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-xs">The fleet could not be read just now. This is the reading from {dayTime(fleet.at)}.</p>}
      <div className="grid items-start gap-3 lg:grid-cols-2">
        <Card>
          <h2 className="flex flex-wrap items-center gap-2">
            {failed.length ? <Pill tone="danger">{failed.length} {failed.length > 1 ? 'jobs' : 'job'} failed</Pill> : <Pill tone="ok">Nothing failed</Pill>}
            <span className="text-mute">in the last {words}</span>
          </h2>
          {tape.since > t0 && <p className="mt-1 text-[11px] text-faint">The record starts {dayTime(tape.since)}.</p>}
          <ul className="mt-1 divide-y divide-line">
            {failed.map((f) => (
              <li key={`${f.lane}\n${f.last.key}`} className="py-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0"><b>{f.job}</b> <span className="text-[11px] text-faint">{f.lane}</span></div>
                  <Links url={f.last.url} context={f.last.context} />
                </div>
                <p className="text-mute">
                  Failed {dayTime(f.last.end)}{f.times > 1 && `, ${f.times.toLocaleString()} times in the last ${words}`}.{' '}
                  <span className={open(f) ? 'font-bold text-danger-ink' : ''}>{after(f)}</span>
                </p>
                {f.last.note && <p className="text-xs break-words text-faint">{f.last.note}</p>}
              </li>
            ))}
          </ul>
        </Card>
        <Card>
          <h2>{waiting.length ? <Pill tone="warn">{waitingTotal(waiting).toLocaleString()} waiting on you</Pill> : <Pill tone="ok">Nothing is waiting on you</Pill>}</h2>
          <div className="mt-1 divide-y divide-line">
            {waiting.map((w) => (
              <details key={w.label} className="group py-1">
                <summary className="flex cursor-pointer list-none items-center gap-2 py-1 max-md:py-1.5 [&::-webkit-details-marker]:hidden">
                  <Icon name="chevron" size={12} className="shrink-0 text-faint transition-transform group-open:rotate-90" />
                  <span className="min-w-0 flex-1"><b>{w.count.toLocaleString()}</b> {w.label}{w.since && <span className="block text-[11px] text-faint">oldest since {day(w.since)}</span>}</span>
                  <Links url={w.url} context="" />
                </summary>
                <ul className="pb-1 pl-5">
                  {w.items.map((it, i) => (
                    <li key={i} className="flex items-center justify-between gap-2 py-1">
                      <span className="min-w-0 break-words">{it.label}{it.since && <span className="block text-[11px] text-faint">since {day(it.since)}</span>}</span>
                      <Links url={it.url} context={it.context} />
                    </li>
                  ))}
                  {w.count > w.items.length && <li className="py-1 text-xs text-faint">{w.items.length ? `and ${(w.count - w.items.length).toLocaleString()} more` : 'Not listed one by one.'}</li>}
                </ul>
              </details>
            ))}
          </div>
        </Card>
      </div>

      <Card flush>
        <Strip lanes={lanes} you={fleet.you} hours={hours} now={now} t0={t0} t1={t1} lane={lane?.name ?? null} mark={mark} onPick={(l, m) => setPicked({ lane: l, mark: m })} />
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line px-3 py-2 text-[11px] text-mute">
          {([['bg-mute', 'ran'], ['bg-warn', 'result waiting on you'], ['bg-danger', 'failed'], ['bg-accent', 'working now'], ['border-[1.5px] border-mute', 'no result (skipped, cancelled)'], ['border border-dashed border-mute', 'scheduled']] as const).map(([cls, label]) => (
            <span key={label} className="flex items-center gap-1.5"><i className={`inline-block h-2.5 w-3.5 rounded-sm ${cls}`} />{label}</span>
          ))}
        </div>
        <div className="border-t border-line px-3 py-2">
          {lane ? <Runs lane={lane} from={from} mark={mark} words={words} /> : <p className="text-xs text-faint">Pick a lane or a mark to list its runs in words.</p>}
        </div>
      </Card>

      <Card>
        <h2 className="font-bold">Coming up <span className="text-[11px] font-normal text-faint">as scheduled</span></h2>
        {next.length ? (
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
            {next.map((x, i) => (
              <Fragment key={i}>
                <dt className="text-right whitespace-nowrap tabular-nums">{dayTime(x.at)}</dt>
                <dd className="min-w-0 text-mute">{x.job} <span className="text-[11px] text-faint">{x.lane}</span></dd>
              </Fragment>
            ))}
          </dl>
        ) : <p className="mt-1 text-xs text-mute">Nothing is scheduled.</p>}
      </Card>
    </div>
  );
}

/** One lane's runs in words, the latest first: what the strip shows, for reading and for the keyboard. */
function Runs({ lane, from, mark, words }: { lane: Lane; from: number; mark: Mark | null; words: string }) {
  const runs = useMemo(() => lane.marks.filter((m) => m.end >= from).sort((a, b) => b.start - a.start), [lane, from]);
  const [all, setAll] = useState(false);
  // A picked run further down than the short list reaches opens the whole list.
  const shown = all || (mark ? runs.indexOf(mark) : -1) >= SHOWN ? runs : runs.slice(0, SHOWN);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => { row.current?.scrollIntoView({ block: 'nearest' }); }, [mark]);
  return (
    <>
      <h3 className="font-bold">{lane.name} <span className="text-[11px] font-normal text-faint">{lane.note}</span></h3>
      {!runs.length && <p className="text-xs text-mute">Nothing on record in the last {words}.</p>}
      <ul className="divide-y divide-line">
        {shown.map((m, i) => (
          <li key={i} ref={m === mark ? row : undefined} className={`flex items-start justify-between gap-2 py-1.5 ${m === mark ? '-mx-2 rounded-md bg-accent-soft px-2' : ''}`}>
            <div className="min-w-0">
              <div><span className={WORD[m.state][1]}>{WORD[m.state][0]}</span> · {m.job}</div>
              <div className="text-xs text-mute">{when(m)}</div>
              {m.note && <div className="text-xs break-words text-faint">{m.note}</div>}
            </div>
            <Links url={m.url} context={m.context} />
          </li>
        ))}
      </ul>
      {shown.length < runs.length && <button onClick={() => setAll(true)} className="py-1 text-xs text-faint hover:text-ink">Show all {runs.length.toLocaleString()}</button>}
    </>
  );
}

const tip = (m: Mark) => [`${m.job}: ${WORD[m.state][0]}`, when(m), m.note].filter(Boolean).join('\n');

/**
 * The strip: one lane per system over a shared time axis, the owner's own sessions first. A
 * picture of what the cards and the runs list say in words, so it is hidden from a screen reader;
 * the lane names are buttons that list a lane's runs.
 */
function Strip({ lanes, you, hours, now, t0, t1, lane, mark, onPick }: {
  lanes: Lane[]; you: Fleet['you']; hours: number; now: number; t0: number; t1: number; lane: string | null; mark: Mark | null; onPick: (lane: string, mark: Mark | null) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  // It opens at now: where the strip is wider than the screen, the latest hours fill most of it and what is scheduled the rest.
  useEffect(() => {
    const el = scroller.current;
    const line = el?.querySelector<HTMLElement>('.nowl');
    const lab = el?.querySelector<HTMLElement>('.lab');
    if (!el || !line || !lab) return;
    const x = line.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft; // where now is on the whole strip
    el.scrollLeft = x - lab.offsetWidth - (el.clientWidth - lab.offsetWidth) * 0.72;
  }, [hours]);
  const x = (t: number) => `${at(Math.min(Math.max(t, t0), t1), t0, t1).toFixed(3)}%`;
  const w = (a: number, b: number) => `${Math.max(0, at(Math.min(b, t1), t0, t1) - at(Math.max(a, t0), t0, t1)).toFixed(3)}%`;
  const seen = (m: Mark) => m.end >= t0 && m.start <= t1;
  const mine = you.filter(([b]) => b + BIN > t0 && b < now);
  const days = midnights(t0, t1);
  const starts = [new Date(t0).setHours(0, 0, 0, 0), ...days]; // every local day that shows, from its midnight
  // Hour names only where there is room for them, and clear of the label at now.
  const hoursOf = hours <= 72 ? starts.flatMap((m) => [[m + 6 * H, '6a'], [m + 12 * H, 'noon'], [m + 18 * H, '6p']] as [number, string][]).filter(([t]) => t > t0 + H && t < now - 2 * H) : [];
  const pick = (l: Lane) => (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    // Within a finger's width of where the tap landed.
    onPick(l.name, nearest(l.marks.filter(seen), t0 + ((e.clientX - r.left) / r.width) * (t1 - t0), (14 / r.width) * (t1 - t0)));
  };
  return (
    <div ref={scroller} className="overflow-x-auto rounded-t-xl">
      <div className="tape" style={{ '--w': `${WIDTH[hours] ?? 900}px` } as CSSProperties}>
        <div className="bg" aria-hidden="true">
          {starts.filter((m) => m + 6 * H > t0).map((m) => <i key={m} className="night" style={{ left: x(m), width: w(m, m + 6 * H) }} />)}
          {days.map((m) => <i key={m} className="mid" style={{ left: x(m) }} />)}
          <i className="ahead" style={{ left: x(now), right: 0 }} />
        </div>
        <div className="lane axis" aria-hidden="true">
          <div className="lab" />
          <div className="trk overflow-hidden text-[11px]">
            {/* The day the strip starts in is named too, where the next midnight leaves it room. */}
            {(days[0] ?? t1) - t0 > (t1 - t0) * 0.09 && <span className="absolute top-1 left-1.5 font-bold whitespace-nowrap">{weekday(t0)}</span>}
            {days.map((m) => <span key={m} className="absolute top-1 pl-1.5 font-bold whitespace-nowrap" style={{ left: x(m) }}>{weekday(m)}</span>)}
            {hoursOf.map(([t, label]) => <span key={t} className="absolute bottom-0.5 -translate-x-1/2 text-[10px] text-faint" style={{ left: x(t) }}>{label}</span>)}
            <span className="absolute bottom-0.5 -translate-x-full rounded bg-accent px-1 text-[10px] leading-4 font-bold whitespace-nowrap text-white dark:text-black" style={{ left: x(now) }}>now {clock(now)}</span>
            <span className="absolute bottom-0.5 pl-1.5 text-[10px] whitespace-nowrap text-faint" style={{ left: x(now) }}>scheduled</span>
          </div>
        </div>
        <div className="lane">
          <div className="lab">You<small>your chats at work</small><span className="sr-only">{mine.length ? `: in ${mine.length} half hours of this stretch, up to ${Math.max(...mine.map(([, n]) => n))} within one half hour` : ': none in this stretch'}</span></div>
          <div className="trk" aria-hidden="true" style={{ '--rows': 1.4 } as CSSProperties}>
            {mine.map(([b, n]) => (
              <i key={b} className={`col ${b + BIN > now ? 'running' : ''}`} style={{ left: x(b), width: `max(2px, calc(${w(b, b + BIN)} - 1px))`, height: 4 + 5 * Math.min(n, 5) }} title={`${n} chat${n > 1 ? 's' : ''} at work in this half hour, from ${dayTime(b)}`} />
            ))}
          </div>
        </div>
        {lanes.map((l) => (
          <div key={l.name} className="lane">
            <button className="lab" aria-pressed={l.name === lane} onClick={() => onPick(l.name, null)} title={`List the runs of ${l.name}`}>{l.name}<small>{l.note}</small></button>
            <div className="trk cursor-pointer" aria-hidden="true" onClick={pick(l)} style={{ '--rows': 1 + Math.max(0, ...l.marks.map((m) => m.row)) } as CSSProperties}>
              {l.marks.filter(seen).map((m, i) => (
                <i key={i} className={`m ${m.state} ${m.state === 'running' ? 'pulse' : ''} ${m === mark ? 'on' : ''}`} style={{ left: x(m.start), width: w(m.start, m.end), '--row': m.row } as CSSProperties} title={tip(m)} />
              ))}
              {l.next.filter((n) => n.at > now && n.at <= t1).map((n, i) => <i key={`n${i}`} className="m next" style={{ left: x(n.at) }} title={`${n.job}: scheduled ${dayTime(n.at)}`} />)}
            </div>
          </div>
        ))}
        <div className="fg" aria-hidden="true"><i className="nowl" style={{ left: x(now) }} /></div>
      </div>
    </div>
  );
}
