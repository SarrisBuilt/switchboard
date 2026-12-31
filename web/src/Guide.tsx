// Files and knowledge: where the owner's rules, knowledge and data live, for somebody new here. A card on the home screen that
// can be put away, and the same in a panel from the list, phones included. Never on a locked phone: the paths go with the lock.
import { useEffect, useState, type ReactNode } from 'react';
import { useStore, type SheetBoss } from './store';
import { Modal, useShutOnLock } from './ui';
import { RulesModal } from './RulesModal';
import { guideStatusLabel, readGuideDismissed, shouldShowGuideCard, writeGuideDismissed, type GuidePaths } from './guide';

const BTN = 'rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk max-md:py-2';
const PILL: Record<string, string> = { active: 'bg-accent-soft text-accent-ink', staged: 'bg-warn-soft text-warn-ink', missing: 'bg-warn-soft text-warn-ink' };
const Path = ({ children }: { children: ReactNode }) => <code className="font-mono text-[11px] break-all">{children}</code>;

function Item({ label, status, path, children }: { label: string; status?: string; path?: string | null; children?: ReactNode }) {
  return (
    <div className="border-b border-line py-2 last:border-0">
      <dt className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-bold">{label}</span>
        {status && <span className={`rounded-full px-1.5 py-px text-[11px] ${PILL[status] ?? 'bg-sunk text-mute'}`}>{guideStatusLabel(status)}</span>}
      </dt>
      {path && <dd><Path>{path}</Path></dd>}
      {children && <dd className="mt-0.5 text-mute">{children}</dd>}
    </div>
  );
}

function GuideBody({ guide }: { guide: GuidePaths }) {
  const { claudeMd, geminiRules, codexRules, constitution, modelPolicy, dataDir, docsPath } = guide;
  return (
    <div className="text-xs">
      <p className="text-mute">Claude reads your standing rules, whose constitution says in Section 8 which knowledge file to open for which task. Gemini and Codex get the same, each through its own rule sheet.</p>
      <dl className="mt-1">
        <Item label="Standing rules" status={claudeMd.status} path={claudeMd.path}>
          {claudeMd.stagedPath && <>Written to <Path>{claudeMd.stagedPath}</Path>. To use them: <Path>{`mv -n "${claudeMd.stagedPath}" "${claudeMd.path}"`}</Path></>}
        </Item>
        <Item label="Gemini rule sheet" status={geminiRules.status} path={geminiRules.path} />
        {codexRules && <Item label="Codex rule sheet" status={codexRules.status} path={codexRules.path} />}
        <Item label="Knowledge triggers (Section 8)" status={constitution.status} path={constitution.path}>
          {constitution.status === 'bundled' && 'Comes with Switchboard. Your CLAUDE.md does not import it yet, so it is not in use.'}
        </Item>
        <Item label="Model policy" status={modelPolicy.status} path={modelPolicy.path ?? modelPolicy.resolver}>
          {modelPolicy.status === 'custom_resolver' ? 'This is the resolver. It manages the policy file itself.'
            : modelPolicy.status === 'missing' && modelPolicy.resolver ? 'This resolver is not there, so no new worker can start.'
            : modelPolicy.fallback && `Not linked (SB_POLICY_RESOLVER): workers run on ${modelPolicy.fallback}.`}
        </Item>
        <Item label="Switchboard data" path={dataDir.path} />
      </dl>
      <p className="mt-1 text-mute">Private playbooks: keep them in your own folder outside this clone, copy <Path>brain/</Path> to a private folder before customizing it, add a row with each file's absolute path to Section 8 of your active <Path>constitution.md</Path>, then refresh the Gemini and Codex rules.</p>
      {docsPath.exists && <p className="mt-1 text-faint">Full guide: <Path>{docsPath.path}</Path></p>}
    </div>
  );
}

const RulesButtons = ({ onOpen, codex }: { onOpen: (b: SheetBoss) => void; codex: boolean }) => <>
  <button onClick={() => onOpen('gemini')} className={BTN}>Inspect / Refresh Gemini rules</button>
  {codex && <button onClick={() => onOpen('codex')} className={BTN}>Inspect / Refresh Codex rules</button>}
</>;

/** On the home screen. Put away, it leaves a button that brings it back. */
export function GuideCard() {
  const phoneLocked = useStore((s) => s.phoneLocked);
  const guide = useStore((s) => s.guide);
  const [dismissed, setDismissed] = useState(() => readGuideDismissed());
  const [rulesOpen, setRulesOpen] = useState<SheetBoss | null>(null);
  useEffect(() => { if (phoneLocked) setRulesOpen(null); }, [phoneLocked]); // not back by itself after the unlock
  if (phoneLocked || !guide) return null;
  const dismiss = (on: boolean) => { setDismissed(on); writeGuideDismissed(on); };
  if (!shouldShowGuideCard({ phoneLocked, guide, dismissed })) return <button onClick={() => dismiss(false)} className="block text-xs text-faint hover:text-ink">Show files & knowledge guide</button>;
  return (
    <>
      <section aria-labelledby="guide-card" className="rounded-xl border border-line bg-bg p-4">
        <h2 id="guide-card" className="mb-1 font-bold">Files & knowledge</h2>
        <GuideBody guide={guide} />
        <div className="mt-3 flex flex-wrap gap-2">
          <RulesButtons onOpen={setRulesOpen} codex={!!guide.codexRules} />
          <button onClick={() => dismiss(true)} className={BTN}>Hide</button>
        </div>
      </section>
      {rulesOpen && <RulesModal initialBoss={rulesOpen} onClose={() => setRulesOpen(null)} />}
    </>
  );
}

export function GuideModal({ onClose }: { onClose: () => void }) {
  const guide = useStore((s) => s.guide);
  const [rulesOpen, setRulesOpen] = useState<SheetBoss | null>(null);
  const shut = useShutOnLock(onClose);
  if (shut) return null;
  return (
    <>
      <Modal title="Files & knowledge" onClose={onClose}>
        {guide ? <GuideBody guide={guide} /> : <p className="text-xs text-mute">No reading right now.</p>}
        <div className="mt-3 flex flex-wrap gap-2"><RulesButtons onOpen={setRulesOpen} codex={!!guide?.codexRules} /></div>
      </Modal>
      {/* Beside the panel, not in it, as in Health.tsx. */}
      {rulesOpen && <RulesModal initialBoss={rulesOpen} onClose={() => setRulesOpen(null)} />}
    </>
  );
}
