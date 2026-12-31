// How the hub itself is doing: one line at the bottom of the list, and the panel behind it with every problem,
// what still has to be delivered, what is at work, and each part's own state.
import { useState, type ReactNode } from 'react';
import { useStore, openSession, retryHealthEffect, cancelWorkerRetry, dismissHealthCrash, refreshHealthRules, type DeliveryIssue, type HealthProblem, type HealthState, type SheetBoss } from './store';
import { Modal, ago, useNow, useShutOnLock } from './ui';
import { RulesModal } from './RulesModal';
import { stripSummary, subsystemName, dueIn } from './health-view';

const DOT: Record<HealthState, string> = { ready: 'bg-accent', warn: 'bg-warn', error: 'bg-danger' };
const STRIP: Record<HealthState, string> = {
  ready: 'text-mute hover:bg-sunk hover:text-ink', warn: 'bg-warn-soft text-warn-ink font-bold hover:opacity-90', error: 'bg-danger-soft text-danger-ink font-bold hover:opacity-90',
};
const PILL: Record<HealthState, string> = { ready: 'text-mute', warn: 'rounded-full bg-warn-soft px-1.5 py-px font-bold text-warn-ink', error: 'rounded-full bg-danger-soft px-1.5 py-px font-bold text-danger-ink' };
const DELIVERY: Record<DeliveryIssue['kind'], string> = { worker_result: 'Worker update', worker_retry: 'Worker retry', heartbeat: 'Heartbeat' };
const WORD: Record<HealthState, string> = { ready: 'Ready', warn: 'Warning', error: 'Error' };

export function HealthStrip({ onOpen }: { onOpen: () => void }) {
  const s = stripSummary(useStore((x) => x.health));
  if (!s) return null;
  return (
    <button onClick={onOpen} className={`flex w-full items-center gap-2 border-b border-line px-3 py-1.5 text-left text-[11px] ${STRIP[s.tone]}`} title="Open system health: problems, deliveries, active work">
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT[s.tone]}`} />
      <span className="shrink-0">{s.primary}</span>
      {s.secondary && <span className="min-w-0 truncate font-normal">{s.secondary}</span>}
    </button>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="mt-4 first:mt-0">
    <h3 className="text-xs font-bold tracking-wide text-mute uppercase">{title}</h3>
    {children}
  </section>
);
const Action = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button onClick={onClick} className="shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk">{children}</button>
);

/** The chat a line is about, opened from here. Nothing when it is not in the list. */
function ChatLink({ id, onOpened }: { id?: string; onOpened?: () => void }) {
  const title = useStore((s) => (id ? s.sessions[id]?.title : undefined));
  if (!id || title === undefined) return null;
  return <button onClick={() => { openSession(id); onOpened?.(); }} className="block max-w-full truncate text-left text-xs text-accent-ink hover:underline">{title}</button>;
}

/** The two lines of the board that are a rule sheet's, and whose. */
const SHEETS: Record<string, SheetBoss> = { rules: 'gemini', codex_rules: 'codex' };

/** One problem and the button that deals with it: in the panel, and on the home screen (no age, no Inspect there). */
export function ProblemCard({ p, now = 0, inspect, onOpened }: { p: HealthProblem; now?: number; inspect?: (b: SheetBoss) => ReactNode; onOpened?: () => void }) {
  const sheet = p.kind === 'subsystem' ? SHEETS[p.id.replace(/^subsystem:/, '')] : undefined;
  return (
    <div className="mt-2 flex items-start gap-3 rounded-lg border border-line bg-bg px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-[11px] ${PILL[p.state]}`}>{WORD[p.state]}</span>
          <span className="font-bold">{p.label}</span>
          {/* A Codex fallback is dated by when Claude is tried again: that is still to come. */}
          {p.at > 0 && p.at <= now && <span className="ml-auto text-[11px] text-faint">{ago(p.at)}</span>}
        </div>
        <ChatLink id={p.sessionId} onOpened={onOpened} />
        <p className="text-xs break-words text-mute">{p.detail}</p>
      </div>
      {p.effect ? <Action onClick={() => void retryHealthEffect(p.effect!.kind, p.effect!.key)}>Retry now</Action>
        : sheet ? <div className="flex shrink-0 gap-1.5">{inspect?.(sheet)}<Action onClick={() => void refreshHealthRules(sheet)}>Refresh</Action></div>
        : p.kind === 'crash' && <Action onClick={() => void dismissHealthCrash(p.id)}>Dismiss</Action>}
    </div>
  );
}

