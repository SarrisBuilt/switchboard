// What is used of each limit: the Claude plan's windows, the week's Claude work by model, and
// the owner's other tools. Opened from the usage line at the bottom of the list.
import { useEffect, useState, type ReactNode } from 'react';
import { useStore, loadUsage, type Usage, type ToolUse } from './store';
import { Modal, dayTime, useNow } from './ui';
import { planWindows, modelName, tokens } from './limits';

const STALE = 15 * 60_000;
// Fill and track are two steps of one colour, so the state reads along the whole bar.
const TONE = {
  plain: ['bg-faint', 'bg-sunk'], ok: ['bg-accent-ink', 'bg-accent-soft'], close: ['bg-warn-ink', 'bg-warn-soft'], full: ['bg-danger', 'bg-danger-soft'],
} as const;
const amount = (n: number) => Number(n.toFixed(2)).toLocaleString();

/**
 * One figure against its limit: name and value in words, a thin bar, a line of detail. `plain`
 * is for a share of a whole (no limit to come close to). Near and at the limit it says so in
 * words too, never by colour alone.
 */
function Meter({ label, value, pct, sub, plain }: { label: string; value: string; pct: number | null; sub?: ReactNode; plain?: boolean }) {
  const state = pct === null || plain ? 'plain' : pct >= 100 ? 'full' : pct >= 80 ? 'close' : 'ok';
  const [fill, track] = TONE[state];
  const text = `${value}${state === 'close' ? ', close to the limit' : state === 'full' ? ', limit reached' : ''}`;
  return (
    <div className="py-1.5">
      {/* A figure too long to sit beside its name goes under it, whole. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="min-w-0 truncate">{label}</span>
        <span className={`ml-auto text-right text-xs ${state === 'close' || state === 'full' ? 'font-bold' : 'text-mute'}`}>{text}</span>
      </div>
      {pct !== null && (
        <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, pct)} aria-valuetext={text} className={`mt-1 h-2 overflow-hidden rounded-full ${track}`}>
          <div className={`h-full rounded-full ${fill}`} style={{ width: `${Math.min(100, pct > 0 ? Math.max(2, pct) : 0)}%` }} />
        </div>
      )}
      {sub && <div className="mt-0.5 text-[11px] text-faint">{sub}</div>}
    </div>
  );
}

/** One model's part of the week, as one compact line: name, bar, share, tokens. */
function Share({ label, part, total, detail }: { label: string; part: number; total: number; detail?: string }) {
  const pct = total ? (part / total) * 100 : 0;
  const text = pct > 0 && pct < 0.5 ? '<1%' : `${Math.round(pct)}%`;
  return (
    <div className="flex items-center gap-2 py-1 text-xs" title={detail}>
      <span className="w-24 shrink-0 truncate">{label}</span>
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-valuetext={`${text}, ${tokens(part)} tokens`} className="h-2 min-w-8 flex-1 overflow-hidden rounded-full bg-sunk">
        <div className="h-full rounded-full bg-faint" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right text-mute">{text}</span>
      <span className="w-12 shrink-0 text-right text-faint">{tokens(part)}</span>
    </div>
  );
}

const Section = ({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) => (
  <section className="mt-4 first:mt-0">
    {/* The hint sits under the title, whole: beside a long title it broke wherever the line ran out. */}
    <h3 className="text-xs font-bold tracking-wide text-mute uppercase">{title}{hint && <span className="block font-normal tracking-normal normal-case"> {hint}</span>}</h3>
    {children}
  </section>
);

function Tool({ it }: { it: ToolUse }) {
  if (it.error || it.used === null) return <Meter label={it.name} value={it.error || 'no reading'} pct={null} sub={it.note} />;
  const sub = [it.note, it.resets ? `resets ${dayTime(it.resets)}` : ''].filter(Boolean).join(' · ');
  if (it.limit === null) return <Meter label={it.name} value={`${amount(it.used)} ${it.unit}`.trim()} pct={null} sub={sub} />;
  const pct = Math.round((it.used / it.limit) * 100);
  return <Meter label={it.name} value={it.unit === '%' ? `${pct}% used` : `${amount(it.used)} of ${amount(it.limit)} ${it.unit} used`.replace('  ', ' ')} pct={pct} sub={sub} />;
}

export function UsagePanel({ onClose }: { onClose: () => void }) {
  const rate = useStore((s) => s.rate);
  const [data, setData] = useState<Usage | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const load = async (fresh = false) => {
    setState('loading');
    const u = await loadUsage(fresh);
    if (u) setData(u);
    setState(u ? 'ok' : 'failed');
  };
  useEffect(() => { load(); }, []);

  const now = useNow(); // a limit resets, and a reading ages, while the panel just sits open
  const plan = planWindows(rate, now);
  const models = data?.byModel.models ?? [];
  const total = models.reduce((n, m) => n + m.tokens, 0);
  // Models under one percent share a line, unless there is only one of them.
  const small = models.filter((m) => m.tokens / total < 0.01);
  const shown = small.length > 1 ? models.filter((m) => !small.includes(m)) : models;
  const others = data?.others ?? null;
  // When what is shown was read: the older of the two readings, never the time of this drawing.
  const readAt = data ? Math.min(data.byModel.at || Infinity, others?.at || Infinity) : Infinity;
  return (
    <Modal title="Usage" onClose={onClose}>
      <Section title="Claude plan limits">
        {plan.map((w) => (w.reset
          ? <Meter key={w.key} label={w.long} value="no reading since it reset" pct={0} plain sub={`reset ${dayTime(w.resetsAt!)}`} />
          : <Meter key={w.key} label={w.long} value={`${w.pct}% used`} pct={w.pct} sub={[w.resetsAt ? `resets ${dayTime(w.resetsAt)}` : '', w.at && now - w.at > STALE ? `as of ${dayTime(w.at)}` : ''].filter(Boolean).join(' · ')} />))}
        {!plan.length && <p className="py-1.5 text-xs text-mute">Claude has not reported its limits lately. It does when a session works here.</p>}
        {rate?.isUsingOverage === true && <p className="py-1 text-xs font-bold text-warn-ink">Extra usage credits are being used.</p>}
      </Section>

      {/* Named as a share of the tokens used, so no figure here reads as a second limit. */}
      <Section title={`Share of ${data?.byModel.rolling ? 'the last 7 days’' : 'this week’s'} tokens, by model`} hint={data && !data.byModel.rolling ? `plan week, since ${dayTime(data.byModel.since)}` : undefined}>
        {shown.map((m) => <Share key={m.model} label={modelName(m.model)} part={m.tokens} total={total} detail={`${m.replies.toLocaleString()} ${m.replies === 1 ? 'reply' : 'replies'}, ${tokens(m.out)} tokens written`} />)}
        {shown.length < models.length && <Share label={`${small.length} others`} part={small.reduce((n, m) => n + m.tokens, 0)} total={total} detail={small.map((m) => modelName(m.model)).join(', ')} />}
        {data && !models.length && <p className="py-1.5 text-xs text-mute">Nothing recorded in this period.</p>}
        {!data && <p className="py-1.5 text-xs text-mute">{state === 'failed' ? 'Could not be read just now.' : 'Counting the week’s sessions…'}</p>}
        {models.length > 0 && <p className="mt-0.5 text-[11px] text-faint">Each model’s share of all tokens used, not a limit. Counted from the sessions on this computer.</p>}
      </Section>

      {others && (
        <Section title="Other tools">
          {others.items.map((it, i) => <Tool key={i} it={it} />)}
          {others.failed && <p className="py-1.5 text-xs text-mute">Could not be read just now.{others.at ? ` This is the reading from ${dayTime(others.at)}.` : ''}</p>}
          {!others.failed && !others.items.length && <p className="py-1.5 text-xs text-mute">Nothing reported.</p>}
        </Section>
      )}

      {data?.phone && (
        <Section title="Phone">
          <Meter label="New texts and calls from the phone" value={`${data.phone.used} of ${data.phone.limit} in the last 24 hours`} pct={Math.round((data.phone.used / data.phone.limit) * 100)}
            sub={data.phone.days ? `Typical: ${amount(Math.round(data.phone.perDay * 10) / 10)} a day over the last ${data.phone.days} ${data.phone.days === 1 ? 'day' : 'days'}` : 'None yet'} />
        </Section>
      )}

      <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-3 text-xs">
        <span className="text-faint" aria-live="polite">{state === 'loading' ? 'Reading…' : state === 'failed' ? 'Could not be read just now.' : Number.isFinite(readAt) ? `Read ${dayTime(readAt)}` : ''}</span>
        <button onClick={() => load(true)} disabled={state === 'loading'} className="rounded-md border border-line px-2 py-1 hover:bg-sunk disabled:opacity-40">Read again</button>
      </div>
    </Modal>
  );
}
