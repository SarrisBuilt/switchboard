// Claude asking the owner something mid-turn: multiple-choice questions, plan approval,
// switching into plan mode. The turn waits until one of these is answered.
import { useState } from 'react';
import { answer, useStore, type Interaction } from './store';
import { Markdown } from './ui';

export function InteractionCard({ id, it }: { id: string; it: Interaction }) {
  if (it.tool === 'AskUserQuestion' && Array.isArray(it.input?.questions)) return <AskCard id={id} it={it} />;
  if (it.tool === 'ExitPlanMode') return <PlanCard id={id} it={it} />;
  if (it.tool === 'EnterPlanMode') {
    return <YesNo id={id} it={it} title="Claude wants to switch to plan mode: it plans first and asks you to approve before changing anything." yes="Plan first" no="Just go ahead" />;
  }
  return <YesNo id={id} it={it} title={`${it.tool.startsWith('Codex') ? it.tool : `Claude wants to use ${it.tool}`}.`} yes="Allow" no="Deny" showInput />;
}

/** The question's card. On a locked phone it can be read, and everything in it that answers is off. */
const Shell = ({ title, children }: { title: string; children: React.ReactNode }) => {
  const locked = useStore((s) => s.phoneLocked);
  return (
    <div className="rounded-2xl border border-warn/50 bg-panel p-3 shadow-[var(--hi)]">
      <div className="mb-2 text-[11px] font-bold tracking-wide text-warn-ink uppercase">{title}</div>
      <fieldset disabled={locked} className="min-w-0">{children}</fieldset>
      {locked && <p className="mt-2 text-xs text-mute">Unlock your phone to answer.</p>}
    </div>
  );
};

type Q = { question: string; header?: string; multiSelect?: boolean; options?: { label: string; description?: string }[] };

function AskCard({ id, it }: { id: string; it: Interaction }) {
  const questions: Q[] = it.input.questions;
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const value = (q: Q) => (other[q.question]?.trim() ? other[q.question].trim() : (picked[q.question] ?? []).join(', '));
  const ready = questions.every((q) => value(q));
  const toggle = (q: Q, label: string) => setPicked((p) => {
    const cur = p[q.question] ?? [];
    const next = q.multiSelect ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label];
    return { ...p, [q.question]: next };
  });
  const send = async () => {
    setBusy(true);
    const answers = Object.fromEntries(questions.map((q) => [q.question, value(q)]));
    await answer(id, it.requestId, { behavior: 'allow', updatedInput: { ...it.input, answers } });
    setBusy(false);
  };
  return (
    <Shell title={`${it.input.provider || 'Claude'} has a question`}>
      <div className="space-y-4">
        {questions.map((q) => (
          <div key={q.question}>
            {q.header && <span className="mb-1 inline-block rounded bg-sunk px-1.5 text-[11px] text-mute">{q.header}</span>}
            <div className="mb-2 font-bold">{q.question}</div>
            <div className="flex flex-col gap-1.5">
              {(q.options ?? []).map((o) => {
                const on = (picked[q.question] ?? []).includes(o.label) && !other[q.question]?.trim();
                return (
                  <button
                    key={o.label}
                    onClick={() => { setOther((x) => ({ ...x, [q.question]: '' })); toggle(q, o.label); }}
                    className={`rounded-lg border px-3 py-2 text-left ${on ? 'border-accent bg-accent-soft' : 'border-line hover:bg-sunk'}`}
                  >
                    <div className="font-bold">{q.multiSelect ? (on ? '☑ ' : '☐ ') : ''}{o.label}</div>
                    {o.description && <div className="text-xs text-mute">{o.description}</div>}
                  </button>
                );
              })}
              <input
                value={other[q.question] ?? ''}
                onChange={(e) => setOther((x) => ({ ...x, [q.question]: e.target.value }))}
                placeholder="Or type your own answer"
                className="rounded-lg border border-line bg-bg px-3 py-2 outline-none focus:border-accent"
              />
            </div>
          </div>
        ))}
        <div className="flex gap-2">
          <button disabled={!ready || busy} onClick={send} className="go rounded-lg px-3 py-1.5 font-bold disabled:opacity-40">
            {busy ? 'Sending…' : 'Answer'}
          </button>
          <button
            disabled={busy}
            onClick={() => answer(id, it.requestId, { behavior: 'deny', message: 'The user skipped the question. Continue without it, or ask in plain text.' })}
            className="rounded-lg border border-line px-3 py-1.5 hover:bg-sunk"
          >
            Skip
          </button>
        </div>
      </div>
    </Shell>
  );
}

function PlanCard({ id, it }: { id: string; it: Interaction }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const plan = String(it.input?.plan ?? '');
  return (
    <Shell title="Plan ready for your approval">
      <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-line bg-bg p-3"><Markdown text={plan || '(empty plan)'} /></div>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={2}
        placeholder="Feedback if you want changes (optional)"
        className="mt-2 w-full resize-y rounded-lg border border-line bg-bg px-3 py-2 outline-none focus:border-accent"
      />
      <div className="mt-2 flex gap-2">
        <button
          disabled={busy}
          onClick={async () => { setBusy(true); await answer(id, it.requestId, { behavior: 'allow', updatedInput: it.input }); setBusy(false); }}
          className="go rounded-lg px-3 py-1.5 font-bold disabled:opacity-40"
        >
          Approve and go
        </button>
        <button
          disabled={busy}
          onClick={async () => { setBusy(true); await answer(id, it.requestId, { behavior: 'deny', message: note.trim() || 'Not approved yet. Keep planning.' }); setBusy(false); }}
          className="rounded-lg border border-line px-3 py-1.5 hover:bg-sunk"
        >
          Keep planning
        </button>
      </div>
    </Shell>
  );
}

function YesNo({ id, it, title, yes, no, showInput }: { id: string; it: Interaction; title: string; yes: string; no: string; showInput?: boolean }) {
  const [busy, setBusy] = useState(false);
  const go = async (allow: boolean) => {
    setBusy(true);
    await answer(id, it.requestId, allow ? { behavior: 'allow', updatedInput: it.input ?? {} } : { behavior: 'deny', message: 'The user said no.' });
    setBusy(false);
  };
  return (
    <Shell title="Claude is asking">
      <div className="mb-2">{title}</div>
      {showInput && <pre className="mb-2 max-h-48 overflow-auto rounded bg-sunk p-2 text-xs whitespace-pre-wrap">{JSON.stringify(it.input, null, 2)}</pre>}
      <div className="flex gap-2">
        <button disabled={busy} onClick={() => go(true)} className="go rounded-lg px-3 py-1.5 font-bold disabled:opacity-40">{yes}</button>
        <button disabled={busy} onClick={() => go(false)} className="rounded-lg border border-line px-3 py-1.5 hover:bg-sunk">{no}</button>
      </div>
    </Shell>
  );
}