export function HealthPanel({ onClose }: { onClose: () => void }) {
  const health = useStore((s) => s.health);
  const [rulesOpen, setRulesOpen] = useState<SheetBoss | null>(null);
  const shut = useShutOnLock(onClose);
  const now = useNow(5000); // "in 20s" counts down while the panel sits open
  if (shut) return null;
  const inspect = (b: SheetBoss) => <Action onClick={() => setRulesOpen(b)}>Inspect</Action>;
  if (!health) return <Modal title="System health" onClose={onClose}><p className="text-xs text-mute">No reading right now.</p></Modal>;
  const { active, outbox } = health;
  const work: [string, number][] = [
    ['working', active.busy], ['needs you', active.waiting], ['active workers', active.workers], ['active heartbeats', active.heartbeats],
    ...(active.codexFallback > 0 ? [['on Codex fallback', active.codexFallback] as [string, number]] : []),
  ];
  return (
    <>
    <Modal title="System health" onClose={onClose}>
      {health.problems.length > 0 && (
        <Section title="Problems">
          {health.problems.map((p) => (
            <ProblemCard key={p.id} p={p} now={now} inspect={inspect} onOpened={onClose} />
          ))}
        </Section>
      )}

      <Section title="Delivery outbox">
        {!outbox.items.length && <p className="py-1.5 text-xs text-mute">Nothing waiting</p>}
        {outbox.items.map((it) => (
          <div key={`${it.kind}:${it.key}`} className="flex items-start gap-3 border-b border-line py-2 last:border-0">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span>{DELIVERY[it.kind]}</span>
                <span className="text-[11px] text-faint">{it.attempts} {it.attempts === 1 ? 'try' : 'tries'} · {dueIn(it.due, now)}</span>
              </div>
              <ChatLink id={it.sessionId} onOpened={onClose} />
              {it.error && <p className="text-xs break-words text-mute">{it.error}</p>}
            </div>
            <Action onClick={() => void retryHealthEffect(it.kind, it.key)}>Retry now</Action>
            {it.kind === 'worker_retry' && <Action onClick={() => void cancelWorkerRetry(it.key)}>Cancel</Action>}
          </div>
        ))}
      </Section>

      <Section title="Active work">
        <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
          {work.map(([label, n]) => (
            <div key={label} className="flex items-baseline justify-between gap-2"><dt className="text-mute">{label}</dt><dd className={n ? 'font-bold' : 'text-faint'}>{n}</dd></div>
          ))}
        </dl>
      </Section>

      <Section title="Subsystems">
        {Object.entries(health.entries).map(([name, item]) => (
          <div key={name} className="flex items-baseline gap-2 py-1 text-xs">
            <span className="w-28 shrink-0">{subsystemName(name)}</span>
            <span className={`shrink-0 ${PILL[item.state]}`}>{WORD[item.state]}</span>
            {item.detail !== WORD[item.state] && <span className="min-w-0 flex-1 break-words text-faint">{item.detail}</span>}
            {SHEETS[name] && <span className="ml-auto shrink-0">{inspect(SHEETS[name])}</span>}
          </div>
        ))}
        {!Object.keys(health.entries).length && <p className="py-1.5 text-xs text-mute">None reporting</p>}
      </Section>
    </Modal>
    {/* Beside the panel, not in it: React passes a dialog's close event on to the dialogs around it. */}
    {rulesOpen && <RulesModal initialBoss={rulesOpen} onClose={() => setRulesOpen(null)} />}
    </>
  );
}
