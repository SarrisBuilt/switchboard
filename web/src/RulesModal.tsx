// The rules Gemini's chats start with: what their sources would give now, how the sheet on disk differs from that, and what a
// saved setup adds after it. Never on a locked phone: it closes, and what it had loaded goes with it.
import { useEffect, useMemo, useRef, useState } from 'react';
import { loadRulesPreview, refreshHealthRules, toast, type RulesPreview } from './store';
import { Modal, useShutOnLock } from './ui';
import { diffLines } from './diff';
import { nameOf } from './called';
import { baseName, setupNote, withSetup } from './rules-view';

type SetupExtra = { name: string; boss: 'claude' | 'gemini'; text: string };
const BTN = 'shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk disabled:opacity-40';
const TEXT = 'max-h-[55vh] overflow-auto rounded-lg border border-line bg-bg p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap';
const chars = (n: number) => `${n.toLocaleString()} characters`;

export function RulesModal({ onClose, extra = null }: { onClose: () => void; extra?: SetupExtra | null }) {
  const shut = useShutOnLock(onClose);
  const [preview, setPreview] = useState<RulesPreview | null>(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<'diff' | 'full' | null>(null); // a tab chosen by hand stays
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const load = async () => {
    const n = ++asked.current; // a later reading outdates this one
    try {
      const p = await loadRulesPreview();
      if (n === asked.current && p) { setPreview(p); setError(''); }
    } catch (e) { if (n === asked.current) setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (shut) { asked.current++; setPreview(null); } }, [shut]);
  if (shut) return null;

  const refresh = async () => {
    setBusy(true);
    await refreshHealthRules(); // says itself how it went
    await load();
    setBusy(false);
  };
  const tab = picked ?? (preview?.status === 'stale' && !extra ? 'diff' : 'full');
  const Tab = (id: 'diff' | 'full', label: string) => (
    <button role="tab" aria-selected={tab === id} onClick={() => setPicked(id)} className={`rounded-md px-2 py-1 text-xs ${tab === id ? 'bg-sunk font-bold' : 'text-mute hover:text-ink'}`}>{label}</button>
  );
  return (
    <Modal title={extra ? `Rules for ${extra.name}` : 'Gemini rules'} onClose={onClose} wide>
      <div className="mb-3 flex items-center gap-2">
        <div role="tablist" className="flex gap-1">{Tab('diff', 'Drift diff')}{Tab('full', 'Full rules')}</div>
        <button onClick={() => void refresh()} disabled={busy || !preview} className={`${BTN} ml-auto`} title="Write the sheet again from its sources">{busy ? 'Refreshing' : 'Refresh rules'}</button>
      </div>
      {error && <p role="alert" className="mb-3 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger-ink">{error}</p>}
      {preview && preview.status !== 'current' && <p className="mb-3 rounded-lg bg-warn-soft px-3 py-2 text-xs break-words text-warn-ink">{preview.detail}</p>}
      {!preview ? !error && <p className="text-xs text-mute">Loading</p>
        : tab === 'diff' ? <Drift preview={preview} /> : <Full preview={preview} extra={extra} />}
    </Modal>
  );
}

/** The sheet on disk against what its sources give now. */
function Drift({ preview }: { preview: RulesPreview }) {
  const { status, liveText, assembledText } = preview;
  const diff = useMemo(() => (assembledText === null || (liveText === null && status !== 'missing') ? null : diffLines(liveText ?? '', assembledText)), [status, liveText, assembledText]);
  if (!diff) return <p className="text-xs text-mute">There is nothing to compare: one of the two could not be read.</p>;
  if (status === 'current') return <p className="text-xs text-mute">No drift. The sheet on disk is what its sources give now.</p>;
  const counts = <span className="font-mono"><span className="text-green-700 dark:text-green-400">+{diff.added}</span> / <span className="text-danger-ink">-{diff.removed}</span></span>;
  if (diff.fallback) return (
    <div className="space-y-2 text-xs">
      <p role="status" className="rounded-lg bg-sunk px-3 py-2">Too much changed to compare line by line (up to {counts} lines). Both texts are below.</p>
      <h3 className="font-bold">After a refresh</h3>
      <pre className={TEXT}>{assembledText}</pre>
      <h3 className="font-bold">On disk now</h3>
      <pre className={TEXT}>{liveText}</pre>
    </div>
  );
  if (!diff.added && !diff.removed) return <p className="text-xs text-mute">Only line endings differ, no words.</p>;
  return (
    <>
      <p className="mb-2 text-xs text-mute">{counts} lines a refresh would add and remove</p>
      <div className={TEXT}>
        {diff.lines.map((l, i) => (l.kind === 'fold'
          ? <div key={i} className="my-1 rounded bg-sunk px-2 text-center text-faint">{l.count} unchanged {l.count === 1 ? 'line' : 'lines'}</div>
          : <div key={i} className={`pl-4 -indent-4 ${l.kind === 'ins' ? 'bg-green-500/15' : l.kind === 'del' ? 'bg-danger-soft text-danger-ink' : 'text-mute'}`}>
              {l.kind === 'ins' ? '+ ' : l.kind === 'del' ? '- ' : '  '}{l.text}
            </div>))}
      </div>
    </>
  );
}

/** The whole sheet as its sources give it now, with a setup's extra instruction behind it. */
function Full({ preview, extra }: { preview: RulesPreview; extra: SetupExtra | null }) {
  const { assembledText, sources } = preview;
  if (assembledText === null) return <p className="text-xs text-mute">The rules could not be put together, so there is no text to show.</p>;
  const prompt = extra?.text.trim() ?? '', whole = withSetup(assembledText, prompt);
  const copy = () => {
    if (!navigator.clipboard) { toast('This browser does not allow copying here.', { level: 'error' }); return; }
    navigator.clipboard.writeText(whole).then(() => toast('Copied the rules'), () => toast('The rules could not be copied.', { level: 'error' }));
  };
  return (
    <>
      <div className="mb-2 flex items-start gap-3 text-xs text-mute">
        <div className="min-w-0 flex-1">
          <div>{prompt ? `${chars(whole.length)}: ${chars(preview.chars)} of standing rules, the rest from this setup` : chars(preview.chars)}</div>
          <div className="break-words text-faint">From {sources.map((f, i) => <span key={f} title={f}>{i ? ', ' : ''}{baseName(f)}</span>)}</div>
        </div>
        <button onClick={copy} className={BTN}>Copy all</button>
      </div>
      {extra?.boss === 'claude' && <p className="mb-2 text-xs text-mute">This is {nameOf('gemini')}'s sheet. A {nameOf('claude')} chat reads CLAUDE.md by itself, and gets the setup's instruction after it.</p>}
      <pre className={TEXT}>{assembledText}</pre>
      {extra && (prompt ? (
        <section className="mt-3">
          <h3 className="mb-1 text-xs font-bold">Added after the standing rules by {extra.name}</h3>
          <pre className={`${TEXT} border-accent`}>{setupNote(prompt)}</pre>
        </section>
      ) : <p className="mt-3 text-xs text-mute">{extra.name} adds no extra instruction.</p>)}
    </>
  );
}
